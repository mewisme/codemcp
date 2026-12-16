//! Plan mode through the REAL gateway: MCP dispatcher, HubBackend, permission mode, managed runtime. The window is the
//! labelled double of `managed_support` (it answers `ui.approve` and `host.exec` and records both). What is under
//! test is the session gate: who is restricted, who is not, and that the plan store never opens a prompt.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use codemcp_protocol::Category;
use managed_support::*;
use serde_json::json;
use std::sync::atomic::Ordering;

async fn setup(name: &'static str) -> (Harness, ScriptedSeam) {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new(name, seam.seams(fast_policy()))).await;
    (h, seam)
}

fn denied(r: &serde_json::Value) -> bool {
    is_error(r) && r["result"]["structuredContent"]["error"]["code"] == "ApprovalDenied"
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_planning_session_is_restricted_and_plan_tools_never_prompt() {
    let (h, _seam) = setup("pm-sessions").await;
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
    let (h, _seam) = setup("pm-stateless").await;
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
    let (h, _seam) = setup("pm-readonly").await;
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
    let (h, _seam) = setup("pm-scopes").await;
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
async fn a_planners_research_child_is_read_only_and_never_changes_a_plan() {
    let (h, seam) = setup("pm-child").await;
    let planner = h.local_mcp().init().await;
    assert!(!is_error(&planner.call("plan_mode_enter", json!({})).await));
    // A planning session may only start read-only children.
    let (r, _) = spawn_agent(
        &planner,
        "Write things",
        json!({"scopes": ["read", "write"]}),
    )
    .await;
    assert!(denied(&r), "{r}");
    let child = spawn_and_claim(&h, &seam, &planner, 0, json!({"scopes": ["read"]})).await;
    // The attested planner keeps writing plans while the child exists; a stranger session cannot.
    assert!(!is_error(
        &planner
            .call(
                "plan_update",
                json!({"planId": "plan-000000000000", "expectedRevision": 1, "body": "x"})
            )
            .await
    ));
    // The child reads and reports; it cannot change a plan nor enter plan mode.
    assert!(!is_error(
        &child
            .mcp
            .call("read_file", json!({"path": "src/a.rs"}))
            .await
    ));
    for tool in [
        "plan_create",
        "plan_update",
        "plan_submit",
        "plan_mode_enter",
    ] {
        let r = child.mcp.call(tool, json!({"title": "T", "body": "x", "planId": "plan-000000000000", "expectedRevision": 1, "expectedLedgerVersion": 1})).await;
        assert!(is_error(&r), "{tool}: {r}");
    }
    assert_eq!(h.log.count("plan_create"), 0);
    assert_eq!(h.log.count("plan_submit"), 0);
    h.allow.store(true, Ordering::SeqCst);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn during_a_claim_window_an_unattested_session_cannot_change_plans_until_the_owner_enrolls_it()
 {
    let (h, seam) = setup("pm-claim").await;
    let parent = h.local_mcp().init().await;
    let stranger = h.local_mcp().init().await;
    let (r, id) = spawn_agent(&parent, "Summarise", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    // Nobody has claimed yet: the stranger could be that child.
    let r = stranger
        .call("plan_create", json!({"title": "T", "body": "# Goal"}))
        .await;
    assert!(denied(&r), "{r}");
    assert!(denied(&stranger.call("plan_mode_enter", json!({})).await));
    assert_eq!(h.log.count("plan_create"), 0);
    // Reads are not gated.
    assert!(!is_error(&stranger.call("plan_list", json!({})).await));
    // The owner sees the refused session and enrolls it.
    let listed = h.ipc("plansession.list", json!({})).await;
    let row = listed["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["state"] == "awaiting-enrollment")
        .expect("the refused session is offered for enrollment")
        .clone();
    let done = h
        .ipc("plansession.enroll", json!({"handle": row["handle"]}))
        .await;
    assert_eq!(done["done"], true);
    let r = stranger
        .call("plan_create", json!({"title": "T", "body": "# Goal"}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    drop((seam, id));
    h.shutdown().await;
}
