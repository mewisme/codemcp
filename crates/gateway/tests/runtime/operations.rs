//! The operation registry through the real gateway: what blocks a deactivation, stopping it, and what is never stopped.
//! The window is a labelled test double for the workspace host: it answers `host.exec` (including the internal
//! `operations_*` tools) and `host.cancel` the way the extension does.
#![allow(missing_docs)]
#![allow(clippy::await_holding_lock)]

use crate::common::*;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Host {
    /// Resources the host reports (process of another principal, the user's own debug session, ...).
    resources: Mutex<Vec<Value>>,
    /// A long `run_command` ends when this is set by `host.cancel`.
    cancelled: AtomicBool,
    /// The host does not answer `operations_snapshot` (it is gone or hung).
    snapshot_fails: AtomicBool,
    /// How long `operations_stop` takes to answer.
    stop_delay_ms: Mutex<u64>,
    /// `operations_stop` calls that run right now, and the most there were at once.
    stopping: AtomicUsize,
    stopping_most: AtomicUsize,
    stops: Mutex<Vec<Value>>,
    cancels: Mutex<Vec<Value>>,
}

fn responder(h: Arc<Host>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(json!({
            "approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"
        }))),
        Some("host.cancel") => {
            h.cancels.lock().unwrap().push(e.payload.clone());
            h.cancelled.store(true, SeqCst);
            Some(Ok(json!({"cancelRequested": true})))
        }
        Some("host.exec") => {
            let tool = e.payload["tool"].as_str().unwrap_or("");
            match tool {
                "operations_snapshot" if h.snapshot_fails.load(SeqCst) => Some(Err((
                    codemcp_protocol::ErrorCode::RemoteDisconnected,
                    "host gone".into(),
                ))),
                "operations_snapshot" => Some(Ok(json!({
                    "structuredContent": {"resources": h.resources.lock().unwrap().clone()}
                }))),
                "operations_stop" => {
                    let delay = Duration::from_millis(*h.stop_delay_ms.lock().unwrap());
                    h.stopping_most
                        .fetch_max(h.stopping.fetch_add(1, SeqCst) + 1, SeqCst);
                    std::thread::sleep(delay);
                    h.stopping.fetch_sub(1, SeqCst);
                    let id = e.payload["args"]["id"].as_str().unwrap_or("").to_owned();
                    h.stops.lock().unwrap().push(e.payload["args"].clone());
                    if e.payload["args"]["acknowledged"] == true {
                        h.resources
                            .lock()
                            .unwrap()
                            .retain(|r| r["id"] != id.as_str());
                        return Some(Ok(json!({
                            "structuredContent": {"state": "unknown", "confirmed": false, "proof": "unknown", "reconciled": true}
                        })));
                    }
                    for r in h.resources.lock().unwrap().iter_mut() {
                        if r["id"] == id.as_str() && r["terminable"] == true {
                            r["state"] = json!("cancelled");
                            r["cancel"] = json!("confirmed");
                            r["terminable"] = json!(false);
                        }
                    }
                    Some(Ok(json!({
                        "structuredContent": {"state": "cancelled", "cancel": "confirmed", "confirmed": true}
                    })))
                }
                "run_command" if e.payload["args"]["command"] == "sleep-forever" => {
                    for _ in 0..800 {
                        if h.cancelled.load(SeqCst) {
                            return Some(Err((
                                codemcp_protocol::ErrorCode::Cancelled,
                                "the command was cancelled".into(),
                            )));
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    None
                }
                _ => Some(Ok(json!({
                    "content": [{"type": "text", "text": "done"}],
                    "structuredContent": {"tool": tool}
                }))),
            }
        }
        _ => Some(Ok(json!({}))),
    })
}

struct Mcp {
    url: String,
    token: String,
}
fn mcp(dir: &std::path::Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    }
}
async fn call(m: &Mcp, name: &str, args: Value) -> Value {
    let r = reqwest::Client::new()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}).to_string())
        .send()
        .await
        .unwrap();
    r.json::<Value>().await.unwrap()["result"].clone()
}
fn code(r: &Value) -> &str {
    r["structuredContent"]["error"]["code"]
        .as_str()
        .unwrap_or("")
}

