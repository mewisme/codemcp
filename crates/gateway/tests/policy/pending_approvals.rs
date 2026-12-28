//! Calls that wait for a person through the real gateway: the ticket a slow approval turns into, `wait`, and
//! that an approved action runs exactly once whatever the client does meanwhile.
#![allow(missing_docs)]

use crate::common::{Client, Responder, cfg, eventually, start_with, temp_state_dir};
use crate::support::{
    Double, KEY_A, Mcp, enable_subagents_from, is_error, result_turn, start_run, structured, text,
    tool_turn,
};
use codemcp_gateway::run::{Running, StartOptions};
use codemcp_protocol::Envelope;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// A window whose person answers when told to.
#[derive(Default)]
struct Person {
    answer: Mutex<Option<&'static str>>,
    /// The tool this person allows without being told to.
    at_once: Mutex<Option<&'static str>>,
    decided: Condvar,
    prompts: Mutex<Vec<Value>>,
    ran: Mutex<Vec<String>>,
    withdrawn: Mutex<usize>,
    /// Commands starting with `slow` run until this is set, or until they are cancelled.
    released: AtomicBool,
    /// The same for commands starting with `inner`.
    inner_released: AtomicBool,
    cancelled: Mutex<Vec<String>>,
    /// The arguments and operation id of each command.
    commands: Mutex<Vec<(Value, String)>>,
}

