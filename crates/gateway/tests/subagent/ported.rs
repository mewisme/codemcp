//! Security and data-safety properties of the former managed agents that hold for subagent runs: what a run can reach,
//! who may follow it, what ends it, and what the owner is asked.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::{Client, eventually, ok_responder, open_call, temp_state_dir};
use crate::endpoints::replace_endpoint;
use crate::support::*;
use codemcp_protocol::ErrorCode;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;

async fn setup(name: &'static str, api: &Double, ceiling: &[&str]) -> (Harness, Mcp) {
    let h = harness(name).await;
    enable_subagents(&h, &[("alpha", api, KEY_A)], ceiling).await;
    let mcp = h.local_mcp().init().await;
    (h, mcp)
}

async fn started(mcp: &Mcp, extra: Value) -> String {
    let (r, id) = start_run(mcp, "Summarise the module", extra).await;
    assert!(!is_error(&r), "{}", text(&r));
    id
}

fn asked(h: &Harness) -> usize {
    h.log.prompts.lock().unwrap().len()
}

async fn set_mode(h: &Harness, mode: &str) {
    h.ipc("policy.set", json!({"mode": mode, "confirmed": true}))
        .await;
}

async fn runs(h: &Harness) -> usize {
    h.ipc("subagent.runs", json!({})).await["runs"]
        .as_array()
        .unwrap()
        .len()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_model_that_names_tools_it_was_not_offered_runs_nothing_and_asks_nobody() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "x", "content": "x"}),
            None,
        ),
        tool_turn("c2", "subagent_start", &json!({"task": "more"}), None),
        tool_turn("c3", "run_command", &json!({"command": "ls"}), None),
        tool_turn("c4", "read_file", &json!({"path": "src/a.ts"}), None),
        result_turn("done"),
    ])
    .await;
    let (h, mcp) = setup("p-unoffered", &api, &["read", "write"]).await;
    h.ipc(
        "subagent.configure",
        json!({"patch": {"pathDeny": ["secret/**"]}}),
    )
    .await;
    let id = started(
        &mcp,
        json!({"scopes": ["read", "write"], "policy": {"tools": {"allow": ["read_file", "workspace_info"]}, "paths": {"read": ["src/**"]}}}),
    )
    .await;
    let v = h.wait_end(&id).await;
    assert_eq!(v["state"], "completed", "{v}");
    assert_eq!(h.log.tools(), ["read_file"]);
    assert_eq!(asked(&h), 1, "only about the start");
    assert_eq!(runs(&h).await, 1);
    let chats = api.chats();
    let mut tools = offered(&chats[0]);
    tools.sort();
    assert_eq!(tools, ["read_file", "report_result", "workspace_info"]);
    for chat in &chats[1..4] {
        let last = chat.body["messages"].as_array().unwrap().last().unwrap();
        assert!(last.to_string().contains("unknown tool"), "{last}");
    }
    // The owner's denied paths and the caller's own restriction both travel with the call to the window that enforces them.
    let read = h.log.exec.lock().unwrap()[0].clone();
    let layers = read["pathPolicy"]["layers"].clone();
    assert_eq!(layers.as_array().unwrap().len(), 2, "{read}");
    assert_eq!(layers[0]["deny"], json!(["secret/**"]));
    assert_eq!(layers[1]["read"], json!(["src/**"]));
    assert!(
        h.log.prompts.lock().unwrap()[0]["summary"]
            .to_string()
            .contains("secret/**"),
        "the owner sees the denied paths"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reading_run_reads_only_the_resources_whose_tools_it_may_call() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "resource_read",
            &json!({"uri": "codemcp://tools"}),
            None,
        ),
        Reply::Hang,
    ])
    .await;
    let (h, mcp) = setup("p-resources", &api, &["read"]).await;
    let id = started(&mcp, json!({})).await;
    eventually(|| api.chats().len() == 2, "the tool catalogue was read").await;
    // The catalogue a run reads names nothing it cannot call.
    let messages = api.chats()[1].body["messages"].clone();
    let catalogue = messages.as_array().unwrap().last().unwrap().to_string();
    assert!(catalogue.contains("read_file"), "{catalogue}");
    for hidden in [
        "\\\"run_command\\\"",
        "\\\"write_file\\\"",
        "\\\"subagent_start\\\"",
    ] {
        assert!(!catalogue.contains(hidden), "{hidden}: {catalogue}");
    }

    let service = h.running.hub.subagents.clone();
    let read = |uri: &'static str| service.call_as(&id, "resource_read", json!({"uri": uri}));
    for uri in [
        "codemcp://agents",
        "codemcp://agents/x/result",
        "codemcp://agents/",
        "codemcp://git/drafts/d1",
        "codemcp://git/plans/p1",
        "codemcp://unknown",
    ] {
        assert!(read(uri).await.is_err(), "{uri}");
    }
    // The tool behind a refused family is refused too.
    let draft = json!({"action": "show", "draftId": "d1"});
    assert!(service.call_as(&id, "git_draft", draft).await.is_err());
    assert!(
        h.log.exec.lock().unwrap().is_empty(),
        "refused before any dispatch"
    );
    for uri in [
        "codemcp://workspace/info",
        "codemcp://help/index",
        "codemcp://git/status",
    ] {
        read(uri).await.unwrap();
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_permission_mode_decides_about_the_start_and_never_widens_a_run() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let (h, mcp) = setup("p-modes", &api, &["read", "write"]).await;
    let service = h.running.hub.subagents.clone();
    let write = json!({"path": "x.rs", "content": "x"});

    set_mode(&h, "read_only").await;
    let (r, _) = start_run(&mcp, "x", json!({})).await;
    assert_eq!(structured(&r)["error"]["code"], "ApprovalDenied", "{r}");
    assert_eq!((asked(&h), runs(&h).await), (0, 0));

    // An automatic mode still asks about every start.
    set_mode(&h, "trusted_workspace").await;
    let reader = started(&mcp, json!({})).await;
    assert_eq!(asked(&h), 1);

    set_mode(&h, "full_control").await;
    let writer = started(&mcp, json!({"scopes": ["read", "write"]})).await;
    assert_eq!(asked(&h), 1, "full control asks nothing");
    assert!(
        service
            .call_as(&reader, "write_file", write.clone())
            .await
            .is_err(),
        "nor does it give a run a scope it was not started with"
    );
    service
        .call_as(&writer, "write_file", write.clone())
        .await
        .unwrap();
    // Going back to read-only binds the run that goes on.
    set_mode(&h, "read_only").await;
    assert!(service.call_as(&writer, "write_file", write).await.is_err());
    assert_eq!(h.log.count("write_file"), 1);
    assert_eq!(asked(&h), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_the_owner_cannot_see_completely_is_refused_before_anyone_is_asked() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("p-long", &api, &["read"]).await;
    let (r, _) = start_run(&mcp, &"p".repeat(4001), json!({})).await;
    assert!(is_error(&r) && text(&r).contains("4000"), "{}", text(&r));
    let (r, _) = start_run(&mcp, "fine\u{202E}not", json!({})).await;
    assert!(is_error(&r), "{r}");
    assert_eq!((asked(&h), runs(&h).await), (0, 0));

    let task = format!("{} the end", "p".repeat(3990));
    let (r, _) = start_run(&mcp, &task, json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let shown = h.log.prompts.lock().unwrap()[0]["summary"].to_string();
    assert!(shown.contains(&task), "the whole task is shown");
    assert!(shown.contains("Tool scopes: read\""), "{shown}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refusals_are_audited_as_the_run_that_asked() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("p-audit", &api, &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let refused = h
        .running
        .hub
        .subagents
        .call_as(&id, "subagent_start", json!({"task": "more"}))
        .await;
    assert!(refused.is_err());
    assert!(!is_error(&mcp.call("workspace_info", json!({})).await));
    let events = h.audit().await;
    let own = |tool: &str, outcome: &str| {
        events
            .iter()
            .find(|e| e["tool"] == tool && e["outcome"] == outcome)
            .unwrap_or_else(|| panic!("{tool} {outcome}: {events:?}"))
            .clone()
    };
    assert_eq!(
        own("subagent_start", "InvalidRequest")["agentId"],
        id.as_str()
    );
    // The caller's own calls carry no run.
    assert_eq!(own("workspace_info", "ok")["agentId"], Value::Null);
    assert_eq!(own("subagent_start", "ok")["agentId"], Value::Null);
    h.shutdown().await;
}

// ---- the credential that started a run -------------------------------------------------------------------------

/// A client with a token of its own, and the id of that token.
async fn token_client(h: &Harness, scopes: &[&str]) -> (Mcp, String) {
    let t = h
        .ipc("tokens.create", json!({"name": "a", "scopes": scopes}))
        .await;
    let v: Value =
        serde_json::from_slice(&std::fs::read(h.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let mcp = Mcp::new(
        v["url"].as_str().unwrap(),
        Some(t["secret"].as_str().unwrap().to_owned()),
    )
    .init()
    .await;
    (mcp, t["token"]["id"].as_str().unwrap().to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_revoked_while_the_owner_is_asked_starts_nothing() {
    let api = Double::start(vec![]).await;
    let (h, _) = setup("p-revoked", &api, &["read"]).await;
    let (client, token) = token_client(&h, &["read", "control"]).await;
    h.log
        .silent
        .lock()
        .unwrap()
        .push("approve subagent_start".to_owned());
    let (r, ()) = tokio::join!(start_run(&client, "x", json!({})), async {
        eventually(|| asked(&h) == 1, "the owner was asked").await;
        h.ipc("tokens.revoke", json!({"id": token})).await;
    });
    assert!(is_error(&r.0), "{}", text(&r.0));
    assert_eq!(runs(&h).await, 0);
    assert!(api.chats().is_empty());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cutting_back_a_token_or_switching_the_system_token_off_ends_its_runs() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let (h, system) = setup("p-tokens", &api, &["read", "write"]).await;
    let (client, token) = token_client(&h, &["read", "write", "control"]).await;
    let narrowed = started(&client, json!({"scopes": ["read", "write"]})).await;
    let other = started(&system, json!({})).await;
    h.ipc(
        "tokens.update",
        json!({"id": token, "name": "a", "scopes": ["read", "control"]}),
    )
    .await;
    assert_eq!(h.wait_end(&narrowed).await["reason"], "access_ended");
    assert_eq!(h.run(&other).await["state"], "running");
    h.ipc(
        "tokens.legacy.configure",
        json!({"accepted": false, "confirm": true, "allowNoReplacement": true}),
    )
    .await;
    let v = h.wait_end(&other).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("cancelled"), Some("access_ended"))
    );
    h.shutdown().await;
}

// ---- MCP Tasks --------------------------------------------------------------------------------------------------

fn start_params() -> Value {
    json!({"name": "subagent_start", "arguments": {"task": "analyse"}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_a_client_that_declares_tasks_gets_a_handle_and_only_the_caller_may_use_it() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let (h, mcp) = setup("p-tasks", &api, &["read"]).await;
    let plain = started(&mcp, json!({})).await;
    let plain = mcp.call("subagent_get", json!({"runId": plain})).await;
    assert!(
        plain["result"].get("taskId").is_none() && structured(&plain).get("_task").is_none(),
        "{plain}"
    );
    let modern = h.local_mcp();
    let r = modern.with_tasks("tools/call", start_params()).await;
    assert_eq!(r["result"]["resultType"], "task", "{r}");
    let id = r["result"]["taskId"].as_str().unwrap().to_owned();
    assert!(id.starts_with("sub-"), "{id}");
    // No other tool makes a task.
    let r = modern
        .with_tasks(
            "tools/call",
            json!({"name": "subagent_get", "arguments": {"runId": id}}),
        )
        .await;
    assert!(r["result"].get("taskId").is_none(), "{r}");
    let r = modern.request("tasks/get", json!({"taskId": id})).await;
    assert_eq!(r["error"]["code"], -32021, "no extension, no tasks: {r}");

    let other = h.ingress_as("tunnel:other", "openai-tunnel").await;
    for method in ["tasks/get", "tasks/update", "tasks/cancel"] {
        let of = |id: &str| json!({"taskId": id, "inputResponses": {}});
        let foreign = other.with_tasks(method, of(&id)).await;
        let missing = other.with_tasks(method, of("sub-0")).await;
        assert!(is_error(&foreign), "{method}: {foreign}");
        assert_eq!(foreign["error"], missing["error"], "{method}");
    }
    assert_eq!(h.run(&id).await["state"], "running");
    let before = asked(&h);
    let of = json!({"taskId": id});
    let r = modern.with_tasks("tasks/get", of.clone()).await;
    assert_eq!(r["result"]["status"], "working", "{r}");
    let r = modern.with_tasks("tasks/cancel", of).await;
    assert_eq!(r["result"], json!({"resultType": "complete"}), "{r}");
    assert_eq!(h.wait_end(&id).await["state"], "cancelled");
    assert_eq!(asked(&h), before, "following and cancelling never ask");

    // A refused start is no task.
    h.allow.store(false, Ordering::SeqCst);
    let r = modern.with_tasks("tools/call", start_params()).await;
    assert_eq!(structured(&r)["error"]["code"], "ApprovalDenied", "{r}");
    assert!(r["result"].get("taskId").is_none(), "{r}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_of_another_workspace_is_unknown() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (h, mcp) = setup("p-task-workspace", &api, &["read"]).await;
    let id = started(&mcp, json!({})).await;
    let modern = h.local_mcp();
    assert_eq!(modern.task_get(&id).await["result"]["status"], "working");
    let wb = Client::connect(&h.dir, "wb", ok_responder()).await;
    wb.register("/proj/b").await;
    assert!(wb.activate().await.error.is_none());
    let r = modern.task_get(&id).await;
    assert!(r["error"].to_string().contains("unknown task"), "{r}");
    assert_eq!(h.wait_end(&id).await["reason"], "workspace_changed");
    // The last window goes away: nothing is reachable, nothing is guessed.
    wb.close();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_of_another_workspace_is_marked_and_its_key_starts_nothing_there() {
    let api = Double::start(vec![result_turn("about a")]).await;
    let (h, mcp) = setup("p-other-workspace", &api, &["read"]).await;
    let id = started(&mcp, json!({"idempotencyKey": "audit-1"})).await;
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    let list = mcp.call("subagent_list", json!({})).await;
    assert!(
        structured(&list)["runs"][0].get("otherWorkspace").is_none(),
        "{list}"
    );
    let wb = Client::connect(&h.dir, "wb", ok_responder()).await;
    wb.register("/proj/b").await;
    assert!(wb.activate().await.error.is_none());
    for (tool, args) in [
        ("subagent_list", json!({})),
        ("subagent_wait", json!({"runIds": [id]})),
    ] {
        let r = mcp.call(tool, args).await;
        assert_eq!(structured(&r)["runs"][0]["otherWorkspace"], true, "{r}");
        assert!(text(&r).contains("another workspace"), "{r}");
    }
    let r = mcp.call("subagent_get", json!({"runId": id})).await;
    assert_eq!(structured(&r)["otherWorkspace"], true, "{r}");
    assert_eq!(structured(&r)["result"]["text"], "about a", "{r}");
    // The same request here is about another project: the old answer would be wrong.
    let before = asked(&h);
    let (r, _) = start_run(
        &mcp,
        "Summarise the module",
        json!({"idempotencyKey": "audit-1"}),
    )
    .await;
    assert_eq!(structured(&r)["error"]["code"], "Conflict", "{r}");
    assert!(text(&r).contains(&id), "{r}");
    assert_eq!((asked(&h), api.chats().len()), (before, 1));
    wb.close();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_outlives_the_deadline_of_a_handoff_without_new_calls_and_ends_with_the_reconcile() {
    let api = Double::start(vec![Reply::Hang]).await;
    let h = harness_with(temp_state_dir("p-blocked"), |c| {
        c.transfer_deadline = Duration::from_millis(400);
    })
    .await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read"]).await;
    let mcp = h.local_mcp().init().await;
    let id = started(&mcp, json!({})).await;
    let hub = h.running.hub.clone();
    let (finish, call) = open_call(&hub, "op-blocked", "t").await;
    let wb = Client::connect(&h.dir, "wb", ok_responder()).await;
    wb.register("/proj/b").await;
    wb.activate().await;
    let state = || hub.lease().unwrap().state;
    eventually(
        || state() == codemcp_coordinator::State::Blocked,
        "the handoff to reach its deadline",
    )
    .await;
    // The sweep that ends what is no longer held runs twice a second.
    tokio::time::sleep(Duration::from_millis(1300)).await;
    assert_eq!(h.run(&id).await["state"], "running");
    let read = json!({"path": "a.rs"});
    assert!(hub.subagents.call_as(&id, "read_file", read).await.is_err());
    assert!(h.log.exec.lock().unwrap().is_empty());
    assert!(is_error(&start_run(&mcp, "x", json!({})).await.0));

    let r = wb
        .request("coordinator.reconcile", json!({"acknowledged": true}))
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("interrupted"), Some("workspace_changed")),
        "{v}"
    );
    finish.notify_one();
    let _ = call.await;
    h.shutdown().await;
}

// ---- keys, endpoints and settings -------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_endpoint_that_takes_over_gets_its_own_key_only() {
    let first = Double::start(vec![rate_limited()]).await;
    let second = Double::start(vec![result_turn("done")]).await;
    let h = harness("p-keys").await;
    enable_subagents(
        &h,
        &[("alpha", &first, KEY_A), ("beta", &second, KEY_B)],
        &["read"],
    )
    .await;
    let mcp = h.local_mcp().init().await;
    let id = started(&mcp, json!({})).await;
    assert_eq!(h.wait_end(&id).await["state"], "completed");
    for (api, key) in [(&first, KEY_A), (&second, KEY_B)] {
        let bearer = format!("Bearer {key}");
        let seen = api.seen.lock().unwrap().clone();
        assert!(!seen.is_empty());
        assert!(
            seen.iter()
                .all(|s| s.authorization.as_deref() == Some(&bearer[..]))
        );
    }
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(
        list["endpoints"][0]["accounts"][0]["health"]["state"], "cooling",
        "{list}"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn looking_at_an_endpoint_never_shows_its_key_and_a_bad_change_applies_nothing() {
    let api = Double::start(vec![]).await;
    let (h, _) = setup("p-endpoint", &api, &["read"]).await;
    let of = json!({"endpoint": "alpha"});
    let t = h.ipc("model.endpoint.test", of.clone()).await;
    assert_eq!(
        (&t["ok"], &t["modelCount"]),
        (&json!(true), &json!(1)),
        "{t}"
    );
    let d = h.ipc("model.endpoint.discover", of).await;
    assert!(d["models"].to_string().contains("test-model"), "{d}");
    let p = h
        .ipc("model.endpoint.removePreview", json!({"id": "alpha"}))
        .await;
    assert_eq!(p["accounts"], json!([{"label": "k1", "hasKey": true}]));
    for view in [&t, &d, &p] {
        let s = view.to_string();
        assert!(!s.contains(KEY_A) && !s.contains(HEADER_VALUE), "{s}");
    }

    let before = h.ipc("model.endpoint.list", json!({})).await;
    let mut bad_id = endpoint("alpha", "https://h.example/v1");
    bad_id["id"] = json!("Bad Id");
    let plain_http = endpoint("web", "http://example.com/v1");
    for (method, params) in [
        (
            "model.endpoint.upsert",
            json!({"create": true, "endpoint": bad_id}),
        ),
        (
            "model.endpoint.upsert",
            json!({"create": true, "endpoint": plain_http}),
        ),
        (
            "model.routing.set",
            json!({"workloads": {"coding": [{"endpoint": "nowhere", "model": "m"}]}}),
        ),
    ] {
        let r = h.win.request(method, params.clone()).await;
        assert!(r.error.is_some(), "{method} {params}");
    }
    let revision = before["routing"]["revision"].as_u64().unwrap();
    let r = h
        .win
        .request(
            "model.routing.set",
            json!({"workloads": {}, "revision": revision + 1}),
        )
        .await;
    assert_eq!(r.error.map(|e| e.code), Some(ErrorCode::Conflict));
    let after = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(after["endpoints"], before["endpoints"]);
    assert_eq!(after["routing"], before["routing"]);

    let lab = json!({"id": "lab", "label": "Lab", "family": "openai-chat", "baseUrl": "https://lab.example/v1"});
    let has_lab = |v: &Value| {
        v["templates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "lab" && t["builtIn"] == false)
    };
    let v = h
        .ipc(
            "model.template.upsert",
            json!({"template": lab, "create": true}),
        )
        .await;
    assert!(has_lab(&v), "{v}");
    let v = h.ipc("model.template.remove", json!({"id": "lab"})).await;
    assert!(!has_lab(&v), "{v}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_is_not_sent_to_a_destination_it_was_not_typed_for() {
    let api = Double::start(vec![result_turn("done")]).await;
    let moved = Double::start(vec![result_turn("leaked")]).await;
    let (h, mcp) = setup("p-destination", &api, &["read"]).await;
    replace_endpoint(&h, endpoint("alpha", &moved.base)).await;
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(
        list["endpoints"][0]["accounts"][0]["hasKey"], false,
        "{list}"
    );
    let (r, _) = start_run(&mcp, "x", json!({})).await;
    assert!(is_error(&r), "{r}");
    assert!(moved.seen.lock().unwrap().is_empty());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settings_that_cannot_be_read_keep_subagents_off_and_are_not_written_over() {
    let dir = temp_state_dir("p-damaged");
    let file = dir.join("subagent").join("config.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let damaged = r#"{"version": 1, "enabled": true, "pathDeny": 3}"#;
    std::fs::write(&file, damaged).unwrap();
    let h = harness_in(dir).await;
    let s = h.ipc("subagent.status", json!({})).await;
    assert_eq!(
        (&s["enabled"], &s["fault"], &s["readiness"]),
        (&json!(false), &json!("malformed"), &json!("fault")),
        "{s}"
    );
    let r = h
        .win
        .request("subagent.configure", json!({"patch": {"enabled": true}}))
        .await;
    assert_eq!(r.error.map(|e| e.code), Some(ErrorCode::Conflict));
    let mcp = h.local_mcp().init().await;
    let (r, _) = start_run(&mcp, "x", json!({})).await;
    assert!(
        is_error(&r) && text(&r).contains("not available"),
        "{}",
        text(&r)
    );
    assert_eq!(asked(&h), 0);
    // Everything else works.
    assert!(!is_error(&mcp.call("workspace_info", json!({})).await));
    h.shutdown().await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), damaged);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_path_that_is_no_pattern_is_refused_and_nothing_of_the_change_is_saved() {
    let dir = temp_state_dir("p-pattern");
    let h = harness_in(dir.clone()).await;
    let good = json!({"patch": {"pathDeny": ["secret/**"]}});
    h.ipc("subagent.configure", good).await;
    let before = h.ipc("subagent.status", json!({})).await;
    for bad in ["../outside", "!src", "a/[b"] {
        let patch = json!({"enabled": true, "pathDeny": ["ok/**", bad]});
        let r = h
            .win
            .request("subagent.configure", json!({"patch": patch}))
            .await;
        assert_eq!(
            r.error.map(|e| e.code),
            Some(ErrorCode::InvalidRequest),
            "{bad}"
        );
    }
    assert_eq!(h.ipc("subagent.status", json!({})).await, before);
    h.shutdown().await;
    let h = harness_in(dir).await;
    assert_eq!(h.ipc("subagent.status", json!({})).await, before);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn denied_paths_an_earlier_release_saved_unchecked_can_be_taken_out_one_by_one() {
    let dir = temp_state_dir("p-old-pattern");
    let file = dir.join("subagent").join("config.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let old = json!({"version": 1, "enabled": true, "pathDeny": ["../x", "ok/**", "!y"]});
    std::fs::write(&file, old.to_string()).unwrap();
    let h = harness_in(dir).await;
    let s = h.ipc("subagent.status", json!({})).await;
    assert_eq!((&s["enabled"], &s["fault"]), (&json!(false), &Value::Null));
    assert_eq!(s["config"]["pathDeny"], old["pathDeny"], "nothing is lost");
    let on = json!({"patch": {"enabled": true}});
    let r = h.win.request("subagent.configure", on.clone()).await;
    let e = r.error.expect("a bad entry keeps subagents off");
    assert!(e.message.contains("pathDeny"), "{}", e.message);
    for list in [json!(["ok/**", "!y"]), json!(["ok/**"])] {
        h.ipc("subagent.configure", json!({"patch": {"pathDeny": list}}))
            .await;
    }
    assert_eq!(h.ipc("subagent.configure", on).await["enabled"], true);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_the_gateway_ends_runs_and_a_restart_asks_no_model() {
    let api = Double::start(vec![Reply::Hang, result_turn("again")]).await;
    let (h, mcp) = setup("p-restart", &api, &["read"]).await;
    started(&mcp, json!({})).await;
    eventually(|| !api.chats().is_empty(), "the model was asked").await;
    let dir = h.dir.clone();
    h.shutdown().await;
    eventually(
        || api.gone.load(Ordering::SeqCst),
        "the request to the model to be closed",
    )
    .await;
    let h = harness_in(dir).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(runs(&h).await, 0);
    assert_eq!(api.chats().len(), 1);
    h.shutdown().await;
}
