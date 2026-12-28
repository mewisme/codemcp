//! What ends a call and what it left running, through the real gateway: the client that made it, the end of its access, the
//! end of its subagent run. The window is a labelled test double for the workspace host: a slow command runs until
//! `host.cancel` names it or the test lets it end.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::*;
use crate::support::{
    Double, KEY_A, Mcp, Reply, enable_subagents_from, is_error, result_turn, start_run, structured,
    text, tool_turn,
};
use codemcp_gateway::run::Running;
use codemcp_protocol::ErrorCode;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Ended {
    cancelled: HashSet<String>,
    /// Slow commands may end by themselves.
    released: bool,
}

#[derive(Default)]
struct Host {
    execs: Mutex<Vec<Value>>,
    /// Operation ids `host.cancel` named, once each.
    ended: Mutex<Ended>,
    wake: Condvar,
}

impl Host {
    fn ran(&self, tool: &str) -> Vec<Value> {
        let all = self.execs.lock().unwrap();
        all.iter().filter(|p| p["tool"] == tool).cloned().collect()
    }
    fn cancelled(&self) -> usize {
        self.ended.lock().unwrap().cancelled.len()
    }
    fn release(&self) {
        self.ended.lock().unwrap().released = true;
        self.wake.notify_all();
    }
    /// The arguments of every request to end somebody's work.
    fn ends(&self) -> Vec<Value> {
        self.ran("operations_end")
            .iter()
            .map(|p| p["args"].clone())
            .collect()
    }
}

fn responder(h: Arc<Host>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(json!({
            "approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"
        }))),
        Some("host.cancel") => {
            let id = e.payload["operationId"].as_str().unwrap().to_owned();
            h.ended.lock().unwrap().cancelled.insert(id);
            h.wake.notify_all();
            Some(Ok(json!({"cancelRequested": true})))
        }
        Some("host.exec") => {
            h.execs.lock().unwrap().push(e.payload.clone());
            let tool = e.payload["tool"].as_str().unwrap_or("");
            if e.payload["args"]["command"] == "slow" {
                let id = e.payload["operationId"].as_str().unwrap();
                let (g, _) = h
                    .wake
                    .wait_timeout_while(h.ended.lock().unwrap(), Duration::from_secs(20), |g| {
                        !g.released && !g.cancelled.contains(id)
                    })
                    .unwrap();
                if g.cancelled.contains(id) {
                    return Some(Err((ErrorCode::Cancelled, "stopped".into())));
                }
            }
            Some(Ok(json!({
                "content": [{"type": "text", "text": format!("ran {tool}")}],
                "structuredContent": {"tool": tool, "resources": []}
            })))
        }
        _ => Some(Ok(json!({}))),
    })
}

struct Rig {
    g: Running,
    dir: std::path::PathBuf,
    w: Client,
    host: Arc<Host>,
}

