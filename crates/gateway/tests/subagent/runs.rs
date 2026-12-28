//! Subagent runs end to end. The provider is the labelled local double of `support`; nothing leaves the machine.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::{Client, eventually, ok_responder, open_call, temp_state_dir};
use crate::endpoints::walk;
use crate::support::*;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;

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
    let (r, id) = start_run(mcp, "Read a.txt and report what it says.", extra).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert!(id.starts_with("sub-") && id.len() == 36, "{id}");
    id
}

fn write_turn() -> Reply {
    tool_turn(
        "c1",
        "write_file",
        &json!({"path": "out.txt", "content": "hello"}),
        None,
    )
}

fn offered(seen: &Seen) -> Vec<String> {
    seen.body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_reads_through_the_pipeline_as_its_caller_and_reports_a_result() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "read_file",
            &json!({"path": "a.txt"}),
            Some("Looking at a.txt"),
        ),
        result_turn("a.txt is fine"),
    ])
    .await;
    let (h, mcp) = setup("s-happy", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({"title": "Check a.txt"})).await;

    // The owner was asked once: the whole task, where it goes, the model and the budget.
    let prompt = h.log.prompts.lock().unwrap()[0].clone();
    let shown = prompt["summary"].to_string();
    let host = api
        .base
        .trim_start_matches("http://")
        .trim_end_matches("/v1");
    for needle in [
        host,
        "Read a.txt and report",
        "test-model",
        "Budget",
        "leave this machine",
        "Check a.txt",
    ] {
        assert!(shown.contains(needle), "{needle}: {shown}");
    }
    assert_eq!(
        prompt["sessionScope"],
        Value::Null,
        "no session grant is offered"
    );

    let waited = mcp
        .call("subagent_wait", json!({"runIds": [id], "timeoutMs": 30000}))
        .await;
    let run = structured(&waited)["runs"][0].clone();
    assert_eq!(run["state"], "completed", "{waited}");
    assert_eq!(
        run["result"],
        json!({"text": "a.txt is fine", "truncated": false})
    );
    assert_eq!(run["usage"]["requests"], 2);
    assert_eq!(run["usage"]["inputTokens"], 240);
    assert_eq!(run["route"]["endpoint"], "alpha");
    assert_eq!(
        run["route"].get("account"),
        None,
        "the account is the owner's business"
    );
    assert!(text(&waited).contains("not verified"), "{}", text(&waited));
    assert_eq!(h.run(&id).await["route"]["account"], "k1");
    assert_eq!(h.log.count("read_file"), 1);

    // The model got the instructions and only what a reading run may use.
    let chats = api.chats();
    assert!(
        chats[0].body["messages"]
            .to_string()
            .contains("subagent of CodeMCP")
    );
    let tools = offered(&chats[0]);
    assert!(tools.iter().any(|t| t == "read_file") && tools.iter().any(|t| t == "report_result"));
    for t in &tools {
        assert!(
            !t.starts_with("subagent_") && !t.starts_with("browser_"),
            "{t}"
        );
    }
    assert!(
        !tools
            .iter()
            .any(|t| t == "write_file" || t == "run_command")
    );

    // Its calls are recorded as the caller's, with the run named.
    let events = h.audit().await;
    let read = events.iter().find(|e| e["tool"] == "read_file").unwrap();
    let start = events
        .iter()
        .find(|e| e["tool"] == "subagent_start")
        .unwrap();
    assert_eq!(read["agentId"], id.as_str());
    assert_eq!(read["principal"], start["principal"]);
    // Lists never show the task or the result.
    for list in [
        mcp.call("subagent_list", json!({})).await,
        h.ipc("subagent.runs", json!({})).await,
    ] {
        let s = list.to_string();
        assert!(s.contains(&id) && s.contains("Check a.txt"), "{s}");
        assert!(
            !s.contains("report what it says") && !s.contains("a.txt is fine"),
            "{s}"
        );
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rate_limited_endpoint_fails_over_and_a_refused_key_without_another_is_final() {
    let first = Double::start(vec![rate_limited()]).await;
    let second = Double::start(vec![result_turn("done")]).await;
    let (h, mcp) = setup(
        "s-failover",
        &[("alpha", &first, KEY_A), ("beta", &second, KEY_B)],
        &["read"],
    )
    .await;
    let id = started(&mcp, json!({})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(v["state"], "completed", "{v}");
    assert_eq!(v["route"]["endpoint"], "beta");
    assert_eq!((first.chats().len(), second.chats().len()), (1, 1));
    h.shutdown().await;

    let denied = Reply::Status(
        401,
        vec![],
        r#"{"error":{"message":"bad key","type":"invalid_request_error"}}"#,
    );
    let api = Double::start(vec![denied]).await;
    let (h, mcp) = setup("s-auth", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("failed"), Some("provider_auth"))
    );
    assert_eq!(api.chats().len(), 1);
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(
        list["endpoints"][0]["accounts"][0]["health"]["state"],
        "disabled"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_effectful_call_asks_the_owner_and_a_refusal_runs_nothing() {
    let api = Double::start(vec![
        write_turn(),
        result_turn("written"),
        write_turn(),
        result_turn("could not write"),
    ])
    .await;
    let (h, mcp) = setup("s-approval", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let scopes = json!({"scopes": ["read", "write"]});
    let id = started(&mcp, scopes.clone()).await;
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    let prompts = h.log.prompts.lock().unwrap().clone();
    let write = prompts
        .iter()
        .find(|p| p["tool"] == "write_file")
        .expect("the owner was asked");
    assert_eq!(write["agentId"], id.as_str());
    assert_eq!(write["principal"], prompts[0]["principal"]);
    assert_eq!(h.log.count("write_file"), 1);

    let id = started(&mcp, scopes).await;
    h.allow.store(false, Ordering::SeqCst);
    let v = h.wait_end(&id).await;
    assert_eq!(v["state"], "completed", "{v}");
    assert_eq!(
        h.log.count("write_file"),
        1,
        "the refused write did not run"
    );
    assert!(
        api.chats()[3].body["messages"]
            .to_string()
            .contains("ApprovalDenied")
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_pipeline_itself_refuses_what_a_run_may_not_do_and_everything_after_it_ended() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("s-pipeline", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let id = started(
        &mcp,
        json!({"scopes": ["read", "write"], "policy": {"tools": {"allow": ["read_file", "write_file"]}, "paths": {"read": ["src/**"]}}}),
    )
    .await;
    eventually(|| !api.chats().is_empty(), "the model was asked").await;
    let service = h.running.hub.subagents.clone();
    let asked = h.log.prompts.lock().unwrap().len();
    for (tool, args) in [
        ("subagent_start", json!({"task": "more"})),
        ("subagent_get", json!({"runId": id})),
        ("memory_save", json!({"text": "remember"})),
        ("browser_open", json!({})),
        ("search_text", json!({"query": "x"})),
        ("run_command", json!({"command": "ls"})),
        ("git_commit_apply", json!({})),
    ] {
        assert!(service.call_as(&id, tool, args).await.is_err(), "{tool}");
    }
    assert!(
        h.log.exec.lock().unwrap().is_empty(),
        "nothing was dispatched"
    );
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        asked,
        "nobody was asked"
    );
    service
        .call_as(&id, "read_file", json!({"path": "src/a.ts"}))
        .await
        .unwrap();
    let read = h.log.exec.lock().unwrap()[0].clone();
    assert!(read["pathPolicy"]["layers"].is_array(), "{read}");

    let out = mcp.call("subagent_cancel", json!({"runId": id})).await;
    assert!(!is_error(&out), "{}", text(&out));
    assert_eq!(h.wait_end(&id).await["state"], "cancelled");
    let again = mcp.call("subagent_cancel", json!({"runId": id})).await;
    assert_eq!(structured(&again)["state"], "cancelled");
    let e = service
        .call_as(&id, "read_file", json!({"path": "src/a.ts"}))
        .await
        .unwrap_err();
    assert!(e.contains("ended"), "{e}");
    assert_eq!(h.log.count("read_file"), 1);
    eventually(
        || api.gone.load(Ordering::SeqCst),
        "the provider connection was closed",
    )
    .await;
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_never_has_more_rights_than_its_caller_or_the_owner_allows() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("s-rights", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    // Above the owner's ceiling, and control: refused before anyone is asked.
    for scopes in [json!(["read", "execute"]), json!(["control"])] {
        let (r, _) = start_run(&mcp, "x", json!({"scopes": scopes})).await;
        assert!(is_error(&r), "{r}");
    }
    // Above the caller's own scopes.
    let narrow = h
        .ingress_scoped(
            "tunnel:narrow",
            "openai-tunnel",
            Some(vec![Category::Read, Category::Control]),
        )
        .await
        .init()
        .await;
    let (r, _) = start_run(&narrow, "x", json!({"scopes": ["read", "write"]})).await;
    assert!(
        is_error(&r) && text(&r).contains("your own credential"),
        "{}",
        text(&r)
    );
    assert!(h.log.prompts.lock().unwrap().is_empty());

    // Another caller cannot tell a foreign run from one that does not exist.
    let id = started(&mcp, json!({})).await;
    for (tool, of) in [
        ("subagent_get", json!({"runId": id})),
        ("subagent_cancel", json!({"runId": id})),
        ("subagent_wait", json!({"runIds": [id]})),
    ] {
        let foreign = narrow.call(tool, of).await;
        let missing = narrow
            .call(
                tool,
                json!({"runId": "sub-0", "runIds": ["sub-0"]})
                    .as_object()
                    .map(|o| {
                        let k = if tool == "subagent_wait" {
                            "runIds"
                        } else {
                            "runId"
                        };
                        json!({k: o[k]})
                    })
                    .unwrap(),
            )
            .await;
        assert!(is_error(&foreign), "{foreign}");
        assert_eq!(text(&foreign), text(&missing), "{tool}");
    }
    let list = narrow.call("subagent_list", json!({})).await;
    assert_eq!(structured(&list)["runs"], json!([]));
    assert_eq!(h.run(&id).await["state"], "running");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_access_ends_the_runs_of_that_caller_only() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang, Reply::Hang]).await;
    let (h, mcp) = setup("s-revoke", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mut wide = endpoint("alpha", &api.base);
    wide["accounts"][0]["maxConcurrent"] = json!(4);
    crate::endpoints::replace_endpoint(&h, wide).await;
    let mine = started(&mcp, json!({})).await;
    let (a, b) = (
        h.ingress_as("tunnel:aaaa", "openai-tunnel")
            .await
            .init()
            .await,
        h.ingress_as("tunnel:bbbb", "openai-tunnel")
            .await
            .init()
            .await,
    );
    let (ra, rb) = (started(&a, json!({})).await, started(&b, json!({})).await);
    h.running.hub.on_principal_revoked("tunnel:aaaa");
    let v = h.wait_end(&ra).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("cancelled"), Some("access_ended"))
    );
    assert_eq!(h.run(&rb).await["state"], "running");
    // Revoking a whole kind of grant names only the prefix.
    h.running.hub.on_principal_revoked("tunnel:");
    assert_eq!(h.wait_end(&rb).await["reason"], "access_ended");
    assert_eq!(h.run(&mine).await["state"], "running");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn turning_a_connection_off_ends_the_runs_started_through_it_only() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let (h, mcp) = setup("s-ingress", &[("alpha", &api, KEY_A)], &["read"]).await;
    let tunnel = h
        .ingress_as("openai-tunnel", "openai-tunnel")
        .await
        .init()
        .await;
    let local = started(&mcp, json!({})).await;
    let remote = started(&tunnel, json!({})).await;
    h.ipc("localhttp.configure", json!({"enabled": false}))
        .await;
    assert_eq!(h.wait_end(&local).await["reason"], "access_ended");
    let v = h.run(&remote).await;
    assert!(v["reason"].is_null() || v["reason"] == "", "{v}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_while_the_owner_is_asked_runs_nothing_and_is_not_unknown() {
    let api = Double::start(vec![write_turn()]).await;
    let (h, mcp) = setup("s-asked", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    h.log
        .silent
        .lock()
        .unwrap()
        .push("approve write_file".to_owned());
    let id = started(&mcp, json!({"scopes": ["read", "write"]})).await;
    let asked = || {
        h.log
            .prompts
            .lock()
            .unwrap()
            .iter()
            .any(|p| p["tool"] == "write_file")
    };
    eventually(asked, "the owner was asked about the write").await;
    mcp.call("subagent_cancel", json!({"runId": id})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("cancelled"), Some("cancelled")),
        "{v}"
    );
    assert_eq!(h.log.count("write_file"), 0);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_nobody_confirms_ends_unknown_and_is_never_repeated() {
    let api = Double::start(vec![write_turn(), result_turn("never asked for")]).await;
    let (h, mcp) = setup("s-unknown", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    h.log.silent.lock().unwrap().push("write_file".to_owned());
    let id = started(&mcp, json!({"scopes": ["read", "write"]})).await;
    eventually(
        || h.log.count("write_file") == 1,
        "the write reached the window",
    )
    .await;
    mcp.call("subagent_cancel", json!({"runId": id})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("unknown"), Some("tool_fate_unknown")),
        "{v}"
    );
    let got = mcp.call("subagent_get", json!({"runId": id})).await;
    assert!(
        text(&got).contains("may or may not have happened"),
        "{}",
        text(&got)
    );
    assert_eq!(h.log.count("write_file"), 1);
    assert_eq!(api.chats().len(), 1, "the model was not asked to go on");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_lives_through_a_handoff_that_only_waits_and_ends_with_one_that_completes() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("s-handoff", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let service = h.running.hub.subagents.clone();
    let hub = h.running.hub.clone();
    let (finish, call) = open_call(&hub, "op-handoff", "t").await;
    let next = |name: &'static str| {
        let dir = h.dir.clone();
        async move {
            let w = Client::connect(&dir, name, ok_responder()).await;
            w.register("/proj/b").await;
            assert_eq!(w.activate().await.payload["result"], "waiting");
            // The sweep that ends what is no longer held runs twice a second.
            tokio::time::sleep(Duration::from_millis(1300)).await;
            w
        }
    };

    let wb = next("wb").await;
    assert_eq!(h.run(&id).await["state"], "running");
    // Alive, but nothing new is admitted for it, and no new run either.
    let read = || service.call_as(&id, "read_file", json!({"path": "a.rs"}));
    assert!(read().await.is_err());
    assert!(h.log.exec.lock().unwrap().is_empty());
    assert!(is_error(&start_run(&mcp, "x", json!({})).await.0));
    // The other window closes: the first workspace is active again, with its run.
    wb.close();
    eventually(
        || hub.lease().unwrap().state == codemcp_coordinator::State::Active,
        "the handoff to be aborted",
    )
    .await;
    read().await.unwrap();

    let _wc = next("wc").await;
    assert_eq!(h.run(&id).await["state"], "running");
    finish.notify_one();
    assert!(call.await.unwrap().is_ok());
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("interrupted"), Some("workspace_changed"))
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_starts_until_the_owner_set_it_up_and_nobody_is_asked_before_that() {
    let api = Double::start(vec![]).await;
    let h = harness("s-ready").await;
    let mcp = h.local_mcp().init().await;
    let readiness = async || h.ipc("subagent.status", json!({})).await["readiness"].clone();
    let refused = async |needle: &str| {
        let (r, _) = start_run(&mcp, "x", json!({})).await;
        assert!(
            is_error(&r) && text(&r).contains(needle),
            "{needle}: {}",
            text(&r)
        );
        let c = mcp.call("subagent_capacity", json!({})).await;
        assert_eq!(structured(&c)["ready"], false, "{c}");
        assert!(structured(&c)["reason"].is_string());
    };
    assert_eq!(readiness().await, "off");
    refused("subagents are off").await;
    let bad = h
        .win
        .request(
            "subagent.configure",
            json!({"patch": {"scopeCeiling": ["control"]}}),
        )
        .await;
    assert!(bad.error.is_some());
    h.ipc("subagent.configure", json!({"patch": {"enabled": true}}))
        .await;
    assert_eq!(readiness().await, "no_endpoint");
    refused("no endpoint with a credential").await;
    let mut bare = endpoint("alpha", &api.base);
    bare["models"] = json!([]);
    h.ipc(
        "model.endpoint.upsert",
        json!({"endpoint": bare, "create": true}),
    )
    .await;
    assert_eq!(readiness().await, "no_credential");
    h.ipc(
        "model.endpoint.setCredential",
        json!({"endpoint": "alpha", "account": "k1", "secret": KEY_A, "family": "openai-chat", "baseUrl": api.base}),
    )
    .await;
    refused("no models configured for workload coding").await;
    crate::endpoints::replace_endpoint(&h, endpoint("alpha", &api.base)).await;
    assert_eq!(readiness().await, "ready");
    let c = mcp.call("subagent_capacity", json!({})).await;
    assert_eq!(structured(&c)["ready"], true, "{c}");
    assert!(
        structured(&c)["workloads"]
            .to_string()
            .contains("test-model")
    );
    assert!(h.log.prompts.lock().unwrap().is_empty(), "nobody was asked");
    assert!(api.chats().is_empty(), "looking at the state asks no model");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runs_wait_for_a_place_and_the_same_key_starts_one_run() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let (h, mcp) = setup("s-queue", &[("alpha", &api, KEY_A)], &["read"]).await;
    h.ipc("subagent.configure", json!({"patch": {"maxRunning": 1}}))
        .await;
    let first = started(&mcp, json!({"idempotencyKey": "k"})).await;
    assert_eq!(started(&mcp, json!({"idempotencyKey": "k"})).await, first);
    let (other, _) = start_run(&mcp, "another task", json!({"idempotencyKey": "k"})).await;
    assert!(is_error(&other), "{other}");
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        1,
        "a retry asks nobody again"
    );
    let (unknown, _) = start_run(&mcp, "x", json!({"capabilities": ["nowhere"]})).await;
    assert!(
        is_error(&unknown) && text(&unknown).contains("no MCP server"),
        "{unknown}"
    );
    let second = started(&mcp, json!({})).await;
    assert_eq!(h.run(&second).await["state"], "queued");
    let ops = h.ipc("operations.list", json!({})).await.to_string();
    assert!(
        ops.contains(&first) && ops.contains("\"kind\":\"subagent\""),
        "{ops}"
    );

    // A wait ends with the first run that ends, not with the last.
    let (w, _) = tokio::join!(
        mcp.call(
            "subagent_wait",
            json!({"runIds": [first, second], "timeoutMs": 30000})
        ),
        async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            h.ipc("subagent.cancel", json!({"runId": first})).await;
        }
    );
    assert_eq!(structured(&w)["timedOut"], false);
    h.wait_state(&second, &["running"]).await;
    let slow = mcp
        .call(
            "subagent_wait",
            json!({"runIds": [second], "timeoutMs": 1000}),
        )
        .await;
    assert_eq!(structured(&slow)["timedOut"], true);

    // Turning subagents off ends what runs.
    h.ipc("subagent.configure", json!({"patch": {"enabled": false}}))
        .await;
    assert_eq!(h.wait_end(&second).await["state"], "cancelled");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_that_reports_nothing_or_runs_out_of_budget_failed() {
    let api = Double::start(vec![
        tool_turn("c1", "read_file", &json!({"path": "a.txt"}), None),
        tool_turn("c2", "read_file", &json!({"path": "b.txt"}), None),
    ])
    .await;
    let (h, mcp) = setup("s-budget", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({"budget": {"maxTurns": 2}})).await;
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("failed"), Some("budget_exhausted")),
        "{v}"
    );
    assert_eq!(v["result"], Value::Null);
    assert_eq!(v["budget"]["maxTurns"], 2);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_tasks_extension_follows_a_run_by_its_id() {
    let api = Double::start(vec![result_turn("done")]).await;
    let (h, mcp) = setup("s-tasks", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    h.wait_end(&id).await;
    let v = mcp.task_get(&id).await;
    assert_eq!(v["result"]["status"], "completed", "{v}");
    assert!(v.to_string().contains("done"), "{v}");
    let other = h.ingress_as("tunnel:other", "openai-tunnel").await;
    assert!(is_error(&other.task_get(&id).await));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_secret_reaches_a_view_the_trace_or_the_disk_and_a_restart_forgets_the_run() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "read_file",
            &json!({"path": "a.txt"}),
            Some("Looking"),
        ),
        result_turn("fine"),
    ])
    .await;
    let (h, mcp) = setup("s-secret", &[("alpha", &api, KEY_A)], &["read"]).await;
    let id = started(&mcp, json!({})).await;
    h.wait_end(&id).await;
    assert_eq!(
        api.chats()[0].authorization.as_deref(),
        Some(&format!("Bearer {KEY_A}")[..])
    );
    assert_eq!(api.chats()[0].org.as_deref(), Some(HEADER_VALUE));
    let trace = h.win.request("trace.list", json!({})).await.payload;
    assert!(trace.to_string().contains("read_file"));
    let views = json!([
        trace,
        h.win
            .request("trace.export", json!({"payloads": true}))
            .await
            .payload,
        h.audit().await,
        h.log.prompts.lock().unwrap().clone(),
        h.ipc("subagent.status", json!({})).await,
        h.ipc("subagent.runs", json!({})).await,
        h.run(&id).await,
        h.ipc("model.endpoint.list", json!({})).await,
        mcp.call("subagent_get", json!({"runId": id})).await,
    ])
    .to_string();
    let dir = h.dir.clone();
    h.shutdown().await;
    for secret in [KEY_A, HEADER_VALUE] {
        assert!(!views.contains(secret), "{secret} leaked into a view");
        for file in walk(&dir) {
            let bytes = std::fs::read(&file).unwrap_or_default();
            assert!(
                !bytes.windows(secret.len()).any(|w| w == secret.as_bytes()),
                "{secret} was written to {}",
                file.display()
            );
        }
    }
    let h = harness_in(dir).await;
    let gone = h.win.request("subagent.run", json!({"runId": id})).await;
    assert!(gone.error.is_some(), "a run is not revived by a restart");
    h.shutdown().await;
}

/// A gateway that answers a call still running after 900 ms, with subagents on.
async fn short_inline(name: &'static str, api: &Double, ceiling: &[&str]) -> (Harness, Mcp) {
    let h = harness_with(temp_state_dir(name), |c| {
        c.run_inline = Duration::from_millis(900);
    })
    .await;
    enable_subagents(&h, &[("alpha", api, KEY_A)], ceiling).await;
    let mcp = h.local_mcp().init().await;
    // A client that fetched the tool list knows `wait`, so its long calls can be answered early.
    mcp.request("tools/list", json!({})).await;
    (h, mcp)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_of_a_cell_answered_early_lives_until_the_cell_ends() {
    let api = Double::start(vec![
        tool_turn("c1", "read_file", &json!({"path": "a.txt"}), None),
        result_turn("read"),
    ])
    .await;
    let (h, mcp) = short_inline("s-cell-early", &api, &["read", "execute"]).await;
    h.log.hold("run execute");
    h.log.hold("run read_file");
    let r = mcp
        .call("execute", json!({"language": "py", "code": "pass"}))
        .await;
    assert_eq!(structured(&r)["status"], "running", "{r}");
    let call = structured(&r)["callId"].clone();
    let op = h.log.exec.lock().unwrap()[0]["operationId"].clone();
    let started = h
        .win
        .request(
            "eval.toolCall",
            json!({"parentOperationId": op, "requestId": "s1", "tool": "subagent_start", "args": {"task": "Read a.txt."}}),
        )
        .await;
    assert!(started.error.is_none(), "{started:?}");
    let id = started.payload["structuredContent"]["runId"]
        .as_str()
        .unwrap()
        .to_owned();
    eventually(|| h.log.count("read_file") == 1, "the run at work").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let v = mcp.call("subagent_get", json!({"runId": id})).await;
    assert_eq!(structured(&v)["state"], "running", "{v}");

    // The cell ends; the run it started ends with it.
    h.log.release_one("run execute");
    assert_eq!(h.wait_end(&id).await["state"], "cancelled");
    let done = mcp
        .call("wait", json!({"action": "call", "callId": call}))
        .await;
    assert_eq!(structured(&done)["status"], "done", "{done}");
    h.log.release();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_of_a_run_is_never_answered_before_it_ends() {
    let api = Double::start(vec![
        tool_turn("c1", "run_command", &json!({"command": "build"}), None),
        result_turn("built"),
    ])
    .await;
    let (h, mcp) = short_inline("s-no-early", &api, &["execute"]).await;
    h.log.hold("run run_command");
    let id = started(&mcp, json!({"scopes": ["execute"]})).await;
    eventually(|| h.log.count("run_command") == 1, "the command").await;
    tokio::time::sleep(Duration::from_millis(1_800)).await;
    // What the run's model was asked; the other requests are the endpoint's model list.
    let turns = || -> Vec<String> {
        let seen = api.seen.lock().unwrap();
        seen.iter()
            .filter(|s| s.path.ends_with("/chat/completions"))
            .map(|s| s.body["messages"].to_string())
            .collect()
    };
    assert_eq!(turns().len(), 1, "the model has no result yet");
    let exec = h.log.exec.lock().unwrap().last().unwrap().clone();
    assert!(exec["args"]["timeoutMs"].is_null(), "{exec}");
    h.log.release();
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    let told = turns()[1].clone();
    assert!(
        told.contains("ran run_command") && !told.contains("callId"),
        "{told}"
    );
}