impl Person {
    fn decide(&self, d: &'static str) {
        *self.answer.lock().unwrap() = Some(d);
        self.decided.notify_all();
    }
    fn prompts(&self) -> usize {
        self.prompts.lock().unwrap().len()
    }
    fn runs(&self, tool: &str) -> usize {
        self.ran
            .lock()
            .unwrap()
            .iter()
            .filter(|t| *t == tool)
            .count()
    }
    fn responder(self: &Arc<Self>) -> Responder {
        let me = Arc::clone(self);
        Arc::new(move |e| match e.method.as_deref() {
            Some("ui.approve") => {
                me.prompts.lock().unwrap().push(e.payload.clone());
                let at_once = me
                    .at_once
                    .lock()
                    .unwrap()
                    .is_some_and(|t| e.payload["tool"] == t);
                let d = if at_once {
                    "allowOnce"
                } else {
                    let g = me.answer.lock().unwrap();
                    let (g, _) = me
                        .decided
                        .wait_timeout_while(g, Duration::from_secs(8), |a| a.is_none())
                        .unwrap();
                    (*g)?
                };
                // The window took the prompt down by itself: when time ran out, or for a reason it gives.
                if d == "lapses" {
                    let ends = e.payload["expiresAtUnixMs"].as_u64().unwrap();
                    while now_ms() < ends {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
                if let Some(why) = (d == "lapses")
                    .then_some("the approval request expired")
                    .or_else(|| d.strip_prefix("error: "))
                {
                    return Some(Err((
                        codemcp_protocol::ErrorCode::ApprovalDenied,
                        why.to_owned(),
                    )));
                }
                Some(Ok(
                    json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": d}),
                ))
            }
            Some("ui.approve.withdraw") => {
                *me.withdrawn.lock().unwrap() += 1;
                Some(Ok(json!({})))
            }
            Some("host.exec") => {
                let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
                me.ran.lock().unwrap().push(tool.clone());
                let op = e.payload["operationId"].as_str().unwrap_or("").to_owned();
                if tool == "run_command" || tool == "execute" {
                    me.commands
                        .lock()
                        .unwrap()
                        .push((e.payload["args"].clone(), op.clone()));
                }
                let args = &e.payload["args"];
                if args["command"]
                    .as_str()
                    .or(args["code"].as_str())
                    .is_some_and(|c| c.starts_with("slow") || c.starts_with("inner"))
                {
                    let inner = args["command"]
                        .as_str()
                        .is_some_and(|c| c.starts_with("inner"));
                    let released = if inner {
                        &me.inner_released
                    } else {
                        &me.released
                    };
                    let until = Instant::now() + Duration::from_secs(20);
                    while !released.load(SeqCst) && Instant::now() < until {
                        if me.cancelled.lock().unwrap().contains(&op) {
                            return Some(Err((
                                codemcp_protocol::ErrorCode::Cancelled,
                                "the command was cancelled".into(),
                            )));
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
                Some(Ok(
                    json!({"content": [{"type": "text", "text": format!("ran {tool}")}], "structuredContent": {"path": e.payload["args"]["path"]}}),
                ))
            }
            Some("host.cancel") => {
                me.cancelled
                    .lock()
                    .unwrap()
                    .push(e.payload["operationId"].as_str().unwrap_or("").to_owned());
                Some(Ok(json!({"cancelRequested": true})))
            }
            Some("host.tail") => Some(Ok(json!({"tail": "half way"}))),
            _ => Some(Ok(json!({}))),
        })
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

struct Rig {
    running: Running,
    dir: std::path::PathBuf,
    win: Client,
    person: Arc<Person>,
}

async fn rig(name: &str, ticket_ttl: Duration) -> Rig {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    c.approval_inline = Duration::from_millis(400);
    c.run_inline = Duration::from_millis(900);
    c.approval_ticket_ttl = ticket_ttl;
    c.approval_timeout = Duration::from_secs(2);
    let running = start_with(c, StartOptions::default()).await.unwrap();
    let person = Arc::new(Person::default());
    let win = Client::connect(&dir, "wa", person.responder()).await;
    win.register("/proj/a").await;
    win.activate().await;
    Rig {
        running,
        dir,
        win,
        person,
    }
}

impl Rig {
    async fn new(name: &str) -> Self {
        rig(name, Duration::from_secs(20)).await
    }
    fn mcp(&self) -> Mcp {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        Mcp::new(
            v["url"].as_str().unwrap(),
            Some(v["token"].as_str().unwrap().to_owned()),
        )
    }
    /// A client that fetched the current tool list, so it knows `wait`.
    async fn listed(&self) -> Mcp {
        let m = self.mcp();
        m.request("tools/list", json!({})).await;
        m
    }
    async fn end(self) {
        self.win.close();
        self.running.shutdown().await;
    }
}

fn write(path: &str) -> Value {
    json!({"path": path, "content": "x"})
}

async fn wait(m: &Mcp, id: &Value, ms: u64) -> Value {
    m.call(
        "wait",
        json!({"action": "approval", "approvalId": id, "timeoutMs": ms}),
    )
    .await
}

/// Makes a call nobody answers yet and returns its ticket id.
async fn ticket(m: &Mcp, path: &str) -> Value {
    let r = m.call("write_file", write(path)).await;
    assert!(!is_error(&r), "{}", text(&r));
    let s = structured(&r);
    assert_eq!(s["status"], "pending_approval", "{r}");
    assert_eq!(s["next"]["tool"], "wait");
    assert!(text(&r).contains(s["approvalId"].as_str().unwrap()));
    s["approvalId"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_quick_answer_is_the_ordinary_result() {
    let h = Rig::new("pend-quick").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let r = m.call("write_file", write("a.txt")).await;
    assert_eq!(text(&r), "ran write_file");
    assert_eq!(structured(&r), &json!({"path": "a.txt"}));
    let list = m.call("wait", json!({"action": "approval"})).await;
    assert_eq!(structured(&list)["approvals"], json!([]));
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_answer_becomes_a_ticket_that_runs_once() {
    let h = Rig::new("pend-slow").await;
    let m = h.listed().await;
    let id = ticket(&m, "a.txt").await;
    let r = wait(&m, &id, 50).await;
    assert_eq!(structured(&r)["status"], "pending");
    // A client that retries instead of polling gets the same ticket and no second prompt.
    assert_eq!(ticket(&m, "a.txt").await, id);
    assert_eq!(h.person.prompts(), 1);
    // Another call is another ticket; both are listed.
    let other = ticket(&m, "b.txt").await;
    assert_ne!(other, id);
    let list = m.call("wait", json!({"action": "approval"})).await;
    assert_eq!(structured(&list)["approvals"].as_array().unwrap().len(), 2);

    h.person.decide("allowOnce");
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    assert_eq!(structured(&r)["result"], json!({"path": "a.txt"}));
    wait(&m, &other, 5_000).await;
    assert_eq!(h.person.runs("write_file"), 2);
    // The same call after its result was collected is a new call.
    let r = m.call("write_file", write("a.txt")).await;
    assert_eq!(text(&r), "ran write_file");
    assert_eq!(h.person.runs("write_file"), 3);
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_denial_and_an_expiry_are_told_apart_and_run_nothing() {
    let h = Rig::new("pend-deny").await;
    let m = h.listed().await;
    let id = ticket(&m, "a.txt").await;
    h.person.decide("deny");
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "denied", "{r}");
    assert_eq!(structured(&r)["error"]["code"], "ApprovalDenied");
    assert_eq!(h.person.runs("write_file"), 0);
    h.end().await;

    let h = rig("pend-expire", Duration::from_millis(1_200)).await;
    let m = h.listed().await;
    let id = ticket(&m, "a.txt").await;
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "expired", "{r}");
    assert_eq!(h.person.runs("write_file"), 0);
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_the_local_endpoint_off_ends_what_its_client_was_allowed_and_waits_for() {
    let h = Rig::new("pend-off").await;
    let m = h.listed().await;
    h.person.decide("allowSession");
    m.call("write_file", write("a.txt")).await;
    m.call("write_file", write("a.txt")).await;
    assert_eq!(h.person.prompts(), 1, "allowed for the session");
    // One call waits as a ticket, one inside the request of a client that does not know `wait`.
    *h.person.answer.lock().unwrap() = None;
    let command = json!({"command": "echo hi"});
    let r = m.call("run_command", command).await;
    let id = structured(&r)["approvalId"].clone();
    assert!(id.is_string(), "{r}");
    let old = axum_ingress(&h, "without-wait").await;
    let inline =
        tokio::spawn(async move { old.call("delete_path", json!({"path": "c.txt"})).await });
    eventually(|| h.person.prompts() == 3, "both prompts").await;

    for enabled in [false, true] {
        let r = h
            .win
            .request("localhttp.configure", json!({"enabled": enabled}))
            .await;
        assert!(r.error.is_none(), "{r:?}");
    }
    assert!(h.running.hub.grants.is_empty());
    h.person.decide("allowOnce");
    let r = inline.await.unwrap();
    assert!(is_error(&r), "{r}");

    // The next client has the same principal and none of it.
    let next = h.listed().await;
    let list = next.call("wait", json!({"action": "approval"})).await;
    assert_eq!(structured(&list)["approvals"], json!([]));
    assert!(is_error(&wait(&next, &id, 10).await));
    let asked = h.person.prompts();
    next.call("write_file", write("a.txt")).await;
    assert_eq!(h.person.prompts(), asked + 1, "the owner is asked again");
    assert_eq!(h.person.runs("run_command"), 0);
    assert_eq!(h.person.runs("delete_path"), 0);
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn another_principal_cannot_see_a_ticket() {
    let h = Rig::new("pend-owner").await;
    let m = h.listed().await;
    let id = ticket(&m, "a.txt").await;
    let app = axum_ingress(&h, "someone-else").await;
    let r = wait(&app, &id, 10).await;
    let unknown = wait(&app, &json!("ask-0-0"), 10).await;
    assert!(is_error(&r));
    assert_eq!(text(&r), text(&unknown));
    let list = app.call("wait", json!({"action": "approval"})).await;
    assert_eq!(structured(&list)["approvals"], json!([]));
    h.end().await;
}

async fn axum_ingress(h: &Rig, principal: &'static str) -> Mcp {
    use axum::{Router, body::Bytes, extract::State, http::HeaderMap, routing::post};
    let app = Router::new()
        .route(
            "/mcp",
            post(
                move |State(mcp): State<Arc<codemcp_mcp::McpServer>>,
                      headers: HeaderMap,
                      body: Bytes| async move {
                    let p = codemcp_gateway::http::Principal {
                        id: principal,
                        transport: "local-http",
                        scopes: None,
                    };
                    codemcp_gateway::http::dispatch(&mcp, &p, &headers, &body).await
                },
            ),
        )
        .with_state(h.running.mcp.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", l.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(l, app).await;
    });
    Mcp::new(&url, None)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_with_an_older_tool_list_waits_inside_its_request() {
    let h = Rig::new("pend-old").await;
    let m = h.mcp();
    let started = Instant::now();
    let r = m.call("write_file", write("a.txt")).await;
    assert!(is_error(&r));
    assert!(text(&r).contains("timed out"), "{}", text(&r));
    assert!(started.elapsed() >= Duration::from_secs(2));
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_keeps_the_prompt_and_a_retry_finds_it() {
    let h = Rig::new("pend-drop").await;
    let m = h.listed().await;
    let cut = tokio::time::timeout(
        Duration::from_millis(250),
        m.call("write_file", write("a.txt")),
    )
    .await;
    assert!(cut.is_err(), "the client gave up first");
    eventually(|| h.person.prompts() == 1, "the prompt").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(*h.person.withdrawn.lock().unwrap(), 0);
    let id = ticket(&m, "a.txt").await;
    h.person.decide("allowOnce");
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    assert_eq!((h.person.prompts(), h.person.runs("write_file")), (1, 1));
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_request_withdraws_the_prompt() {
    let h = Rig::new("pend-cancel").await;
    h.mcp().request("tools/list", json!({})).await;
    let m = h.mcp().init().await;
    let id = ticket(&m, "a.txt").await;
    // The first call of a client has request id 2.
    let r = m
        .notify("notifications/cancelled", json!({"requestId": 2}))
        .await;
    assert!(r);
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "cancelled", "{r}");
    eventually(
        || *h.person.withdrawn.lock().unwrap() == 1,
        "the withdrawal",
    )
    .await;
    h.person.decide("allowOnce");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.person.runs("write_file"), 0);
    h.end().await;
}

fn command(c: &str) -> Value {
    json!({"command": c})
}

async fn follow(m: &Mcp, id: &Value, ms: u64) -> Value {
    m.call(
        "wait",
        json!({"action": "call", "callId": id, "timeoutMs": ms}),
    )
    .await
}

/// Starts a command that runs longer than a request is held and returns its call id.
async fn long_call(m: &Mcp, line: &str) -> Value {
    long_call_of(m, "run_command", command(line)).await
}

/// [`long_call`] of any tool that is answered early.
async fn long_call_of(m: &Mcp, tool: &str, args: Value) -> Value {
    let r = m.call(tool, args).await;
    assert!(!is_error(&r), "{}", text(&r));
    let s = structured(&r);
    assert_eq!(s["status"], "running", "{r}");
    assert_eq!(s["next"]["arguments"]["action"], "call", "{r}");
    assert_eq!(s["outputTail"], "half way", "{r}");
    assert!(s["endsBy"].is_u64() && s["elapsedMs"].is_u64(), "{r}");
    s["callId"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_runs_long_goes_on_and_runs_once() {
    let h = Rig::new("long-run").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    // A short command is answered as before, and may live longer than the request is held.
    let r = m.call("run_command", command("echo hi")).await;
    assert_eq!(text(&r), "ran run_command");
    assert_eq!(h.person.commands.lock().unwrap()[0].0["timeoutMs"], 600_000);

    let id = long_call(&m, "slow build").await;
    let r = follow(&m, &id, 50).await;
    assert_eq!(structured(&r)["status"], "running", "{r}");
    assert_eq!(structured(&r)["outputTail"], "half way", "{r}");
    // A client that repeats the call finds the one that runs.
    let again = m.call("run_command", command("slow build")).await;
    assert_eq!(structured(&again)["callId"], id, "{again}");

    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    assert_eq!(structured(&r)["callId"], id);
    assert_eq!(r["result"]["content"][1]["text"], "ran run_command", "{r}");
    assert_eq!(h.person.runs("run_command"), 2);
    // A named time limit is kept.
    m.call(
        "run_command",
        json!({"command": "echo two", "timeoutMs": 5_000}),
    )
    .await;
    assert_eq!(
        h.person.commands.lock().unwrap().last().unwrap().0["timeoutMs"],
        5_000
    );
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_call_is_stopped_by_its_owner_only() {
    let h = Rig::new("long-stop").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let id = long_call(&m, "slow one").await;
    let app = axum_ingress(&h, "someone-else").await;
    for r in [
        follow(&app, &id, 10).await,
        app.call("process_cancel", json!({"callId": id})).await,
    ] {
        assert!(
            is_error(&r) && text(&r).contains("unknown approval or call"),
            "{r}"
        );
    }
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    let r = m.call("process_cancel", json!({"callId": id})).await;
    assert_eq!(structured(&r)["status"], "cancelled", "{r}");

    // The owner's Stop button stops it too.
    let id = long_call(&m, "slow two").await;
    let op = h.person.commands.lock().unwrap().last().unwrap().1.clone();
    let stopped = h.win.request("operations.stop", json!({"id": op})).await;
    assert!(stopped.error.is_none(), "{stopped:?}");
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "cancelled", "{r}");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_answer_and_a_dropped_connection_do_not_lose_a_long_command() {
    let h = Rig::new("long-drop").await;
    let m = h.listed().await;
    // Approved just before the request would be handed over for waiting on a person: still answered in time.
    let person = Arc::clone(&h.person);
    let approve = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        person.decide("allowOnce");
    });
    let started = Instant::now();
    let id = long_call(&m, "slow approved").await;
    assert!(started.elapsed() < Duration::from_secs(5));
    approve.await.unwrap();
    // A client that gives up before the answer finds the call again.
    let cut = tokio::time::timeout(
        Duration::from_millis(300),
        m.call("run_command", command("slow cut")),
    )
    .await;
    assert!(cut.is_err(), "the client gave up first");
    let r = m.call("run_command", command("slow cut")).await;
    let second = structured(&r)["approvalId"]
        .as_str()
        .or(structured(&r)["callId"].as_str())
        .map(str::to_owned);
    assert!(second.is_some(), "{r}");
    assert_eq!(h.person.runs("run_command"), 2);
    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    let r = follow(&m, &json!(second.unwrap()), 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_request_stops_a_long_command() {
    let h = Rig::new("long-cancel").await;
    h.mcp().request("tools/list", json!({})).await;
    let m = Arc::new(h.mcp().init().await);
    h.person.decide("allowOnce");
    let caller = Arc::clone(&m);
    let call = tokio::spawn(async move { caller.call("run_command", command("slow")).await });
    eventually(|| h.person.runs("run_command") == 1, "the command").await;
    // The first call of a client has request id 2.
    assert!(
        m.notify("notifications/cancelled", json!({"requestId": 2}))
            .await
    );
    let r = call.await.unwrap();
    assert!(is_error(&r) && text(&r).contains("Cancelled"), "{r}");
    assert!(!h.person.cancelled.lock().unwrap().is_empty());
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn commands_beyond_the_open_limit_or_without_wait_stay_in_their_request() {
    let h = Rig::new("long-limit").await;
    h.person.decide("allowOnce");
    // A client that does not know `wait` keeps its call, with the time limit it always had.
    let old = axum_ingress(&h, "without-wait").await;
    let inline = tokio::spawn(async move { old.call("run_command", command("slow old")).await });
    let m = Arc::new(h.listed().await);
    for i in 0..8 {
        long_call(&m, &format!("slow {i}")).await;
    }
    let ninth = {
        let m = Arc::clone(&m);
        tokio::spawn(async move { m.call("run_command", command("slow 9")).await })
    };
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(!ninth.is_finished() && !inline.is_finished());
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    assert!(
        h.person
            .commands
            .lock()
            .unwrap()
            .iter()
            .any(|(a, _)| a["command"] == "slow old" && a.get("timeoutMs").is_none())
    );
    h.person.released.store(true, SeqCst);
    assert_eq!(text(&ninth.await.unwrap()), "ran run_command");
    assert_eq!(text(&inline.await.unwrap()), "ran run_command");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_waits_for_a_long_command_and_then_blocks_without_stopping_it() {
    let h = Rig::new("long-handoff").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let id = long_call(&m, "slow handoff").await;
    let other = Client::connect(&h.dir, "wb", Arc::new(Person::default()).responder()).await;
    other.register("/proj/b").await;
    assert_eq!(other.activate().await.payload["result"], "waiting");
    // The handoff deadline of the fixture passes: the lease is blocked, the command goes on.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let state = h.win.request("coordinator.getState", json!({})).await;
    assert_eq!(state.payload["lease"]["state"], "blocked", "{state:?}");
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    let r = follow(&m, &id, 10).await;
    assert_eq!(structured(&r)["status"], "running", "{r}");
    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    other.close();
    h.end().await;
}

fn cell(code: &str) -> Value {
    json!({"language": "py", "code": code})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cell_answered_because_it_runs_long_keeps_its_tools() {
    let h = Rig::new("long-cell").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let r = m.call("execute", cell("slow cell")).await;
    assert_eq!(structured(&r)["status"], "running", "{r}");
    let id = structured(&r)["callId"].clone();
    let (args, op) = h.person.commands.lock().unwrap()[0].clone();
    assert_eq!(args["timeoutMs"], 600_000);

    let nested = |request: &str, tool: &str, args: Value| {
        h.win.request(
            "eval.toolCall",
            json!({"parentOperationId": op, "requestId": request, "tool": tool, "args": args}),
        )
    };
    let read = nested("n1", "read_file", json!({"path": "a.txt"})).await;
    assert!(read.error.is_none(), "{read:?}");
    assert_eq!(h.person.runs("read_file"), 1);

    // A call of the cell that needs the owner shows on the ticket of the cell.
    *h.person.answer.lock().unwrap() = None;
    let (written, ()) = tokio::join!(
        nested("n2", "write_file", json!({"path": "b", "content": "x"})),
        async {
            eventually(|| h.person.prompts() == 2, "the prompt of the nested call").await;
            let r = follow(&m, &id, 10).await;
            assert_eq!(structured(&r)["status"], "pending_approval", "{r}");
            h.person.decide("allowOnce");
        }
    );
    assert!(written.error.is_none(), "{written:?}");
    assert_eq!(h.person.runs("write_file"), 1);

    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    // The cell is over, and so is its right to call tools.
    let late = nested("n3", "read_file", json!({"path": "a.txt"})).await;
    assert!(late.error.is_some(), "{late:?}");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_long_cell_ends_it_and_its_tools_and_background_stays_as_it_was() {
    let h = Rig::new("long-cell-stop").await;
    let m = Arc::new(h.listed().await);
    h.person.decide("allowOnce");
    let r = m.call("execute", cell("slow one")).await;
    let id = structured(&r)["callId"].clone();
    let op = h.person.commands.lock().unwrap()[0].1.clone();
    let r = m.call("process_cancel", json!({"callId": id})).await;
    assert_eq!(structured(&r)["status"], "cancelled", "{r}");
    assert!(h.person.cancelled.lock().unwrap().contains(&op));
    let late = h
        .win
        .request(
            "eval.toolCall",
            json!({"parentOperationId": op, "requestId": "n1", "tool": "read_file", "args": {"path": "a"}}),
        )
        .await;
    assert!(late.error.is_some(), "{late:?}");

    // `background: true` is left to the host: no early answer of the gateway and no longer time limit.
    let caller = Arc::clone(&m);
    let background = tokio::spawn(async move {
        caller
            .call(
                "execute",
                json!({"language": "py", "code": "slow two", "background": true}),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(!background.is_finished());
    assert!(h.person.commands.lock().unwrap().last().unwrap().0["timeoutMs"].is_null());
    h.person.released.store(true, SeqCst);
    assert_eq!(text(&background.await.unwrap()), "ran execute");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_of_workspace_ends_the_ticket() {
    let h = Rig::new("pend-lease").await;
    let m = h.listed().await;
    let id = ticket(&m, "a.txt").await;
    let other = Client::connect(&h.dir, "wb", Arc::new(Person::default()).responder()).await;
    other.register("/proj/b").await;
    other.activate().await;
    let r = wait(&m, &id, 8_000).await;
    assert_eq!(structured(&r)["status"], "failed", "{r}");
    assert_eq!(structured(&r)["error"]["code"], "WorkspaceChanged");
    h.person.decide("allowOnce");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.person.runs("write_file"), 0);
    other.close();
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prompt_the_window_took_down_is_not_a_denial_by_the_owner() {
    let h = Rig::new("pend-taken").await;
    let m = h.listed().await;
    // What the editor does as soon as another window is activated.
    let id = ticket(&m, "a.txt").await;
    let other = Client::connect(&h.dir, "wb", Arc::new(Person::default()).responder()).await;
    other.register("/proj/b").await;
    other.activate().await;
    h.person.decide("error: the approval request was cancelled");
    let r = wait(&m, &id, 8_000).await;
    assert_eq!(structured(&r)["status"], "failed", "{r}");
    assert_eq!(structured(&r)["error"]["code"], "WorkspaceChanged");
    other.close();
    h.end().await;

    let h = rig("pend-lapse", Duration::from_millis(1_500)).await;
    let m = h.listed().await;
    h.person.decide("lapses");
    let id = ticket(&m, "a.txt").await;
    let r = wait(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "expired", "{r}");
    h.end().await;

    // Anything else stays a refusal, with the reason instead of a guess.
    let h = Rig::new("pend-auto").await;
    let m = h.listed().await;
    h.person
        .decide("error: refused automatically: the details\ncould not be read");
    let r = m.call("write_file", write("a.txt")).await;
    assert!(is_error(&r) && text(&r).contains("ApprovalDenied"), "{r}");
    assert!(
        text(&r).contains("nobody was able to decide")
            && text(&r).contains("the detailscould not be read"),
        "{r}"
    );
    assert_eq!(h.person.runs("write_file"), 0);
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_ninth_open_call_waits_inside_its_request() {
    let h = Rig::new("pend-cap").await;
    let m = Arc::new(h.listed().await);
    for i in 0..8 {
        ticket(&m, &format!("{i}.txt")).await;
    }
    let ninth = {
        let m = Arc::clone(&m);
        tokio::spawn(async move { m.call("write_file", write("9.txt")).await })
    };
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(!ninth.is_finished());
    h.person.decide("allowOnce");
    assert_eq!(text(&ninth.await.unwrap()), "ran write_file");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn in_code_mode_the_ticket_is_made_and_collected_through_execute() {
    let h = Rig::new("pend-code").await;
    let r = h
        .win
        .request("mcp.configure", json!({"mode": "code"}))
        .await;
    assert!(r.error.is_none());
    assert_eq!(r.payload["publicToolCount"], 2);
    let m = h.listed().await;
    let args = json!({"action": "call", "tool": "write_file", "args": write("a.txt")});
    let r = m.call("execute", args).await;
    assert_eq!(structured(&r)["status"], "pending_approval", "{r}");
    let id = structured(&r)["approvalId"].clone();
    let next = structured(&r)["next"].clone();
    assert_eq!(
        next,
        json!({"tool": "execute", "arguments": {"action": "call", "tool": "wait", "args": {"action": "approval", "approvalId": id}}})
    );
    assert!(text(&r).contains(&format!("call execute with {}", next["arguments"])));

    // The tool itself is not public, like every other native tool.
    let direct = wait(&m, &id, 10).await;
    assert_eq!(direct["error"]["code"], -32602, "{direct}");

    let poll = |ms: u64| {
        let mut args = next["arguments"].clone();
        args["args"]["timeoutMs"] = json!(ms);
        m.call("execute", args)
    };
    let r = poll(10).await;
    assert_eq!(structured(&r)["status"], "pending", "{r}");
    assert_eq!(structured(&r)["next"], next);
    h.person.decide("allowOnce");
    let r = poll(5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    assert_eq!(h.person.runs("write_file"), 1);
    h.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_waits_inside_its_call_and_never_gets_or_sees_a_ticket() {
    let h = Rig::new("pend-run").await;
    let api = Double::start(vec![
        tool_turn("c1", "write_file", &write("a.txt"), None),
        result_turn("written"),
    ])
    .await;
    enable_subagents_from(&h.win, &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    *h.person.at_once.lock().unwrap() = Some("subagent_start");
    let m = h.listed().await;
    // The caller itself does get tickets.
    let own = ticket(&m, "own.txt").await;
    let (r, id) = start_run(&m, "Write a.txt", json!({"scopes": ["read", "write"]})).await;
    assert!(!is_error(&r), "{}", text(&r));
    eventually(|| h.person.prompts() == 3, "the write of the run").await;
    // Longer than a call waits before it turns into a ticket.
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(api.chats().len(), 1, "the model still waits for its call");
    let list = m.call("wait", json!({"action": "approval"})).await;
    let open = structured(&list)["approvals"].as_array().unwrap().clone();
    assert_eq!(open.len(), 1, "{list}");
    assert_eq!(open[0]["approvalId"], own);
    // The owner sees which of the open questions is the run's.
    let pending = h
        .win
        .request("approvals.pending", json!({}))
        .await
        .payload
        .to_string();
    assert_eq!(pending.matches("\"agentId\":\"").count(), 1, "{pending}");
    assert!(
        pending.contains(&format!("\"agentId\":\"{id}\"")),
        "{pending}"
    );
    // Nor can the run look at the tickets of its caller.
    let e = h
        .running
        .hub
        .subagents
        .call_as(
            &id,
            "wait",
            json!({"action": "approval", "approvalId": own}),
        )
        .await;
    assert!(e.unwrap_err().contains("not available to a subagent"));

    h.person.decide("allowOnce");
    eventually(|| api.chats().len() == 2, "the model to go on").await;
    let sent = api.chats()[1].body["messages"].to_string();
    assert!(
        sent.contains("ran write_file") && !sent.contains("pending_approval"),
        "{sent}"
    );
    wait(&m, &own, 5_000).await;
    assert_eq!(h.person.runs("write_file"), 2);
    h.end().await;
}

/// A client with a managed token of its own, and the id of the token.
async fn with_token(h: &Rig) -> (Mcp, Value) {
    let made = h
        .win
        .request(
            "tokens.create",
            json!({"name": "ci", "scopes": ["read", "execute"], "connections": ["local"]}),
        )
        .await;
    assert!(made.error.is_none(), "{made:?}");
    let v: Value =
        serde_json::from_slice(&std::fs::read(h.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let secret = made.payload["secret"].as_str().unwrap().to_owned();
    let m = Mcp::new(v["url"].as_str().unwrap(), Some(secret));
    m.request("tools/list", json!({})).await;
    (m, made.payload["token"]["id"].clone())
}

/// A call of the cell that runs as `parent`.
async fn from_cell(h: &Rig, parent: &str, request: &str, tool: &str, args: Value) -> Envelope {
    h.win
        .request(
            "eval.toolCall",
            json!({"parentOperationId": parent, "requestId": request, "tool": tool, "args": args}),
        )
        .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_the_token_stops_a_call_that_runs_on_and_its_tools() {
    let h = Rig::new("long-revoke").await;
    let (m, token) = with_token(&h).await;
    h.person.decide("allowOnce");
    let id = long_call_of(&m, "execute", cell("slow cell")).await;
    let op = h.person.commands.lock().unwrap()[0].1.clone();
    let before = from_cell(&h, &op, "n1", "read_file", json!({"path": "a"})).await;
    assert!(before.error.is_none(), "{before:?}");

    let revoked = h.win.request("tokens.revoke", json!({"id": token})).await;
    assert!(revoked.error.is_none(), "{revoked:?}");
    eventually(
        || h.person.cancelled.lock().unwrap().contains(&op),
        "the cell is told to stop",
    )
    .await;
    let after = from_cell(&h, &op, "n2", "read_file", json!({"path": "a"})).await;
    assert!(after.error.is_some(), "{after:?}");
    assert_eq!(h.person.runs("read_file"), 1);
    // Whoever connects next finds nothing of it.
    let other = h.listed().await;
    let r = follow(&other, &id, 10).await;
    assert!(
        is_error(&r) && text(&r).contains("unknown approval or call"),
        "{r}"
    );
    h.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cell_that_runs_on_cannot_call_tools_once_another_window_wants_the_workspace() {
    let h = Rig::new("long-changed").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let id = long_call_of(&m, "execute", cell("slow cell")).await;
    let op = h.person.commands.lock().unwrap()[0].1.clone();
    let other = Client::connect(&h.dir, "wb", Arc::new(Person::default()).responder()).await;
    other.register("/proj/b").await;
    assert_eq!(other.activate().await.payload["result"], "waiting");

    // The handoff refuses while it waits for the cell; once it gave up and blocked, the cell's workspace counts as gone.
    for (request, pause, code) in [
        ("n1", 0, codemcp_protocol::ErrorCode::NotActive),
        ("n2", 1_500, codemcp_protocol::ErrorCode::WorkspaceChanged),
    ] {
        tokio::time::sleep(Duration::from_millis(pause)).await;
        let r = from_cell(&h, &op, request, "read_file", json!({"path": "a"})).await;
        let e = r.error.unwrap_or_else(|| panic!("{request} ran"));
        assert_eq!(e.code, code, "{e:?}");
    }
    assert_eq!(h.person.runs("read_file"), 0);
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    other.close();
    h.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_of_a_cell_is_never_answered_before_it_ends() {
    let h = Rig::new("long-nested").await;
    let m = h.listed().await;
    h.person.decide("allowOnce");
    let id = long_call_of(&m, "execute", cell("slow cell")).await;
    let op = h.person.commands.lock().unwrap()[0].1.clone();
    let release = async {
        tokio::time::sleep(Duration::from_millis(1_800)).await;
        let held = Instant::now();
        h.person.inner_released.store(true, SeqCst);
        held
    };
    let nested = async {
        let r = from_cell(&h, &op, "n1", "run_command", command("inner build")).await;
        (r, Instant::now())
    };
    let ((r, answered), released) = tokio::join!(nested, release);
    assert!(answered >= released, "answered while the command still ran");
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(r.payload["content"][0]["text"], "ran run_command", "{r:?}");
    assert!(h.person.commands.lock().unwrap()[1].0["timeoutMs"].is_null());
    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    h.end().await;
}

/// A client that gives up on a request it already has the early answer of takes nothing back: the command runs on, and
/// `process_cancel` still stops it.
#[tokio::test(flavor = "multi_thread")]
async fn a_cancellation_that_arrives_after_the_early_answer_is_ignored() {
    let h = Rig::new("long-late-cancel").await;
    h.mcp().request("tools/list", json!({})).await;
    let m = h.mcp().init().await;
    h.person.decide("allowOnce");
    let id = long_call(&m, "slow late").await;
    // The first call of a client has request id 2.
    assert!(
        m.notify("notifications/cancelled", json!({"requestId": 2}))
            .await
    );
    let r = wait(&m, &id, 500).await;
    assert_eq!(structured(&r)["status"], "running", "{r}");
    assert!(h.person.cancelled.lock().unwrap().is_empty());
    h.person.released.store(true, SeqCst);
    let r = follow(&m, &id, 5_000).await;
    assert_eq!(structured(&r)["status"], "done", "{r}");
    h.end().await;
}
