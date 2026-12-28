//! What a run does when its provider limits, refuses or cuts off a request, and how much of what runs report fits an
//! answer.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::{Client, ok_responder, temp_state_dir};
use crate::endpoints::replace_endpoint;
use crate::support::*;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

async fn setup(
    name: &'static str,
    doubles: &[(&str, &Double, &str)],
    ceiling: &[&str],
) -> (Harness, Mcp) {
    let h = harness(name).await;
    enable_subagents(&h, doubles, ceiling).await;
    let mcp = h.local_mcp().init().await;
    (h, mcp)
}

async fn started(mcp: &Mcp, extra: Value) -> String {
    let (r, id) = start_run(mcp, "Summarise the module", extra).await;
    assert!(!is_error(&r), "{}", text(&r));
    id
}

/// A provider that says no more than "Error", as some do.
fn limited(after: &'static str) -> Reply {
    Reply::Status(
        429,
        vec![("retry-after", after)],
        r#"{"error":{"message":"Error","type":"rate_limit_error"}}"#,
    )
}

fn refused(status: u16) -> Reply {
    Reply::Status(
        status,
        vec![],
        r#"{"error":{"message":"it was refused","type":"invalid_request_error"}}"#,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_waits_for_the_only_account_says_so_and_repeats_no_write() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "out.txt", "content": "hello"}),
            None,
        ),
        limited("1"),
        result_turn("written"),
    ])
    .await;
    let (h, mcp) = setup("v-wait", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let id = started(&mcp, json!({"scopes": ["read", "write"]})).await;
    let mut said = String::new();
    for _ in 0..200 {
        let r = mcp.call("subagent_get", json!({"runId": id})).await;
        if structured(&r)["detail"].is_string() {
            said = text(&r);
            assert_eq!(structured(&r)["state"], "running", "{r}");
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    for part in ["running. Waiting ", "HTTP 429", "Error (rate_limit_error)"] {
        assert!(said.contains(part), "{part}: {said}");
    }
    let v = h.wait_end(&id).await;
    assert_eq!(v["state"], "completed", "{v}");
    assert_eq!(v["detail"], Value::Null, "nothing is waited for any more");
    assert!(v["events"].to_string().contains("\"waiting\""), "{v}");
    assert_eq!(h.log.count("write_file"), 1);
    assert_eq!(api.chats().len(), 3);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_limit_longer_than_the_run_ends_it_with_what_the_provider_said_and_when_to_retry() {
    let api = Double::start(vec![limited("18000")]).await;
    let (h, mcp) = setup("v-limit", &[("alpha", &api, KEY_A)], &["read"]).await;
    let begun = Instant::now();
    let id = started(&mcp, json!({})).await;
    let v = h.wait_end(&id).await;
    assert!(begun.elapsed() < Duration::from_secs(20), "it did not wait");
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("failed"), Some("provider_rate_limited")),
        "{v}"
    );
    let of = json!({"runId": id});
    let seen = [
        v["detail"].as_str().unwrap().to_owned(),
        text(&mcp.call("subagent_get", of).await),
        text(&mcp.call("subagent_list", json!({})).await),
        text(&mcp.call("subagent_wait", json!({"runIds": [id]})).await),
        mcp.task_get(&id).await["result"]["error"]["message"].to_string(),
    ];
    for said in seen {
        for part in ["HTTP 429", "again in 5 h", "Error (rate_limit_error)"] {
            assert!(said.contains(part), "{part}: {said}");
        }
        assert!(!said.contains("k1"), "the account is the owner's business");
    }
    assert_eq!(api.chats().len(), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_key_permission_or_model_leaves_the_work_to_the_next_route() {
    for status in [401, 402, 403, 404] {
        let first = Double::start(vec![refused(status)]).await;
        let second = Double::start(vec![
            tool_turn("c1", "read_file", &json!({"path": "a.txt"}), None),
            result_turn("done"),
        ])
        .await;
        let (h, mcp) = setup(
            "v-refused",
            &[("alpha", &first, KEY_A), ("beta", &second, KEY_B)],
            &["read"],
        )
        .await;
        let id = started(&mcp, json!({})).await;
        let v = h.wait_end(&id).await;
        assert_eq!(v["state"], "completed", "{status}: {v}");
        assert_eq!(first.chats().len(), 1, "{status}: it is not asked again");
        assert_eq!(second.chats().len(), 2, "{status}");
        h.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_long_message_of_a_refusal_is_shown_cut_and_never_with_the_key() {
    let body = json!({"error": {"message": format!("bad key {KEY_A} {}", "x".repeat(600))}});
    let body: &'static str = Box::leak(body.to_string().into_boxed_str());
    let api = Double::start(vec![Reply::Status(401, vec![], body)]).await;
    let (h, mcp) = setup("v-long", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let v = h.wait_end(&id).await;
    let list = h.ipc("model.endpoint.list", json!({})).await;
    let health = &list["endpoints"][0]["accounts"][0]["health"];
    assert_eq!(health["state"], "disabled");
    for said in [&health["reason"], &v["detail"]] {
        let said = said.as_str().unwrap();
        assert!(said.contains("bad key") && said.len() <= 800, "{said}");
        assert!(!said.contains(KEY_A), "{said}");
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn answers_cut_off_at_the_output_limit_end_the_run_with_that_reason() {
    let cut = Reply::Sse(
        data(&[
            json!({"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"The first"},"finish_reason":null}]}),
            json!({"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}),
        ]) + "data: [DONE]\n\n",
    );
    let api = Double::start(vec![cut.clone(), cut]).await;
    let (h, mcp) = setup("v-cut", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(v["reason"], "output_limit", "{v}");
    assert!(v["detail"].as_str().unwrap().contains("8192 tokens"), "{v}");
    let told = api.chats()[1].body["messages"].to_string();
    assert!(told.contains("cut off at the output limit"), "{told}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn long_results_of_several_runs_never_make_an_answer_fail() {
    const LONGEST: usize = 64 * 1024;
    let plain = "x".repeat(LONGEST);
    // Every character takes two in JSON.
    let quoted = "\"".repeat(LONGEST);
    let mut turns = vec![result_turn(&plain); 5];
    turns.extend(vec![result_turn(&quoted); 3]);
    let api = Double::start(turns).await;
    let (h, mcp) = setup("v-long-results", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mut ids = Vec::new();
    for _ in 0..8 {
        let id = started(&mcp, json!({})).await;
        assert_eq!(h.wait_end(&id).await["state"], "completed");
        ids.push(id);
    }
    let r = mcp
        .call("subagent_wait", json!({"runIds": &ids[..5]}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    for run in structured(&r)["runs"].as_array().unwrap() {
        assert_eq!(run["result"]["text"], plain.as_str());
    }

    let r = mcp.call("subagent_wait", json!({"runIds": ids})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let runs = structured(&r)["runs"].as_array().unwrap();
    let left_out: Vec<&Value> = runs.iter().filter(|r| r["resultOmitted"] == true).collect();
    assert!(
        !left_out.is_empty() && left_out.len() < 4,
        "{}",
        left_out.len()
    );
    for run in runs {
        assert_eq!(run["state"], "completed");
        assert_eq!(run["result"].is_null(), run["resultOmitted"] == true);
    }
    assert!(text(&r).contains("read it with subagent_get"));
    let one = mcp
        .call("subagent_get", json!({"runId": left_out[0]["runId"]}))
        .await;
    assert_eq!(structured(&one)["result"]["text"], quoted.as_str());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_limit_of_runs_covers_every_endpoint_and_raising_it_starts_the_next() {
    let (a, b) = (
        Double::start(vec![Reply::Hang]).await,
        Double::start(vec![Reply::Hang]).await,
    );
    let (h, mcp) = setup(
        "v-places",
        &[("alpha", &a, KEY_A), ("beta", &b, KEY_B)],
        &["read"],
    )
    .await;
    let limit = async |n: u64| {
        h.ipc("subagent.configure", json!({"patch": {"maxRunning": n}}))
            .await
    };
    limit(1).await;
    let first = started(&mcp, json!({"model": "alpha/test-model"})).await;
    let second = started(&mcp, json!({"model": "beta/test-model"})).await;
    assert_eq!(h.run(&first).await["state"], "running");
    assert_eq!(h.run(&second).await["state"], "queued");
    limit(2).await;
    h.wait_state(&second, &["running"]).await;
    assert_eq!(h.run(&first).await["state"], "running");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_completed_run_stays_completed_whatever_happens_afterwards() {
    let api = Double::start(vec![result_turn("done")]).await;
    let (h, mcp) = setup("v-completed", &[("alpha", &api, KEY_A)], &["read"]).await;
    h.ipc(
        "subagent.configure",
        json!({"patch": {"budget": {"maxWallSeconds": 2}}}),
    )
    .await;
    let id = started(&mcp, json!({})).await;
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    // Its time passes, its caller cancels it, the owner turns subagents off, the workspace changes and comes back.
    tokio::time::sleep(Duration::from_millis(2500)).await;
    mcp.call("subagent_cancel", json!({"runId": id})).await;
    h.ipc("subagent.configure", json!({"patch": {"enabled": false}}))
        .await;
    let wb = Client::connect(&h.dir, "wb", ok_responder()).await;
    wb.register("/proj/b").await;
    assert!(wb.activate().await.error.is_none());
    tokio::time::sleep(Duration::from_millis(1300)).await;
    assert!(h.win.activate().await.error.is_none());
    let v = mcp.task_get(&id).await;
    assert_eq!(v["result"]["status"], "completed", "{v}");
    assert!(v["result"]["result"].to_string().contains("done"), "{v}");
    wb.close();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_owner_is_waited_for_inside_the_call_of_a_run_and_no_ticket_is_made() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "out.txt", "content": "hello"}),
            None,
        ),
        result_turn("written"),
    ])
    .await;
    let h = harness_with(temp_state_dir("v-slow-owner"), |c| {
        c.approval_inline = Duration::from_millis(100);
        c.approval_timeout = Duration::from_secs(20);
    })
    .await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let mcp = h.local_mcp().init().await;
    h.log.hold("write_file");
    let policy = json!({"tools": {"allow": ["write_file"]}});
    let id = started(&mcp, json!({"scopes": ["read", "write"], "policy": policy})).await;
    let asked = || {
        let prompts = h.log.prompts.lock().unwrap();
        prompts.iter().any(|p| p["tool"] == "write_file")
    };
    until(asked, "the owner was asked about the write").await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(api.chats().len(), 1, "the model has no answer yet");
    h.log.release();
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    let messages = api.chats()[1].body["messages"].to_string();
    assert!(messages.contains("ran write_file"), "{messages}");
    assert!(!messages.contains("approvalId"), "{messages}");
    assert_eq!(h.log.count("write_file"), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_owner_model_endpoint_with_two_accounts_goes_on_with_the_second_key() {
    let api = Double::start(vec![refused(401), result_turn("done")]).await;
    let (h, mcp) = setup("v-accounts", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mut def = endpoint("alpha", &api.base);
    def["accounts"] = json!([{"label": "k1"}, {"label": "k2"}]);
    replace_endpoint(&h, def).await;
    h.ipc(
        "model.endpoint.setCredential",
        json!({"endpoint": "alpha", "account": "k2", "family": "openai-chat", "baseUrl": api.base, "secret": KEY_B}),
    )
    .await;
    let id = started(&mcp, json!({})).await;
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    let keys: Vec<_> = api.chats().into_iter().map(|c| c.authorization).collect();
    assert_eq!(
        keys,
        [KEY_A, KEY_B].map(|k| Some(format!("Bearer {k}"))),
        "one request with each key"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runs_are_read_with_their_tools_and_not_as_resources() {
    let api = Double::start(vec![result_turn("done")]).await;
    let (h, mcp) = setup("v-resources", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    h.wait_end(&id).await;
    for method in ["resources/list", "resources/templates/list"] {
        let list = mcp.request(method, json!({})).await.to_string();
        assert!(
            list.contains("codemcp://") && !list.contains("codemcp://agents"),
            "{list}"
        );
    }
    for uri in [
        "codemcp://agents".to_owned(),
        format!("codemcp://agents/{id}/result"),
    ] {
        assert!(is_error(&mcp.read_resource(&uri).await), "{uri}");
    }
    // Nor does the tool that reads resources promise them.
    let tools = mcp.request("tools/list", json!({})).await;
    let tool = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "resource_read")
        .unwrap();
    let says = tool["description"].as_str().unwrap().to_lowercase();
    assert!(!says.contains("agent"), "{says}");
    let list = mcp.call("subagent_list", json!({})).await;
    assert_eq!(structured(&list)["runs"][0]["runId"], id.as_str());
    h.shutdown().await;
}
