//! Contract tests against a scripted stand-in for the OpenAI control plane (a labelled test double). Payloads we
//! produce and consume are additionally validated against the vendored upstream OpenAPI document.
#![allow(missing_docs)]
// Test-double state is behind std mutexes whose guards are dropped before each await; clippy cannot see through
// the explicit drops in some of these tests.
#![allow(clippy::await_holding_lock)]

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use codemcp_openai_tunnel::*;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

const KEY: &str = "sk-tunnel-TESTKEY-do-not-leak";

#[derive(Clone)]
struct Scripted {
    status: u16,
    body: String,
    headers: Vec<(&'static str, String)>,
}
fn ok_commands(cmds: Value) -> Scripted {
    Scripted {
        status: 200,
        body: json!({"commands": cmds}).to_string(),
        headers: vec![],
    }
}
fn status(s: u16) -> Scripted {
    Scripted {
        status: s,
        body: String::new(),
        headers: vec![],
    }
}

#[derive(Default)]
struct Fake {
    metadata: VecDeque<Scripted>,
    polls: VecDeque<Scripted>,
    posts: VecDeque<Scripted>,
    metadata_headers: Vec<HeaderMap>,
    poll_headers: Vec<HeaderMap>,
    poll_queries: Vec<String>,
    post_headers: Vec<HeaderMap>,
    post_bodies: Vec<Value>,
    raw_post_bodies: Vec<String>,
    poll_count: usize,
}
type Shared = Arc<Mutex<Fake>>;

fn reply(s: Scripted) -> Response {
    let mut r = (StatusCode::from_u16(s.status).unwrap(), s.body).into_response();
    for (k, v) in s.headers {
        r.headers_mut().insert(k, v.parse().unwrap());
    }
    r
}

async fn meta(State(f): State<Shared>, h: HeaderMap) -> Response {
    let mut g = f.lock().unwrap();
    g.metadata_headers.push(h);
    reply(g.metadata.pop_front().unwrap_or(Scripted {
        status: 200,
        body: json!({"id": "tun_1", "name": "n", "description": "d"}).to_string(),
        headers: vec![],
    }))
}
async fn poll(State(f): State<Shared>, uri: axum::http::Uri, h: HeaderMap) -> Response {
    let next = {
        let mut g = f.lock().unwrap();
        g.poll_headers.push(h);
        g.poll_queries.push(uri.query().unwrap_or("").to_owned());
        g.poll_count += 1;
        g.polls.pop_front()
    };
    match next {
        Some(s) => reply(s),
        None => {
            tokio::time::sleep(Duration::from_millis(40)).await;
            StatusCode::NO_CONTENT.into_response()
        }
    }
}
async fn response(State(f): State<Shared>, h: HeaderMap, body: Bytes) -> Response {
    let mut g = f.lock().unwrap();
    g.post_headers.push(h);
    g.raw_post_bodies
        .push(String::from_utf8_lossy(&body).into_owned());
    g.post_bodies
        .push(serde_json::from_slice(&body).unwrap_or(Value::Null));
    reply(g.posts.pop_front().unwrap_or(Scripted {
        status: 200,
        body: json!({"status": "ok"}).to_string(),
        headers: vec![],
    }))
}

async fn serve() -> (String, Shared) {
    let fake: Shared = Arc::default();
    let app = Router::new()
        .route("/v1/tunnels/{id}", get(meta))
        .route("/v1/tunnels/{id}/poll", get(poll))
        .route("/v1/tunnels/{id}/response", post(response))
        .with_state(fake.clone());
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (url, fake)
}

struct Echo {
    seen: Mutex<Vec<(Polled, Value)>>,
    terminated: Mutex<Vec<String>>,
    delay: Duration,
    now: Arc<AtomicUsize>,
    max: AtomicUsize,
}
impl Echo {
    fn new(delay: Duration) -> Arc<Self> {
        Arc::new(Self {
            seen: Mutex::default(),
            terminated: Mutex::default(),
            delay,
            now: Arc::default(),
            max: AtomicUsize::new(0),
        })
    }
}
impl CommandHandler for Echo {
    fn jsonrpc(&self, cmd: &Polled, message: Value) -> BoxFuture<HandlerOutput> {
        self.seen
            .lock()
            .unwrap()
            .push((cmd.clone(), message.clone()));
        let n = self.now.fetch_add(1, Ordering::SeqCst) + 1;
        self.max.fetch_max(n, Ordering::SeqCst);
        let delay = self.delay;
        let me = Arc::clone(&self.now);
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            me.fetch_sub(1, Ordering::SeqCst);
            if message.get("id").is_none() {
                return HandlerOutput {
                    status: 202,
                    headers: vec![],
                    body: None,
                };
            }
            HandlerOutput {
                status: 200,
                headers: vec![
                    ("Mcp-Session-Id".into(), "sess-1".into()),
                    ("Set-Cookie".into(), "nope".into()),
                ],
                body: Some(
                    json!({"jsonrpc": "2.0", "id": message["id"], "result": {"echo": message["method"]}}),
                ),
            }
        })
    }
    fn terminate_session(&self, cmd: &Polled) -> BoxFuture<u16> {
        self.terminated
            .lock()
            .unwrap()
            .push(cmd.header("mcp-session-id").unwrap_or("").to_owned());
        Box::pin(async { 204 })
    }
}
fn cfg(url: &str) -> TunnelConfig {
    let mut c = TunnelConfig::new(url, "tun_1", SecretString::new(KEY), "9.9.9");
    c.backoff = Backoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(100),
    };
    c.poll_timeout = Duration::from_millis(500);
    c
}