async fn rig(name: &str) -> Rig {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    c.transfer_deadline = Duration::from_secs(20);
    let g = start(c).await.unwrap();
    let host = Arc::new(Host::default());
    let w = Client::connect(&dir, "wa", responder(host.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    Rig { g, dir, w, host }
}

impl Rig {
    fn mcp(&self) -> Mcp {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        Mcp::new(
            v["url"].as_str().unwrap(),
            Some(v["token"].as_str().unwrap().to_owned()),
        )
    }
    async fn end(self) {
        self.host.release();
        self.w.close();
        self.g.shutdown().await;
    }
}

const SLOW: fn() -> Value = || json!({"command": "slow"});

/// Starts the slow command as request 2 of a session and waits until the host runs it.
async fn slow(r: &Rig, m: &Arc<Mcp>) -> tokio::task::JoinHandle<Value> {
    let before = r.host.ran("run_command").len();
    let call = tokio::spawn({
        let m = Arc::clone(m);
        async move { m.call("run_command", SLOW()).await }
    });
    eventually(
        || r.host.ran("run_command").len() > before,
        "the command to run",
    )
    .await;
    call
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_stops_its_own_running_call_and_nobody_elses() {
    let r = rig("stop-own").await;
    // Once with a client that keeps tickets and once with one that does not know them.
    for listed in [false, true] {
        if listed {
            r.mcp().request("tools/list", json!({})).await;
        }
        let m = Arc::new(r.mcp().init().await);
        let other = r.mcp().init().await;
        let stopped = r.host.cancelled();
        let call = slow(&r, &m).await;
        let cancel = json!({"requestId": 2});
        assert!(
            other
                .notify("notifications/cancelled", cancel.clone())
                .await
        );
        assert!(
            m.notify("notifications/cancelled", json!({"requestId": 3}))
                .await
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(r.host.cancelled(), stopped, "another session or request");
        assert!(!call.is_finished());

        assert!(m.notify("notifications/cancelled", cancel).await);
        let answer = tokio::time::timeout(Duration::from_secs(5), call)
            .await
            .expect("the call ends with its command")
            .unwrap();
        assert!(text(&answer).contains("Cancelled"), "{answer}");
        assert_eq!(r.host.cancelled(), stopped + 1);
        // Asking for it again is a new call, not the one that was cancelled.
        let again = slow(&r, &m).await;
        assert!(!again.is_finished());
        again.abort();
    }
    r.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_whose_client_went_away_goes_on_and_a_retry_finds_it() {
    let r = rig("stop-gone").await;
    ok(
        &r.w,
        "policy.set",
        json!({"mode": "full_control", "confirmed": true}),
    )
    .await;
    let m = r.mcp();
    m.request("tools/list", json!({})).await;
    let m = Arc::new(m);
    slow(&r, &m).await.abort();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(r.host.cancelled(), 0, "a lost connection stops nothing");

    let again = m.call("run_command", SLOW()).await;
    let s = structured(&again);
    assert_eq!(s["status"], "running", "{again}");
    assert!(!text(&again).contains("approve"), "{again}");
    assert_eq!(r.host.ran("run_command").len(), 1, "it runs once");
    r.host.release();
    let done = m.call("wait", s["next"]["arguments"].clone()).await;
    assert_eq!(structured(&done)["status"], "done", "{done}");
    assert_eq!(structured(&done)["result"]["tool"], "run_command");
    r.end().await;
}

async fn ok(w: &Client, method: &str, payload: Value) -> Value {
    let r = w.request(method, payload).await;
    assert!(r.error.is_none(), "{method}: {:?}", r.error);
    r.payload
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_a_token_ends_its_calls_and_what_they_left_running() {
    let r = rig("stop-revoke").await;
    let made = ok(
        &r.w,
        "tokens.create",
        json!({"name": "ci", "scopes": ["read", "execute"], "connections": ["local"], "expiry": {"preset": "24h"}}),
    )
    .await;
    let id = made["token"]["id"].as_str().unwrap();
    let url: Value =
        serde_json::from_slice(&std::fs::read(r.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let theirs = Arc::new(Mcp::new(
        url["url"].as_str().unwrap(),
        Some(made["secret"].as_str().unwrap().to_owned()),
    ));
    let ours = Arc::new(r.mcp());
    let (kept, ended) = (slow(&r, &ours).await, slow(&r, &theirs).await);
    let caller = r.host.ran("run_command")[1]["callerId"].clone();

    ok(&r.w, "tokens.revoke", json!({"id": id})).await;
    tokio::time::timeout(Duration::from_secs(5), ended)
        .await
        .expect("the call ends with the token")
        .unwrap();
    // The host ends the processes, shells and kernels of exactly this client.
    eventually(|| !r.host.ends().is_empty(), "the host to be told").await;
    assert_eq!(r.host.ends(), [json!({"caller": caller})]);
    assert_eq!(r.host.ran("operations_end")[0]["callerId"], "ui-operations");
    assert_eq!(r.host.cancelled(), 1);
    assert!(!kept.is_finished());

    r.g.hub.on_principal_revoked("oauth:");
    eventually(|| r.host.ends().len() == 2, "the grants to be ended").await;
    assert_eq!(r.host.ends()[1], json!({"callerPrefix": "oauth:"}));
    kept.abort();
    r.end().await;
}

async fn subagents(name: &str, replies: Vec<Reply>) -> (Rig, Double, Mcp) {
    let r = rig(name).await;
    let api = Double::start(replies).await;
    enable_subagents_from(&r.w, &[("alpha", &api, KEY_A)], &["read", "execute"]).await;
    let m = r.mcp().init().await;
    (r, api, m)
}

async fn ended(r: &Rig, id: &str) -> Value {
    for _ in 0..400 {
        let v = ok(&r.w, "subagent.run", json!({"runId": id})).await;
        if !matches!(v["state"].as_str(), Some("queued" | "running")) {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("run {id} never ended");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_a_run_stops_its_command_and_its_processes_and_starts_nothing_again() {
    let (r, api, m) = subagents(
        "stop-run",
        vec![
            tool_turn("c1", "run_command", &SLOW(), None),
            result_turn("a second attempt"),
        ],
    )
    .await;
    let start = json!({"scopes": ["read", "execute"], "idempotencyKey": "k1"});
    let (first, id) = start_run(&m, "Run it", start.clone()).await;
    assert!(!is_error(&first), "{}", text(&first));
    eventually(|| r.host.ran("run_command").len() == 1, "the command").await;

    let stop = m.call("subagent_cancel", json!({"runId": id})).await;
    assert!(!is_error(&stop), "{stop}");
    // The same request again names the run that ends; it does not start next to the command.
    assert_eq!(start_run(&m, "Run it", start).await.1, id);
    let v = ended(&r, &id).await;
    assert_eq!(
        v["state"], "cancelled",
        "the command said how it ended: {v}"
    );
    assert_eq!(r.host.cancelled(), 1);
    assert_eq!((api.chats().len(), r.host.ran("run_command").len()), (1, 1));
    eventually(|| !r.host.ends().is_empty(), "the processes to be ended").await;
    let caller = r.host.ran("run_command")[0]["callerId"].clone();
    assert_eq!(
        r.host.ends(),
        [json!({"caller": caller, "agentId": id, "keepProcesses": false})]
    );
    r.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_that_completed_leaves_its_processes_to_its_caller_and_nothing_else() {
    let (r, _api, m) = subagents(
        "stop-done",
        vec![
            tool_turn("c1", "process_start", &json!({"command": "serve"}), None),
            result_turn("the server runs"),
        ],
    )
    .await;
    let (_, id) = start_run(&m, "Serve", json!({"scopes": ["read", "execute"]})).await;
    assert_eq!(ended(&r, &id).await["state"], "completed");
    eventually(|| !r.host.ends().is_empty(), "the host to be told").await;
    let started = r.host.ran("process_start")[0].clone();
    assert_eq!(
        started["agentId"],
        id.as_str(),
        "the host knows whose it is"
    );
    assert_eq!(
        r.host.ends(),
        [json!({"caller": started["callerId"], "agentId": id, "keepProcesses": true})]
    );
    r.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_switch_in_the_editor_is_told_to_every_client_before_it_changes_anything() {
    let r = rig("stop-switch").await;
    let m = r.mcp();
    let write = || m.call("write_file", json!({"path": "a.txt", "content": "x"}));
    assert_eq!(text(&write().await), "ran write_file");
    let host = Arc::new(Host::default());
    let b = Client::connect(&r.dir, "wb", responder(host.clone())).await;
    b.register("/proj/b").await;

    // The handoff has to wait for a call, so the workspace changes when that call ends.
    let (finish, call) = open_call(&r.g.hub, "op-open", "browser_open").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    finish.notify_one();
    call.await.unwrap().unwrap();
    eventually(
        || r.g.hub.lease().unwrap().window_id.as_deref() == Some("wb"),
        "the handoff",
    )
    .await;
    let read = m.call("read_file", json!({"path": "a.txt"})).await;
    assert!(read.to_string().contains("another workspace"), "{read}");
    let refused = write().await;
    assert!(text(&refused).contains("WorkspaceChanged"), "{refused}");
    assert!(text(&refused).contains("wb"), "{refused}");
    assert!(host.ran("write_file").is_empty());
    assert_eq!(text(&write().await), "ran write_file");

    // The same workspace released and activated again is no news.
    let generation = r.g.hub.lease().unwrap().generation;
    let args = json!({"generation": generation});
    ok(&b, "coordinator.deactivate", args).await;
    b.activate().await;
    assert_eq!(text(&write().await), "ran write_file");
    // Released and another one activated is.
    let generation = r.g.hub.lease().unwrap().generation;
    let args = json!({"generation": generation});
    ok(&b, "coordinator.deactivate", args).await;
    r.w.activate().await;
    assert!(text(&write().await).contains("WorkspaceChanged"));
    // A client that waited for the change and was told so is not told twice.
    b.activate().await;
    let known = json!({"action": "workspace", "generation": generation});
    let told = m.call("wait", known).await;
    assert_eq!(structured(&told)["status"], "changed", "{told}");
    assert_eq!(text(&write().await), "ran write_file");
    b.close();
    r.end().await;
}
