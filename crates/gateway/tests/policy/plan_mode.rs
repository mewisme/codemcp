//! Plan mode through the REAL gateway: MCP dispatcher, HubBackend, permission mode, subagent service. The window is the
//! labelled double of `support` (it answers `ui.approve` and `host.exec` and records both). What is under
//! test is the session gate: who is restricted, who is not, and that the plan store never opens a prompt.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::support::*;
use codemcp_protocol::Category;
use serde_json::json;

fn denied(r: &serde_json::Value) -> bool {
    is_error(r) && r["result"]["structuredContent"]["error"]["code"] == "ApprovalDenied"
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_planning_session_is_restricted_and_plan_tools_never_prompt() {
    let h = harness("pm-sessions").await;
    let planner = h.local_mcp().init().await;
    let other = h.local_mcp().init().await;

    let r = planner.call("plan_mode_enter", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(structured(&r)["planMode"], "active");

    // The planner reads and edits plans (no prompt, host reached); everything else is refused before the host.
    assert!(!is_error(
        &planner.call("read_file", json!({"path": "a.txt"})).await
    ));
    let before = h.log.prompts.lock().unwrap().len();
    let r = planner
        .call("plan_create", json!({"title": "T", "body": "# Goal"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        before,
        "a plan edit never asks"
    );
    assert_eq!(h.log.count("plan_create"), 1);
    for (tool, args) in [
        ("write_file", json!({"path": "a.txt", "content": "x"})),
        ("run_command", json!({"command": "echo hi"})),
        (
            "plan_progress",
            json!({"planId": "plan-000000000000", "stepId": "s1", "outcome": "done", "expectedProgressVersion": 0, "approvedRevision": 1, "approvedLedgerHash": format!("sha256:{}", "0".repeat(64))}),
        ),
    ] {
        let r = planner.call(tool, args).await;
        assert!(denied(&r), "{tool}: {r}");
    }
    assert_eq!(h.log.count("write_file"), 0);
    assert_eq!(h.log.count("run_command"), 0);
    assert_eq!(h.log.count("plan_progress"), 0);

    // The submitted review remembers WHICH session submitted it (set by the gateway, never by the caller), so the owner
    // can end exactly that session's plan mode when approving.
    let listed = h.ipc("plansession.list", json!({})).await;
    let handle = listed["sessions"][0]["handle"].as_str().unwrap().to_owned();
    let r = planner
        .call("plan_submit", json!({"planId": "plan-000000000000", "expectedRevision": 1, "expectedLedgerVersion": 1}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let sent = h
        .log
        .exec
        .lock()
        .unwrap()
        .iter()
        .find(|p| p["tool"] == "plan_submit")
        .cloned()
        .expect("plan_submit reached the host");
    assert_eq!(sent["args"]["sessionHandle"], json!(handle));
    let forged = planner
        .call("plan_submit", json!({"planId": "plan-000000000000", "expectedRevision": 1, "expectedLedgerVersion": 1, "sessionHandle": "0000000000000000"}))
        .await;
    assert!(
        is_error(&forged),
        "a caller cannot choose the session handle"
    );

    // Another session of the same principal and workspace is untouched.
    let r = other
        .call("write_file", json!({"path": "b.txt", "content": "x"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.count("write_file"), 1);

    // Deleting a plan is the one plan tool that asks.
    let before = h.log.prompts.lock().unwrap().len();
    let r = other
        .call("plan_delete", json!({"planId": "plan-000000000000"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.prompts.lock().unwrap().len(), before + 1);

    // The owner ends the session: the planner may write again.
    let listed = h.ipc("plansession.list", json!({})).await;
    assert_eq!(listed["sessions"][0]["state"], "planning");
    let done = h.ipc("plansession.end", json!({"handle": handle})).await;
    assert_eq!(done["done"], true);
    let r = planner
        .call("write_file", json!({"path": "c.txt", "content": "x"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stateless_connection_cannot_enter_plan_mode() {
    let h = harness("pm-stateless").await;
    let stateless = h.local_mcp();
    let r = stateless.call("plan_mode_enter", json!({})).await;
    assert!(is_error(&r));
    assert_eq!(
        r["result"]["structuredContent"]["error"]["code"], "UnsupportedCapability",
        "{r}"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_store_only_carve_out_works_in_read_only_mode_and_never_widens_it() {
    let h = harness("pm-readonly").await;
    let r = h
        .win
        .request("policy.set", json!({"mode": "read_only"}))
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let s = h.local_mcp().init().await;
    let r = s
        .call("plan_create", json!({"title": "T", "body": "# Goal"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.count("plan_create"), 1);
    let r = s
        .call("write_file", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert!(is_error(&r), "{r}");
    assert_eq!(h.log.count("write_file"), 0);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_ingress_scopes_stay_authoritative() {
    let h = harness("pm-scopes").await;
    let read_only = h
        .ingress_scoped("tunnel:ro", "openai-tunnel", Some(vec![Category::Read]))
        .await;
    let r = read_only
        .call("plan_create", json!({"title": "T", "body": "# Goal"}))
        .await;
    assert!(is_error(&r), "{r}");
    assert_eq!(h.log.count("plan_create"), 0);
    let r = read_only.call("plan_list", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    // A Write scope without Control may edit but neither submit nor enter plan mode.
    let writer = h
        .ingress_scoped(
            "tunnel:rw",
            "openai-tunnel",
            Some(vec![Category::Read, Category::Write]),
        )
        .await
        .with_openai_session("conv-1");
    assert!(!is_error(
        &writer
            .call("plan_create", json!({"title": "T", "body": "# Goal"}))
            .await
    ));
    assert!(is_error(&writer.call("plan_mode_enter", json!({})).await));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_planner_starts_read_only_runs_only_and_a_run_never_changes_a_plan() {
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let h = harness("pm-run").await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let planner = h.local_mcp().init().await;
    assert!(!is_error(&planner.call("plan_mode_enter", json!({})).await));
    let (r, _) = start_run(&planner, "Write it", json!({"scopes": ["read", "write"]})).await;
    assert!(denied(&r), "{r}");
    assert!(h.log.prompts.lock().unwrap().is_empty(), "nobody was asked");
    let (r, _) = start_run(&planner, "Read it", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let (r, id) = start_run(&planner, "Read it too", json!({"scopes": ["read"]})).await;
    assert!(!is_error(&r), "{}", text(&r));
    // The planner follows its runs and goes on with its plan meanwhile.
    for (tool, args) in [
        ("subagent_get", json!({"runId": id})),
        ("subagent_list", json!({})),
        ("subagent_wait", json!({"runIds": [id], "timeoutMs": 1000})),
        ("subagent_capacity", json!({})),
        (
            "plan_update",
            json!({"planId": "plan-000000000000", "expectedRevision": 1, "body": "x"}),
        ),
    ] {
        let r = planner.call(tool, args).await;
        assert!(!is_error(&r), "{tool}: {}", text(&r));
    }
    // The run reads; it cannot change a plan nor enter plan mode.
    let service = h.running.hub.subagents.clone();
    service
        .call_as(&id, "read_file", json!({"path": "src/a.rs"}))
        .await
        .unwrap();
    for (tool, args) in [
        ("plan_create", json!({"title": "T", "body": "x"})),
        (
            "plan_update",
            json!({"planId": "plan-000000000000", "expectedRevision": 1, "body": "x"}),
        ),
        (
            "plan_submit",
            json!({"planId": "plan-000000000000", "expectedRevision": 1, "expectedLedgerVersion": 1}),
        ),
        ("plan_mode_enter", json!({})),
    ] {
        let e = service.call_as(&id, tool, args).await.unwrap_err();
        assert!(e.contains("not available to a subagent"), "{tool}: {e}");
    }
    assert_eq!(h.log.count("plan_create"), 0);
    assert_eq!(h.log.count("plan_submit"), 0);
    assert_eq!(h.log.count("plan_update"), 1, "the planner's own");
    let r = planner.call("subagent_cancel", json!({"runId": id})).await;
    assert!(!is_error(&r), "{}", text(&r));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_keeps_no_plan_state_and_what_it_was_given_before_plan_mode() {
    let api = Double::start(vec![Reply::Hang]).await;
    let h = harness("pm-run-state").await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let session = h.local_mcp().init().await;
    let (r, id) = start_run(&session, "Write it", json!({"scopes": ["read", "write"]})).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert!(!is_error(&session.call("plan_mode_enter", json!({})).await));
    let write = json!({"path": "a.txt", "content": "x"});
    assert!(denied(&session.call("write_file", write.clone()).await));
    // The run was approved with write scope before; every write of it is still asked about.
    let asked = h.log.prompts.lock().unwrap().len();
    h.running
        .hub
        .subagents
        .call_as(&id, "write_file", write)
        .await
        .unwrap();
    assert_eq!(h.log.prompts.lock().unwrap().len(), asked + 1);
    assert_eq!(h.log.count("write_file"), 1);
    let listed = h.ipc("plansession.list", json!({})).await;
    assert_eq!(
        listed["sessions"].as_array().unwrap().len(),
        1,
        "only the session that entered plan mode: {listed}"
    );
    h.shutdown().await;
}