async fn until<F: Fn() -> bool>(f: F, what: &str) {
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

fn validator(schema: &str) -> jsonschema::Validator {
    let doc: Value = serde_json::from_slice(include_bytes!("../fixtures/openapi.json")).unwrap();
    let root =
        json!({"$ref": format!("#/components/schemas/{schema}"), "components": doc["components"]});
    jsonschema::validator_for(&root).unwrap()
}

fn cmd(id: &str, extra: Value) -> Value {
    let mut c = json!({"request_id": id, "shard_token": format!("shard-{id}"), "command_type": "jsonrpc", "channel": "main", "created_at": "2026-01-01T00:00:00Z", "headers": {"Mcp-Session-Id": ["s1"], "X-Multi": ["a", "b"]}, "jsonrpc": {"jsonrpc": "2.0", "id": format!("rpc-{id}"), "method": "tools/list", "params": {}}});
    for (k, v) in extra.as_object().unwrap() {
        c[k] = v.clone();
    }
    c
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn upstream_documented_poll_item_decodes_and_the_posted_response_validates_against_openapi() {
    let (url, fake) = serve().await;
    let item = json!({"request_id": "req_123", "shard_token": "opaque-shard-token", "command_type": "jsonrpc", "channel": "main", "created_at": "2026-01-01T00:00:00Z", "response_timeout": "30s", "headers": {"Mcp-Session-Id": ["session_123"]}, "jsonrpc": {"jsonrpc": "2.0", "id": "rpc_123", "method": "tools/list", "params": {}}});
    let list = json!({"commands": [item.clone()]});
    assert!(
        validator("PolledCommandList").is_valid(&list),
        "our fixture is a valid upstream poll body"
    );
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([item])));
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(
        || !fake.lock().unwrap().post_bodies.is_empty(),
        "response POST",
    )
    .await;
    {
        let g = fake.lock().unwrap();
        let body = &g.post_bodies[0];
        assert!(
            validator("TunnelResponsePayload").is_valid(body),
            "payload violates upstream schema: {body}"
        );
        assert_eq!(body["request_id"], "req_123");
        assert_eq!(body["channel"], "main");
        assert_eq!(body["resp_type"], "jsonrpc_response");
        assert_eq!(body["resp_code"], 200);
        assert_eq!(body["resp_json"]["id"], "rpc_123");
        assert_eq!(body["resp_headers"]["Mcp-Session-Id"], json!(["sess-1"]));
        assert!(
            body["resp_headers"].get("Set-Cookie").is_none(),
            "non-allowlisted headers never leave"
        );
        // shard token: header only, never in the body
        assert_eq!(
            g.post_headers[0]["x-tunnel-shard-token"],
            "opaque-shard-token"
        );
        assert!(!g.raw_post_bodies[0].contains("opaque-shard-token"));
    }
    // handler saw the multi-valued header and the raw JSON-RPC
    {
        let seen = h.seen.lock().unwrap();
        assert_eq!(seen[0].0.header("mcp-session-id"), Some("session_123"));
        assert_eq!(seen[0].1["method"], "tools/list");
    }
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_control_plane_request_carries_identity_headers_and_only_implemented_capabilities() {
    let (url, fake) = serve().await;
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([cmd("a", json!({}))])));
    let t = spawn(cfg(&url), Echo::new(Duration::ZERO)).unwrap();
    until(|| !fake.lock().unwrap().post_headers.is_empty(), "post").await;
    let g = fake.lock().unwrap();
    for h in [
        &g.metadata_headers[0],
        &g.poll_headers[0],
        &g.post_headers[0],
    ] {
        assert_eq!(h["authorization"], format!("Bearer {KEY}"));
        assert_eq!(h["x-tunnel-client-name"], "codemcp-vscode");
        assert_eq!(h["x-tunnel-client-version"], "9.9.9");
        assert_eq!(h["x-tunnel-client-wire-protocol-version"], "2026-08-25");
        assert!(
            h.get("x-tunnel-client-capabilities").is_none(),
            "no optional capability is implemented, so none is advertised"
        );
        let info: Value =
            serde_json::from_str(h["x-tunnel-mcp-server-info"].to_str().unwrap()).unwrap();
        assert_eq!(
            info,
            json!({"version": 2, "channels": [{"name": "main", "stateless": true, "proc_affinity": true}]})
        );
        assert!(h.get("x-tunnel-client-instance-id").is_some());
    }
    let q = &g.poll_queries[0];
    assert!(
        q.contains("limit=25") && q.contains("timeout_ms=500"),
        "{q}"
    );
    drop(g);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unknown_command_types_are_skipped_and_session_termination_is_acknowledged() {
    let (url, fake) = serve().await;
    let unknown = json!({"request_id": "u1", "shard_token": "s", "command_type": "future_thing", "jsonrpc": {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}});
    let term = json!({"request_id": "t1", "shard_token": "st", "command_type": "session_termination", "channel": "main", "created_at": "2026-01-01T00:00:00Z", "headers": {"Mcp-Session-Id": ["sess-9"]}});
    fake.lock().unwrap().polls.push_back(ok_commands(json!([
        unknown,
        term,
        cmd("ok1", json!({}))
    ])));
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(
        || fake.lock().unwrap().post_bodies.len() >= 2,
        "two responses",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let g = fake.lock().unwrap();
    assert_eq!(
        g.post_bodies.len(),
        2,
        "the unknown command produced no response and was not run as JSON-RPC"
    );
    let term_body = g
        .post_bodies
        .iter()
        .find(|b| b["request_id"] == "t1")
        .unwrap();
    assert!(validator("TunnelResponsePayload").is_valid(term_body));
    assert_eq!(
        (
            term_body["resp_type"].as_str(),
            term_body["resp_code"].as_u64()
        ),
        (Some("session_termination_response"), Some(204))
    );
    assert!(term_body.get("resp_json").is_none());
    drop(g);
    assert_eq!(h.terminated.lock().unwrap().as_slice(), ["sess-9"]);
    assert_eq!(h.seen.lock().unwrap().len(), 1);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn notifications_are_acknowledged_without_a_json_rpc_body() {
    let (url, fake) = serve().await;
    let n = json!({"request_id": "n1", "shard_token": "s", "command_type": "jsonrpc", "jsonrpc": {"jsonrpc": "2.0", "method": "notifications/initialized"}});
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([n])));
    let t = spawn(cfg(&url), Echo::new(Duration::ZERO)).unwrap();
    until(|| !fake.lock().unwrap().post_bodies.is_empty(), "ack").await;
    let b = fake.lock().unwrap().post_bodies[0].clone();
    assert!(validator("TunnelResponsePayload").is_valid(&b));
    assert_eq!(
        (b["resp_type"].as_str(), b["resp_code"].as_u64()),
        (Some("notify_ack"), Some(202))
    );
    assert!(b.get("resp_json").is_none());
    assert_eq!(b["channel"], "main", "channel defaults to main");
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deadlines_run_from_poll_receipt_and_expired_work_is_dropped_silently() {
    let (url, fake) = serve().await;
    fake.lock().unwrap().polls.push_back(ok_commands(json!([
        cmd("zero", json!({"response_timeout": "0s"})),
        cmd("slow", json!({"response_timeout": "150ms"})),
        cmd("malformed", json!({"response_timeout": "1m30s"})),
        cmd("null", json!({"response_timeout": null})),
    ])));
    let mut c = cfg(&url);
    c.max_concurrency = 4;
    let h = Echo::new(Duration::from_millis(300));
    let t = spawn(c, h.clone()).unwrap();
    until(|| fake.lock().unwrap().post_bodies.len() >= 2, "survivors").await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let g = fake.lock().unwrap();
    let mut ids: Vec<_> = g
        .post_bodies
        .iter()
        .map(|b| b["request_id"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        ["malformed", "null"],
        "0s is expired on arrival; 150ms elapses mid-work; malformed fails open to no deadline"
    );
    drop(g);
    let seen: Vec<_> = h
        .seen
        .lock()
        .unwrap()
        .iter()
        .map(|(p, _)| p.request_id.clone())
        .collect();
    assert!(
        !seen.contains(&"zero".to_owned()),
        "expired command never reaches MCP"
    );
    assert!(t.status.borrow().expired >= 2);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicate_deliveries_do_not_execute_twice() {
    let (url, fake) = serve().await;
    let c = cmd("dup", json!({}));
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([c.clone(), c.clone()])));
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([c])));
    let h = Echo::new(Duration::from_millis(30));
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(|| fake.lock().unwrap().poll_count >= 4, "polls").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(h.seen.lock().unwrap().len(), 1);
    assert_eq!(fake.lock().unwrap().post_bodies.len(), 1);
    assert_eq!(t.status.borrow().duplicates, 2);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn response_post_retries_transient_errors_with_the_identical_body_and_honours_retry_after() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls
            .push_back(ok_commands(json!([cmd("r1", json!({}))])));
        g.posts.push_back(Scripted {
            status: 503,
            body: String::new(),
            headers: vec![("retry-after", "1".into())],
        });
        g.posts.push_back(status(429));
        g.posts.push_back(status(200));
    }
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    let start = Instant::now();
    until(
        || fake.lock().unwrap().post_bodies.len() >= 3 && t.status.borrow().completed == 1,
        "third attempt",
    )
    .await;
    assert!(
        start.elapsed() >= Duration::from_millis(950),
        "Retry-After is a minimum delay"
    );
    let g = fake.lock().unwrap();
    assert_eq!(g.raw_post_bodies[0], g.raw_post_bodies[1]);
    assert_eq!(g.raw_post_bodies[1], g.raw_post_bodies[2]);
    assert_eq!(
        g.post_headers[0]["x-client-request-id"],
        g.post_headers[2]["x-client-request-id"]
    );
    drop(g);
    assert_eq!(
        h.seen.lock().unwrap().len(),
        1,
        "MCP work is never replayed"
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_404_on_the_response_post_is_terminal_and_other_4xx_are_not_retried() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls.push_back(ok_commands(json!([
            cmd("gone", json!({})),
            cmd("bad", json!({}))
        ])));
        g.posts.push_back(status(404));
        g.posts.push_back(status(422));
    }
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(|| fake.lock().unwrap().post_bodies.len() >= 2, "two posts").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fake.lock().unwrap().post_bodies.len(), 2, "no retries");
    assert_eq!(h.seen.lock().unwrap().len(), 2);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn poll_failures_back_off_and_recover() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls.push_back(status(503));
        g.polls.push_back(status(500));
        g.polls.push_back(Scripted {
            status: 200,
            body: "not json".into(),
            headers: vec![],
        });
        g.polls.push_back(status(409));
        g.polls
            .push_back(ok_commands(json!([cmd("after", json!({}))])));
    }
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(|| !h.seen.lock().unwrap().is_empty(), "recovery").await;
    let s = t.status.borrow().clone();
    assert!(matches!(
        s.state,
        LinkState::Connected | LinkState::Reconnecting
    ));
    until(
        || t.status.borrow().state == LinkState::Connected && t.status.borrow().failures == 0,
        "healthy again",
    )
    .await;
    assert!(
        t.status.borrow().last_error.is_some(),
        "last error kind is retained for diagnostics"
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn credentials_rejected_by_the_poll_stop_the_tunnel_without_retrying() {
    let (url, fake) = serve().await;
    fake.lock().unwrap().polls.push_back(status(401));
    let t = spawn(cfg(&url), Echo::new(Duration::ZERO)).unwrap();
    until(|| t.is_finished(), "loop to stop").await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(fake.lock().unwrap().poll_count, 1, "401 is never retried");
    let s = t.status.borrow().clone();
    assert_eq!(
        (s.state, s.rejected_status),
        (LinkState::AuthFailed, Some(401))
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rejected_startup_check_reports_auth_failure_before_any_poll() {
    let (url, fake) = serve().await;
    fake.lock().unwrap().metadata.push_back(status(403));
    let t = spawn(cfg(&url), Echo::new(Duration::ZERO)).unwrap();
    until(|| t.is_finished(), "stop").await;
    assert_eq!(fake.lock().unwrap().poll_count, 0);
    assert_eq!(t.status.borrow().state, LinkState::AuthFailed);
    assert_eq!(t.status.borrow().rejected_status, Some(403));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_403_on_the_response_post_stops_the_tunnel() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls.push_back(ok_commands(json!([cmd("x", json!({}))])));
        g.posts.push_back(status(403));
    }
    let t = spawn(cfg(&url), Echo::new(Duration::ZERO)).unwrap();
    until(|| t.is_finished(), "stop").await;
    assert_eq!(t.status.borrow().state, LinkState::AuthFailed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancellation_is_handled_while_every_slot_is_busy() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls.push_back(ok_commands(json!([
            cmd("busy", json!({})),
            cmd("waiting", json!({}))
        ])));
        g.polls.push_back(ok_commands(json!([cmd(
            "cancel",
            json!({"jsonrpc": {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": "rpc-busy"}}})
        )])));
    }
    let mut c = cfg(&url);
    c.max_concurrency = 1;
    let h = Echo::new(Duration::from_secs(30));
    let t = spawn(c, h.clone()).unwrap();
    until(
        || {
            h.seen
                .lock()
                .unwrap()
                .iter()
                .any(|(_, m)| m["method"] == "notifications/cancelled")
        },
        "the cancellation to reach the handler",
    )
    .await;
    until(
        || t.status.borrow().queued == 1,
        "the second call to show as waiting",
    )
    .await;
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_result_the_service_refuses_is_replaced_by_one_small_error() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        g.polls
            .push_back(ok_commands(json!([cmd("big", json!({}))])));
        g.posts.push_back(status(413));
    }
    let h = Echo::new(Duration::ZERO);
    let t = spawn(cfg(&url), h.clone()).unwrap();
    until(
        || fake.lock().unwrap().post_bodies.len() == 2,
        "the error response",
    )
    .await;
    {
        let g = fake.lock().unwrap();
        let second = &g.post_bodies[1];
        assert!(
            validator("TunnelResponsePayload").is_valid(second),
            "{second}"
        );
        assert_eq!(second["request_id"], "big");
        assert_eq!(second["resp_json"]["id"], "rpc-big");
        assert_eq!(second["resp_json"]["error"]["code"], -32603);
    }
    assert_eq!(h.seen.lock().unwrap().len(), 1);
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_started_again_from_the_same_settings_does_not_run_a_request_twice() {
    let (url, fake) = serve().await;
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([cmd("once", json!({}))])));
    let c = cfg(&url);
    let h = Echo::new(Duration::ZERO);
    let first = spawn(c.clone(), h.clone()).unwrap();
    until(
        || !fake.lock().unwrap().post_bodies.is_empty(),
        "the first answer",
    )
    .await;
    first.stop().await;
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([cmd("once", json!({}))])));
    let second = spawn(c, h.clone()).unwrap();
    until(
        || second.status.borrow().duplicates == 1,
        "the redelivery to be dropped",
    )
    .await;
    assert_eq!(h.seen.lock().unwrap().len(), 1);
    second.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrency_is_bounded_while_polling_keeps_draining() {
    let (url, fake) = serve().await;
    {
        let mut g = fake.lock().unwrap();
        let many: Vec<Value> = (0..12).map(|i| cmd(&format!("c{i}"), json!({}))).collect();
        g.polls.push_back(ok_commands(Value::Array(many)));
    }
    let mut c = cfg(&url);
    c.max_concurrency = 3;
    let h = Echo::new(Duration::from_millis(60));
    let t = spawn(c, h.clone()).unwrap();
    until(
        || fake.lock().unwrap().post_bodies.len() == 12,
        "all 12 answered",
    )
    .await;
    let peak = h.max.load(Ordering::SeqCst);
    assert!(peak <= 3, "peak concurrency {peak}");
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_api_key_never_appears_in_status_debug_output_or_bodies() {
    let (url, fake) = serve().await;
    fake.lock()
        .unwrap()
        .polls
        .push_back(ok_commands(json!([cmd("k", json!({}))])));
    let c = cfg(&url);
    assert!(!format!("{c:?}").contains(KEY));
    let t = spawn(c, Echo::new(Duration::ZERO)).unwrap();
    until(|| !fake.lock().unwrap().raw_post_bodies.is_empty(), "post").await;
    assert!(!format!("{:?}", t.status.borrow().clone()).contains(KEY));
    assert!(
        !fake
            .lock()
            .unwrap()
            .raw_post_bodies
            .iter()
            .any(|b| b.contains(KEY))
    );
    t.stop().await;
}

#[test]
fn unsafe_configuration_is_refused() {
    let mk =
        |base: &str, id: &str, key: &str| TunnelConfig::new(base, id, SecretString::new(key), "1");
    let e = |c: TunnelConfig| spawn(c, Echo::new(Duration::ZERO)).err();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _g = rt.enter();
    assert_eq!(
        e(mk("https://api.openai.com", "../x", "k")),
        Some(ConfigError::TunnelId)
    );
    assert_eq!(
        e(mk("https://api.openai.com", "a/b", "k")),
        Some(ConfigError::TunnelId)
    );
    assert_eq!(
        e(mk("https://api.openai.com", "", "k")),
        Some(ConfigError::TunnelId)
    );
    assert_eq!(
        e(mk("http://api.openai.com", "t", "k")),
        Some(ConfigError::BaseUrl)
    );
    assert_eq!(
        e(mk("http://127.0.0.1.evil.com", "t", "k")),
        Some(ConfigError::BaseUrl)
    );
    assert_eq!(
        e(mk("https://api.openai.com", "t", "")),
        Some(ConfigError::ApiKey)
    );
}