fn process(id: &str, owner: &str, parent: &str) -> Value {
    json!({
        "kind": "process", "id": id, "tool": "process_start", "principal": owner, "generation": 1,
        "state": "running", "startedAt": 1000, "updatedAt": 1000, "cancel": "none",
        "summary": "npm …", "parentId": parent, "owner": "mcp", "cancellable": true, "terminable": true
    })
}

async fn rig(
    name: &str,
    resources: Vec<Value>,
) -> (
    codemcp_gateway::run::Running,
    std::path::PathBuf,
    Client,
    Arc<Host>,
) {
    let dir = temp_state_dir(name);
    let g = start(cfg(&dir)).await.unwrap();
    let h = Arc::new(Host::default());
    *h.resources.lock().unwrap() = resources;
    let w = Client::connect(&dir, "wa", responder(h.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    (g, dir, w, h)
}

async fn until_async<F, Fut>(mut f: F, what: &str)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..200 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

fn items(p: &Value) -> Vec<Value> {
    p["items"].as_array().cloned().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_in_flight_call_blocks_deactivation_is_stopped_on_request_and_ends_cancelled() {
    let (g, dir, w, h) = rig("ops-call", vec![]).await;
    let m = mcp(&dir);
    let running = tokio::spawn({
        let (url, token) = (m.url.clone(), m.token.clone());
        async move {
            call(
                &Mcp { url, token },
                "run_command",
                json!({"command": "sleep-forever"}),
            )
            .await
        }
    });
    until_async(
        || async {
            w.request("operations.blockers", json!({})).await.payload["blockers"]
                .as_array()
                .is_some_and(|b| !b.is_empty())
        },
        "the call to show up as a blocker",
    )
    .await;
    let b = w.request("operations.blockers", json!({})).await.payload;
    let v = &b["blockers"][0];
    assert_eq!(v["kind"], "call");
    assert_eq!(v["tool"], "run_command");
    assert_eq!(v["summary"], "run_command: sleep-forever …");
    assert_eq!(
        (v["principal"].as_str(), v["ingress"].as_str()),
        (Some("local-token"), Some("http"))
    );
    assert_eq!(
        (
            v["state"].as_str(),
            v["blocking"].clone(),
            v["cancellable"].clone()
        ),
        (Some("running"), json!(true), json!(true))
    );
    assert_eq!(b["canDeactivate"], false);
    // A deactivation without stopping anything is refused, not forced.
    let generation_id = v["generation"].as_i64().unwrap();
    let busy = w
        .request(
            "coordinator.deactivate",
            json!({"generation": generation_id}),
        )
        .await;
    assert!(busy.error.is_some(), "{busy:?}");
    // Another window does not get to stop it.
    let other = Client::connect(&dir, "wb", ok_responder()).await;
    let denied = other
        .request("operations.stop", json!({"id": v["id"]}))
        .await;
    assert!(denied.error.is_some(), "only the holder stops work");
    assert!(h.cancels.lock().unwrap().is_empty());
    // Stop: requested first, confirmed only when the call really ended.
    let id = v["id"].as_str().unwrap().to_owned();
    let stop = w
        .request("operations.stop", json!({"id": id}))
        .await
        .payload;
    assert_eq!(stop["confirmed"], false, "{stop}");
    assert!(
        matches!(
            stop["operation"]["state"].as_str(),
            Some("cancel_requested" | "cancelled")
        ),
        "{stop}"
    );
    let r = running.await.unwrap();
    assert_eq!(code(&r), "Cancelled", "{r}");
    assert_eq!(h.cancels.lock().unwrap().len(), 1);
    assert_eq!(h.cancels.lock().unwrap()[0]["operationId"], id.as_str());
    // Now it is a finished call, listed only when asked for, and nothing blocks any more.
    let again = w.request("operations.stop", json!({"id": id})).await;
    assert!(
        again.error.is_some(),
        "stopping twice is refused, not repeated"
    );
    let b = w.request("operations.blockers", json!({})).await.payload;
    assert_eq!(b["canDeactivate"], true, "{b}");
    let calls = w
        .request("operations.list", json!({"kind": "call"}))
        .await
        .payload;
    let row = items(&calls)
        .into_iter()
        .find(|x| x["id"] == id.as_str())
        .unwrap();
    assert_eq!(
        (row["state"].as_str(), row["outcome"].as_str()),
        (Some("cancelled"), Some("cancelled"))
    );
    assert!(
        w.request(
            "coordinator.deactivate",
            json!({"generation": generation_id})
        )
        .await
        .error
        .is_none()
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resources_are_separate_rows_linked_to_their_call_and_foreign_or_user_work_is_never_stopped()
 {
    let mut debug = json!({
        "kind": "debug", "id": "dbg-user", "tool": "debug_launch", "principal": "", "generation": 1,
        "state": "running", "startedAt": 900, "updatedAt": 900, "cancel": "none", "summary": "debug session",
        "owner": "user", "cancellable": false, "terminable": false,
        "stopDisabledReason": "This is your own debug session; CodeMCP can only stop sessions it started."
    });
    debug["owner"] = json!("user");
    let (g, dir, w, h) = rig(
        "ops-resources",
        vec![process("proc-1", "bob", "op-parent"), debug],
    )
    .await;
    // The call that started the process is finished: only the process is listed by default (no duplicate row).
    let m = mcp(&dir);
    let r = call(&m, "workspace_info", json!({})).await;
    assert_eq!(r["isError"], false);
    let list = w.request("operations.list", json!({})).await.payload;
    let all = items(&list);
    assert!(
        all.iter()
            .any(|x| x["id"] == "proc-1" && x["kind"] == "process" && x["parentId"] == "op-parent"),
        "{list}"
    );
    assert!(
        all.iter().all(|x| x["kind"] != "call"),
        "finished calls are not repeated beside their resources: {list}"
    );
    let user = all.iter().find(|x| x["id"] == "dbg-user").unwrap();
    assert_eq!(
        (
            user["owner"].as_str(),
            user["blocking"].clone(),
            user["terminable"].clone()
        ),
        (Some("user"), json!(false), json!(false))
    );
    let get = w
        .request("operations.get", json!({"id": "op-parent"}))
        .await;
    assert!(
        get.error.is_some(),
        "the parent call is not in the journal of this gateway"
    );
    // The user's session cannot be stopped, even by name.
    let e = w
        .request("operations.stop", json!({"id": "dbg-user"}))
        .await;
    assert!(e.error.is_some(), "{e:?}");
    assert!(
        h.stops.lock().unwrap().is_empty(),
        "nothing was sent to the host"
    );
    // Blockers: the running process of another principal blocks (it would end with the workspace), the user's session does not.
    let b = w.request("operations.blockers", json!({})).await.payload;
    let ids: Vec<&str> = b["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["proc-1"], "{b}");
    // Deactivating without stopping it is refused; with stopEligible it is stopped, confirmed, then released.
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    let generation_id = lease["lease"]["generation"].as_i64().unwrap();
    assert!(
        w.request(
            "coordinator.deactivate",
            json!({"generation": generation_id})
        )
        .await
        .error
        .is_some()
    );
    let done = w
        .request(
            "coordinator.deactivate",
            json!({"generation": generation_id, "stopEligible": true}),
        )
        .await;
    assert!(done.error.is_none(), "{done:?}");
    assert_eq!(h.stops.lock().unwrap().len(), 1);
    assert_eq!(
        h.stops.lock().unwrap()[0],
        json!({"kind": "process", "id": "proc-1"})
    );
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::None
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_new_is_admitted_while_the_workspace_is_being_emptied() {
    let (g, dir, w, h) = rig("ops-quiesce", vec![process("proc-1", "alice", "op-x")]).await;
    *h.stop_delay_ms.lock().unwrap() = 700;
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    let generation_id = lease["lease"]["generation"].as_i64().unwrap();
    let releasing = tokio::spawn({
        let w = Arc::new(w);
        let w2 = w.clone();
        async move {
            let r = w2
                .request(
                    "coordinator.deactivate",
                    json!({"generation": generation_id, "stopEligible": true}),
                )
                .await;
            (r, w)
        }
    });
    tokio::time::sleep(Duration::from_millis(250)).await;
    let m = mcp(&dir);
    let r = call(&m, "write_file", json!({"path": "a.txt", "content": "x"})).await;
    assert_eq!(code(&r), "NotActive", "{r}");
    assert!(
        r["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("being released"),
        "{r}"
    );
    // Reading is still fine: the workspace is not gone yet, and reads change nothing.
    let read = call(&m, "workspace_info", json!({})).await;
    assert_eq!(read["isError"], false, "{read}");
    let (done, _w) = releasing.await.unwrap();
    assert!(done.error.is_none(), "{done:?}");
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::None
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ending_the_gateway_refuses_new_work_first_and_waits_only_briefly_for_the_rest() {
    let (g, dir, _w, _h) = rig("ops-ending", vec![]).await;
    let m = mcp(&dir);
    let (_finish, open) = open_call(&g.hub, "op-open", "browser_open").await;
    let begun = std::time::Instant::now();
    let ending = tokio::spawn(g.shutdown_within(codemcp_gateway::run::PARENT_GONE));
    eventually(
        || !dir.join("endpoint.json").exists(),
        "the endpoint file to go",
    )
    .await;
    let r = call(&m, "write_file", json!({"path": "a.txt", "content": "x"})).await;
    assert_eq!(code(&r), "TransportUnavailable", "{r}");
    ending.await.unwrap();
    assert!(
        begun.elapsed() < Duration::from_secs(2),
        "{:?}",
        begun.elapsed()
    );
    open.abort();
    let db = rusqlite::Connection::open(dir.join("coordinator.db")).unwrap();
    let written: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM operations WHERE tool='write_file'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(written, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lists_are_paged_filtered_and_carry_no_arguments() {
    let many: Vec<Value> = (0..7)
        .map(|i| process(&format!("proc-{i}"), "alice", "op-p"))
        .collect();
    let (g, _dir, w, _h) = rig("ops-page", many).await;
    let first = w
        .request("operations.list", json!({"limit": 3}))
        .await
        .payload;
    assert_eq!(items(&first).len(), 3);
    let c1 = first["nextCursor"].as_str().unwrap().to_owned();
    let second = w
        .request("operations.list", json!({"limit": 3, "cursor": c1}))
        .await
        .payload;
    let third = w
        .request(
            "operations.list",
            json!({"limit": 3, "cursor": second["nextCursor"]}),
        )
        .await
        .payload;
    assert_eq!(items(&third).len(), 1);
    assert!(third["nextCursor"].is_null());
    let mut ids: Vec<String> = [first, second, third]
        .iter()
        .flat_map(items)
        .map(|v| v["id"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 7, "pages do not overlap or skip");
    assert_eq!(first_counts(&w).await["running"], 7);
    let none = w
        .request("operations.list", json!({"kind": "browser"}))
        .await
        .payload;
    assert!(items(&none).is_empty());
    assert!(
        w.request("operations.list", json!({"kind": "nonsense"}))
            .await
            .error
            .is_some()
    );
    assert!(
        w.request("operations.list", json!({"cursor": "x"}))
            .await
            .error
            .is_some()
    );
    g.shutdown().await;
}

async fn first_counts(w: &Client) -> Value {
    w.request("operations.list", json!({})).await.payload["counts"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_running_download_is_listed_and_stoppable_but_never_blocks_deactivation() {
    let download = json!({
        "kind": "asset", "id": "asset:bun", "tool": "asset_install", "principal": "codemcp", "generation": 1,
        "state": "running", "startedAt": 1000, "updatedAt": 1000, "cancel": "none",
        "summary": "Installing bun", "owner": "mcp", "cancellable": true, "terminable": true
    });
    let (g, _dir, w, h) = rig("ops-asset", vec![download]).await;
    let list = w
        .request("operations.list", json!({"kind": "asset"}))
        .await
        .payload;
    let all = items(&list);
    assert_eq!(all.len(), 1, "{list}");
    assert_eq!(
        (
            all[0]["kind"].as_str(),
            all[0]["blocking"].clone(),
            all[0]["terminable"].clone()
        ),
        (Some("asset"), json!(false), json!(true)),
        "{list}"
    );
    let b = w.request("operations.blockers", json!({})).await.payload;
    assert!(b["blockers"].as_array().unwrap().is_empty(), "{b}");
    let stopped = w
        .request("operations.stop", json!({"id": "asset:bun"}))
        .await;
    assert!(stopped.error.is_none(), "{stopped:?}");
    assert_eq!(
        h.stops.lock().unwrap()[0],
        json!({"kind": "asset", "id": "asset:bun"})
    );
    g.shutdown().await;
}

fn deactivate_params(w: &Value) -> Value {
    json!({"generation": w["lease"]["generation"].as_i64().unwrap()})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_blocker_that_cannot_be_stopped_keeps_the_workspace_active_even_when_stopping_was_requested()
 {
    let mut stuck = process("proc-stuck", "alice", "op-x");
    stuck["cancellable"] = json!(false);
    stuck["terminable"] = json!(false);
    stuck["stopDisabledReason"] = json!("no way to stop it");
    let (g, _dir, w, _h) = rig("ops-stuck", vec![stuck]).await;
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    let mut p = deactivate_params(&lease);
    p["stopEligible"] = json!(true);
    let r = w.request("coordinator.deactivate", p).await;
    assert!(r.error.is_some(), "a surviving blocker must refuse: {r:?}");
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Active
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn slow_owners_are_stopped_side_by_side_so_their_times_do_not_add_up() {
    let work = (1..=3).map(|n| process(&format!("proc-{n}"), "alice", "op-x"));
    let (g, _dir, w, h) = rig("ops-slow-stops", work.collect()).await;
    *h.stop_delay_ms.lock().unwrap() = 500;
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    let mut p = deactivate_params(&lease);
    p["stopEligible"] = json!(true);
    let r = w.request("coordinator.deactivate", p).await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(h.stops.lock().unwrap().len(), 3);
    assert_eq!(h.stopping_most.load(SeqCst), 3);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_active_workspace_is_released_once_its_unknown_call_is_reconciled() {
    let (g, _dir, w, _h) = rig("ops-reconcile-active", vec![]).await;
    let lease = g.hub.lease().unwrap();
    let mut env = exec_env(
        "wa",
        lease.workspace_identity.as_deref().unwrap(),
        lease.generation as u64,
        "op-lost",
        codemcp_protocol::Category::Execute,
    );
    // The host never answers this one: its outcome is unknown while the window stays connected.
    env.tool = "run_command".into();
    env.args = json!({"command": "sleep-forever"});
    env.deadline_unix_ms -= 19_700;
    assert!(g.hub.execute(env).await.is_err());
    let release = json!({"generation": lease.generation});
    let busy = w.request("coordinator.deactivate", release.clone()).await;
    assert!(busy.error.is_some(), "{busy:?}");
    let done = w
        .request("coordinator.reconcile", json!({"acknowledged": true}))
        .await;
    assert_eq!(done.payload["reconciled"], true, "{done:?}");
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Active
    );
    let again = w
        .request("coordinator.reconcile", json!({"acknowledged": true}))
        .await;
    assert_eq!(again.payload["reconciled"], false, "{again:?}");
    let r = w.request("coordinator.deactivate", release).await;
    assert!(r.error.is_none(), "{r:?}");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unknown_resource_is_a_blocker_and_is_never_called_confirmed() {
    let mut lost = process("proc-lost", "alice", "op-x");
    lost["state"] = json!("unknown");
    lost["cancellable"] = json!(false);
    lost["terminable"] = json!(false);
    let (g, _dir, w, _h) = rig("ops-unknown", vec![lost]).await;
    let b = w.request("operations.blockers", json!({})).await.payload;
    assert_eq!(b["canDeactivate"], false, "{b}");
    assert_eq!(b["blockers"][0]["id"], "proc-lost");
    assert_ne!(b["blockers"][0]["confirmed"], true, "{b}");
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    let r = w
        .request("coordinator.deactivate", deactivate_params(&lease))
        .await;
    assert!(r.error.is_some(), "{r:?}");
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Active
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_that_does_not_answer_never_lets_the_workspace_be_released() {
    let (g, _dir, w, h) = rig("ops-hostgone", vec![]).await;
    h.snapshot_fails.store(true, SeqCst);
    let b = w.request("operations.blockers", json!({})).await.payload;
    assert_eq!(b["hostAnswered"], false);
    let lease = w.request("coordinator.getState", json!({})).await.payload;
    for stop in [false, true] {
        let mut p = deactivate_params(&lease);
        p["stopEligible"] = json!(stop);
        let r = w.request("coordinator.deactivate", p).await;
        assert!(r.error.is_some(), "stopEligible={stop}: {r:?}");
        assert_eq!(
            g.hub.lease().unwrap().state,
            codemcp_coordinator::State::Active,
            "stopEligible={stop}"
        );
    }
    // Once the host answers again, an empty workspace can be released.
    h.snapshot_fails.store(false, SeqCst);
    let done = w
        .request("coordinator.deactivate", deactivate_params(&lease))
        .await;
    assert!(done.error.is_none(), "{done:?}");
    g.shutdown().await;
}

fn ended(id: &str, state: &str, proof: &str) -> Value {
    let mut r = process(id, "alice", "op-x");
    r["state"] = json!(state);
    r["proof"] = json!(proof);
    r["cancellable"] = json!(false);
    r["terminable"] = json!(false);
    r
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_ended_resource_blocks_and_is_unconfirmed_unless_the_host_proved_it_gone() {
    let (g, _dir, w, _h) = rig(
        "ops-proof",
        vec![
            ended("proc-survivors", "cancelled", "survivors"),
            ended("proc-unproven", "cancelled", "unknown"),
            ended("proc-gone", "cancelled", "gone"),
        ],
    )
    .await;
    let b = w.request("operations.blockers", json!({})).await.payload;
    let mut ids: Vec<&str> = b["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect();
    ids.sort_unstable();
    assert_eq!(ids, vec!["proc-survivors", "proc-unproven"], "{b}");
    let list = w
        .request("operations.list", json!({"includeCalls": true}))
        .await
        .payload;
    let confirmed = |id: &str| {
        items(&list)
            .into_iter()
            .find(|v| v["id"] == id)
            .map(|v| v["confirmed"].clone())
    };
    assert_eq!(confirmed("proc-gone"), Some(json!(true)));
    assert_ne!(confirmed("proc-survivors"), Some(json!(true)));
    assert_ne!(confirmed("proc-unproven"), Some(json!(true)));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconciling_drops_unproven_host_resources_only_on_the_acknowledgement() {
    let (g, _dir, w, h) = rig(
        "ops-reconcile-host",
        vec![ended("proc-unproven", "cancelled", "unknown")],
    )
    .await;
    let refused = w.request("coordinator.reconcile", json!({})).await;
    assert!(refused.error.is_some());
    assert!(h.stops.lock().unwrap().is_empty());
    let done = w
        .request("coordinator.reconcile", json!({"acknowledged": true}))
        .await;
    assert!(done.error.is_none(), "{done:?}");
    assert_eq!(done.payload["hostReconciled"], 1);
    assert_eq!(h.stops.lock().unwrap()[0]["acknowledged"], true);
    let b = w.request("operations.blockers", json!({})).await.payload;
    assert_eq!(b["canDeactivate"], true, "{b}");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_subagent_run_is_a_row_that_is_stopped_on_request_and_never_blocks() {
    use crate::support::{
        Double, KEY_A, Reply, enable_subagents, harness, is_error, start_run, text,
    };
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let h = harness("ops-subagent").await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    h.ipc("subagent.configure", json!({"patch": {"maxRunning": 1}}))
        .await;
    let m = h.local_mcp().init().await;
    let mut ids = Vec::new();
    for title in ["First", "Second"] {
        let extra = json!({"title": title, "scopes": ["read", "write"]});
        let (r, id) = start_run(&m, "The secret task text", extra).await;
        assert!(!is_error(&r), "{}", text(&r));
        ids.push(id);
    }
    let rows = async || {
        let l = h.ipc("operations.list", json!({"kind": "subagent"})).await;
        assert!(!l.to_string().contains("secret task text"), "{l}");
        items(&l)
    };
    let listed = rows().await;
    assert_eq!(listed.len(), 2, "{listed:?}");
    for (id, title, state) in [
        (&ids[0], "First", "running"),
        (&ids[1], "Second", "pending"),
    ] {
        let v = listed.iter().find(|v| v["id"] == id.as_str()).unwrap();
        assert_eq!((&v["summary"], &v["state"]), (&json!(title), &json!(state)));
        assert_eq!(
            (&v["tool"], &v["principal"]),
            (&json!("subagent_start"), &json!("local-token"))
        );
        assert_eq!(
            (&v["blocking"], &v["cancellable"]),
            (&json!(false), &json!(true))
        );
    }
    let b = h.ipc("operations.blockers", json!({})).await;
    assert_eq!(b["canDeactivate"], true, "{b}");

    // Only the window that holds the workspace stops one.
    let other = Client::connect(&h.dir, "wb", ok_responder()).await;
    let denied = other
        .request("operations.stop", json!({"id": ids[1]}))
        .await;
    assert!(denied.error.is_some());
    h.ipc("operations.stop", json!({"id": ids[1]})).await;
    assert_eq!(h.wait_end(&ids[1]).await["state"], "cancelled");
    let listed = rows().await;
    assert_eq!(listed.len(), 1, "a run that ended is no operation");
    assert_eq!(listed[0]["id"], ids[0].as_str());

    // A call the run dispatched is a row of its own, and blocks like any other call.
    h.log.silent.lock().unwrap().push("write_file".to_owned());
    let call = tokio::spawn({
        let (service, id) = (h.running.hub.subagents.clone(), ids[0].clone());
        async move {
            service
                .call_as(&id, "write_file", json!({"path": "a", "content": "x"}))
                .await
        }
    });
    eventually(|| h.log.count("write_file") == 1, "the write to be sent").await;
    let b = h.ipc("operations.blockers", json!({})).await;
    let blockers = b["blockers"].as_array().unwrap();
    assert_eq!(blockers.len(), 1, "{b}");
    assert_eq!(
        (&blockers[0]["kind"], &blockers[0]["tool"]),
        (&json!("call"), &json!("write_file"))
    );
    call.abort();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deactivation_goes_through_with_a_run_going_and_interrupts_it() {
    use crate::support::{Double, KEY_A, Reply, enable_subagents, harness, start_run};
    let api = Double::start(vec![Reply::Hang]).await;
    let h = harness("ops-subagent-off").await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read"]).await;
    let m = h.local_mcp().init().await;
    let (_, id) = start_run(&m, "Read", json!({})).await;
    assert_eq!(h.run(&id).await["state"], "running");
    let generation = h.running.hub.lease().unwrap().generation;
    h.ipc("coordinator.deactivate", json!({"generation": generation}))
        .await;
    let v = h.wait_end(&id).await;
    assert_eq!(
        (v["state"].as_str(), v["reason"].as_str()),
        (Some("interrupted"), Some("workspace_changed")),
        "{v}"
    );
    h.shutdown().await;
}
