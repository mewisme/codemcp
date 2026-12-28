//! What the journal, the history and the audit say about calls that did not end the ordinary way.
#![allow(missing_docs)]

use crate::common::*;
use crate::support::*;
use codemcp_protocol::{Category, Envelope, ErrorCode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

/// The state `operations.get` shows for a journal row.
async fn state(w: &Client, id: &str) -> Value {
    let r = w.request("operations.get", json!({"id": id})).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    r.payload["operation"]["state"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_that_was_never_sent_is_recorded_as_not_run() {
    let dir = temp_state_dir("never-sent");
    let g = start(cfg(&dir)).await.unwrap();
    // A window that reads nothing: its queue fills and takes no further request.
    let (tx, _rx) = mpsc::channel(64);
    let _attached = g.hub.attach("wa", None, tx.clone()).unwrap();
    for (method, payload) in [
        (
            "workspace.update",
            json!({"label": "wa", "environment": "local", "editor": "test",
                   "folders": [{"scheme": "file", "authority": "", "path": "/proj/a"}]}),
        ),
        ("coordinator.activate", json!({})),
    ] {
        let r = g
            .hub
            .handle("wa", &Envelope::request("1", method, payload))
            .await;
        assert!(r.error.is_none(), "{method}: {:?}", r.error);
    }
    let lease = g.hub.lease().unwrap();
    while tx.try_send(String::new()).is_ok() {}
    let env = exec_env(
        "wa",
        lease.workspace_identity.as_deref().unwrap(),
        lease.generation as u64,
        "op-unsent",
        Category::Write,
    );
    let e = g.hub.execute(env).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::NotActive, "{}", e.message);
    assert_eq!(g.hub.open_effectful(lease.generation), 0);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_caller_that_goes_away_leaves_no_call_running_in_the_journal() {
    let dir = temp_state_dir("dropped-execute");
    let g = start(cfg(&dir)).await.unwrap();
    let silent: Responder = Arc::new(|_| None);
    let w = Client::connect(&dir, "wa", silent).await;
    let ws = w.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    w.activate().await;
    let generation = g.hub.lease().unwrap().generation as u64;
    let mut env = exec_env("wa", &ws, generation, "op-dropped", Category::Read);
    env.deadline_unix_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + 600;
    let gone = tokio::time::timeout(Duration::from_millis(100), g.hub.execute(env)).await;
    assert!(gone.is_err(), "the window has not answered");
    for _ in 0..100 {
        if state(&w, "op-dropped").await != "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(state(&w, "op-dropped").await, "cancelled");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_that_gives_up_on_a_sent_write_leaves_its_outcome_open_to_check() {
    let dir = temp_state_dir("sent-then-moved");
    let g = start(cfg(&dir)).await.unwrap();
    let moved: Responder = Arc::new(|_| {
        Some(Err((
            ErrorCode::WorkspaceChanged,
            "the workspace changed".to_owned(),
        )))
    });
    let w = Client::connect(&dir, "wa", moved).await;
    let ws = w.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    w.activate().await;
    let generation = g.hub.lease().unwrap().generation;
    let env = exec_env("wa", &ws, generation as u64, "op-moved", Category::Write);
    let e = g.hub.execute(env).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::WorkspaceChanged);
    assert_eq!(state(&w, "op-moved").await, "unknown");
    assert_eq!(g.hub.open_effectful(generation), 0, "it blocks nothing");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ids_of_a_restarted_gateway_do_not_collide_with_stored_ones() {
    let dir = temp_state_dir("ids-again");
    for run in 0..2 {
        let g = start(cfg(&dir)).await.unwrap();
        let w = Client::connect(&dir, "wa", ok_responder()).await;
        w.register("/proj/a").await;
        w.activate().await;
        let published: Value =
            serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
        let mcp = Mcp::new(
            published["url"].as_str().unwrap(),
            Some(published["token"].as_str().unwrap().to_owned()),
        );
        let r = mcp.call("read_file", json!({"path": "a.txt"})).await;
        assert!(!is_error(&r), "run {run}: {r}");
        w.close();
        g.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_refused_before_they_run_are_audited_until_the_rate_limit() {
    let h = harness("refused-audit").await;
    let read_only = h
        .ingress_scoped("tunnel:ro", "openai-tunnel", Some(vec![Category::Read]))
        .await;
    let refused = read_only
        .call("edit_file", json!({"path": "a.txt", "edits": []}))
        .await;
    assert!(is_error(&refused), "{refused}");
    let audit = h.audit().await;
    assert!(
        audit.iter().any(|e| e["tool"] == "edit_file"
            && e["principal"] == "tunnel:ro"
            && e["outcome"] == "ApprovalDenied"),
        "{audit:?}"
    );
    let mut limited = false;
    for _ in 0..2000 {
        let r = read_only.call("edit_file", json!({"path": "a.txt"})).await;
        if structured(&r)["error"]["code"] == "RateLimited" {
            limited = true;
            break;
        }
    }
    assert!(limited, "a flood of refusals is slowed down");
    h.shutdown().await;
}
