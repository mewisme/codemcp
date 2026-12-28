//! The OpenAI tunnel as an ingress of the real gateway: commands from a scripted control-plane double reach the same
//! dispatcher as the local listener, bound to the workspace that is active when each call is admitted.
#![allow(missing_docs)]
#![allow(clippy::await_holding_lock)]

use crate::common::*;
use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use codemcp_gateway::redial::Redial;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

const KEY: &str = "sk-live-SUPERSECRET-tunnel-key";

#[derive(Default)]
struct Plane {
    commands: VecDeque<Value>,
    posts: Vec<Value>,
    polls: usize,
    metadata_status: u16,
    poll_status: u16,
    poll_times: Vec<Instant>,
    /// How long the metadata and poll requests are held: a new connection stays `connecting` for at least this long.
    hold: Duration,
}
type Shared = Arc<Mutex<Plane>>;

async fn serve() -> (String, Shared) {
    let plane: Shared = Arc::new(Mutex::new(Plane {
        metadata_status: 200,
        poll_status: 200,
        ..Plane::default()
    }));
    async fn meta(State(p): State<Shared>) -> impl IntoResponse {
        let (s, hold) = {
            let g = p.lock().unwrap();
            (g.metadata_status, g.hold)
        };
        tokio::time::sleep(hold).await;
        (
            StatusCode::from_u16(s).unwrap(),
            "{\"id\":\"tun_1\",\"name\":\"n\",\"description\":\"d\"}",
        )
    }
    async fn poll(State(p): State<Shared>) -> axum::response::Response {
        let (cmd, status, hold) = {
            let mut g = p.lock().unwrap();
            g.polls += 1;
            g.poll_times.push(Instant::now());
            (g.commands.pop_front(), g.poll_status, g.hold)
        };
        tokio::time::sleep(hold).await;
        if status != 200 {
            return StatusCode::from_u16(status).unwrap().into_response();
        }
        match cmd {
            Some(c) => (StatusCode::OK, json!({"commands": [c]}).to_string()).into_response(),
            None => {
                tokio::time::sleep(Duration::from_millis(30)).await;
                StatusCode::NO_CONTENT.into_response()
            }
        }
    }
    async fn resp(State(p): State<Shared>, body: Bytes) -> impl IntoResponse {
        p.lock()
            .unwrap()
            .posts
            .push(serde_json::from_slice(&body).unwrap());
        (StatusCode::OK, "{\"status\":\"ok\"}")
    }
    let app = Router::new()
        .route("/v1/tunnels/{id}", get(meta))
        .route("/v1/tunnels/{id}/poll", get(poll))
        .route("/v1/tunnels/{id}/response", post(resp))
        .with_state(plane.clone());
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (url, plane)
}

fn call(id: &str, tool: &str, args: Value) -> Value {
    json!({"request_id": id, "shard_token": format!("sh-{id}"), "command_type": "jsonrpc", "channel": "main", "created_at": "2026-01-01T00:00:00Z", "headers": {},
        "jsonrpc": {"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": tool, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}})
}

async fn posted(p: &Shared, id: &str) -> Value {
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if let Some(v) = p
            .lock()
            .unwrap()
            .posts
            .iter()
            .find(|b| b["request_id"] == id)
        {
            return v.clone();
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("no response posted for {id}");
}

fn answering(name: &'static str, hold: Duration) -> Responder {
    Arc::new(move |e| {
        std::thread::sleep(hold);
        Some(Ok(
            json!({"content": [{"type": "text", "text": name}], "structuredContent": {"answeredBy": name, "generation": e.payload["activationGeneration"]}}),
        ))
    })
}

async fn running(name: &str, base: &str) -> (codemcp_gateway::run::Running, std::path::PathBuf) {
    running_with(name, base, Redial::default()).await
}

async fn running_with(
    name: &str,
    base: &str,
    redial: Redial,
) -> (codemcp_gateway::run::Running, std::path::PathBuf) {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    c.openai_base_url = base.to_owned();
    c.tunnel_redial = redial;
    (start(c).await.unwrap(), dir)
}

/// Fast redial pacing for tests: one step is `ms` milliseconds.
fn quick_redial(ms: u64) -> Redial {
    Redial {
        step: Duration::from_millis(ms),
        cap: Duration::from_secs(10),
        stable: Duration::from_secs(30),
    }
}

async fn wait_state(w: &Client, want: &str) -> Value {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        let s = w.request("tunnel.openai.status", json!({})).await.payload;
        if s["state"] == want {
            return s;
        }
        assert!(Instant::now() < end, "tunnel never reached {want}: {s}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tunnel_calls_run_in_the_active_workspace_and_follow_handoffs() {
    let (url, plane) = serve().await;
    let (g, dir) = running("oai-flow", &url).await;
    let a = Client::connect(&dir, "wa", answering("A", Duration::ZERO)).await;
    let b = Client::connect(&dir, "wb", answering("B", Duration::ZERO)).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    assert_eq!(
        a.request("tunnel.openai.status", json!({})).await.payload,
        json!({"configured": false})
    );
    let st = a
        .request(
            "tunnel.openai.configure",
            json!({"tunnelId": "tun_1", "apiKey": KEY}),
        )
        .await
        .payload;
    assert_eq!(st["configured"], true);
    wait_state(&a, "connected").await;

    // nothing active: the tunnel is connected, but workspace tools are refused, never guessed
    plane
        .lock()
        .unwrap()
        .commands
        .push_back(call("c0", "workspace_info", json!({})));
    let r0 = posted(&plane, "c0").await;
    assert_eq!(r0["resp_json"]["result"]["isError"], true);
    assert_eq!(
        r0["resp_json"]["result"]["structuredContent"]["error"]["code"],
        "NotActive"
    );
    assert_eq!(a.exec_seen.load(Relaxed) + b.exec_seen.load(Relaxed), 0);

    a.activate().await;
    plane
        .lock()
        .unwrap()
        .commands
        .push_back(call("c1", "workspace_info", json!({})));
    let r1 = posted(&plane, "c1").await;
    assert_eq!(
        r1["resp_json"]["result"]["structuredContent"]["answeredBy"],
        "A"
    );

    b.activate().await;
    plane
        .lock()
        .unwrap()
        .commands
        .push_back(call("c2", "workspace_info", json!({})));
    let r2 = posted(&plane, "c2").await;
    assert_eq!(
        r2["resp_json"]["result"]["structuredContent"]["answeredBy"],
        "B"
    );
    assert_eq!(
        (a.exec_seen.load(Relaxed), b.exec_seen.load(Relaxed)),
        (1, 1),
        "the tunnel kept its connection across the handoff"
    );

    // the tunnel and the local listener share one dispatcher: the same registry is served
    plane.lock().unwrap().commands.push_back(json!({"request_id": "l1", "shard_token": "s", "command_type": "jsonrpc", "headers": {}, "jsonrpc": {"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}}));
    let l = posted(&plane, "l1").await;
    let names: Vec<_> = l["resp_json"]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    let catalogue: Vec<String> = codemcp_gateway::tools::tools()
        .iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(names, catalogue);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_in_flight_during_a_handoff_is_never_redirected_to_the_new_workspace() {
    let (url, plane) = serve().await;
    let (g, dir) = running("oai-handoff", &url).await;
    // A answers slowly: longer than the transfer deadline (600 ms), so the handoff to B completes while A's call is pending
    let a = Client::connect(&dir, "wa", answering("A", Duration::from_millis(1500))).await;
    let b = Client::connect(&dir, "wb", answering("B", Duration::ZERO)).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    wait_state(&a, "connected").await;

    plane
        .lock()
        .unwrap()
        .commands
        .push_back(call("slow", "workspace_info", json!({})));
    let start = Instant::now();
    while a.exec_seen.load(Relaxed) == 0 {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "slow call never reached A"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    b.activate().await; // waits out the deadline, then B becomes active
    let r = posted(&plane, "slow").await;
    assert_eq!(
        b.exec_seen.load(Relaxed),
        0,
        "B never saw the call that was admitted for A"
    );
    let sc = &r["resp_json"]["result"]["structuredContent"];
    assert_ne!(sc["answeredBy"], "B");
    let code = sc["error"]["code"].as_str();
    assert!(
        sc["answeredBy"] == "A"
            || matches!(
                code,
                Some("WorkspaceChanged" | "DeadlineExceeded" | "NotActive")
            ),
        "unexpected outcome: {r}"
    );

    // new calls now go to B
    plane
        .lock()
        .unwrap()
        .commands
        .push_back(call("after", "workspace_info", json!({})));
    assert_eq!(
        posted(&plane, "after").await["resp_json"]["result"]["structuredContent"]["answeredBy"],
        "B"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_key_is_memory_only_and_rejected_credentials_stop_the_tunnel() {
    let (url, plane) = serve().await;
    plane.lock().unwrap().poll_status = 401;
    let (g, dir) = running("oai-auth", &url).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let st = a
        .request(
            "tunnel.openai.configure",
            json!({"tunnelId": "tun_1", "apiKey": KEY}),
        )
        .await
        .payload;
    assert!(!st.to_string().contains(KEY));
    let s = wait_state(&a, "authFailed").await;
    assert_eq!(s["rejectedStatus"], 401);
    assert!(!s.to_string().contains(KEY));
    let polls = plane.lock().unwrap().polls;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(
        plane.lock().unwrap().polls,
        polls,
        "no immediate retry loop after 401: the first redial is a whole step away"
    );

    // nothing on disk contains the key, in any folder of the state directory
    let mut folders = vec![dir.clone()];
    let mut files = 0;
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                folders.push(path);
                continue;
            }
            // A file the gateway holds exclusively cannot be read on Windows.
            let bytes = std::fs::read(&path).unwrap_or_default();
            files += 1;
            assert!(
                !bytes.windows(KEY.len()).any(|w| w == KEY.as_bytes()),
                "{} contains the key",
                path.display()
            );
        }
    }
    assert!(files > 0, "the state directory was scanned");
    assert_eq!(
        a.request("tunnel.openai.clear", json!({})).await.payload,
        json!({"configured": false})
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rejected_key_is_probed_again_and_the_tunnel_recovers_without_a_reconnect() {
    let (url, plane) = serve().await;
    plane.lock().unwrap().poll_status = 403;
    let (g, dir) = running_with("oai-recover", &url, quick_redial(400)).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    let mut s = wait_state(&a, "authFailed").await;
    assert_eq!(s["rejectedStatus"], 403);
    // The watcher notices the end within a poll and then announces when it will dial again.
    let end = Instant::now() + Duration::from_secs(5);
    while !s["nextRetryMs"].is_u64() {
        assert!(Instant::now() < end, "no pending redial is shown: {s}");
        tokio::time::sleep(Duration::from_millis(10)).await;
        s = wait_state(&a, "authFailed").await;
    }
    assert!(!s.to_string().contains(KEY));

    // The control plane accepts the key again; nobody presses Reconnect.
    plane.lock().unwrap().poll_status = 200;
    let s = wait_state(&a, "connected").await;
    assert!(s["restarts"].as_u64().unwrap() >= 1, "{s}");
    assert_eq!(s["nextRetryMs"], Value::Null);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_redial_waits_one_step_longer_than_the_last() {
    let step = Duration::from_millis(120);
    let (url, plane) = serve().await;
    plane.lock().unwrap().poll_status = 401;
    let (g, dir) = running_with("oai-steps", &url, quick_redial(120)).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    let end = Instant::now() + Duration::from_secs(10);
    while plane.lock().unwrap().poll_times.len() < 4 {
        assert!(Instant::now() < end, "the tunnel was not redialed");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let times = plane.lock().unwrap().poll_times.clone();
    for (i, pair) in times.windows(2).take(3).enumerate() {
        let gap = pair[1] - pair[0];
        let wanted = step * (u32::try_from(i).unwrap() + 1);
        assert!(
            gap >= wanted,
            "redial {} came after {gap:?}, sooner than {wanted:?}",
            i + 1
        );
    }
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clearing_or_reconfiguring_while_a_redial_is_pending_is_never_undone() {
    let (url, plane) = serve().await;
    plane.lock().unwrap().poll_status = 401;
    let (g, dir) = running_with("oai-pending", &url, quick_redial(150)).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    wait_state(&a, "authFailed").await;
    a.request("tunnel.openai.clear", json!({})).await;
    let polls = plane.lock().unwrap().polls;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        plane.lock().unwrap().polls,
        polls,
        "a cleared tunnel is not redialed"
    );
    assert_eq!(
        a.request("tunnel.openai.status", json!({})).await.payload,
        json!({"configured": false})
    );

    // A new configuration while the old one waits: the old watcher is gone, the new one starts at zero.
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    wait_state(&a, "authFailed").await;
    plane.lock().unwrap().poll_status = 200;
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    let s = wait_state(&a, "connected").await;
    assert_eq!(s["restarts"], 0, "{s}");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn malformed_configuration_is_refused_and_clear_stops_polling() {
    let (url, plane) = serve().await;
    let (g, dir) = running("oai-cfg", &url).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    for bad in [
        json!({}),
        json!({"tunnelId": "../x", "apiKey": "k"}),
        json!({"tunnelId": "t"}),
        json!({"tunnelId": "t", "apiKey": ""}),
        json!({"tunnelId": 5, "apiKey": "k"}),
    ] {
        let r = a.request("tunnel.openai.configure", bad.clone()).await;
        assert!(r.error.is_some(), "{bad} must be refused");
    }
    assert_eq!(
        a.request("tunnel.openai.status", json!({})).await.payload["configured"],
        false
    );
    a.request(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": KEY}),
    )
    .await;
    wait_state(&a, "connected").await;
    a.request("tunnel.openai.clear", json!({})).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let polls = plane.lock().unwrap().polls;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        plane.lock().unwrap().polls <= polls + 1,
        "polling stopped after clear"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_tunnel_or_none_ends_what_the_clients_of_the_last_one_hold_and_a_reconnect_does_not()
 {
    let (url, plane) = serve().await;
    let (g, dir) = running("oai-access", &url).await;
    // The owner allows writes for the session and does not answer anything else.
    let answers: Responder = Arc::new(|e| {
        match e.method.as_deref() {
        Some("ui.approve") => (e.payload["tool"] == "write_file").then(|| {
            Ok(json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowSession"}))
        }),
        _ => Some(Ok(json!({"content": [], "structuredContent": {}}))),
    }
    });
    let a = Client::connect(&dir, "wa", answers).await;
    a.register("/proj/a").await;
    a.activate().await;
    let configure = |id: &str| {
        a.request(
            "tunnel.openai.configure",
            json!({"tunnelId": id, "apiKey": KEY}),
        )
    };
    let send = |c: Value| plane.lock().unwrap().commands.push_back(c);
    let list = |id: &str| json!({"request_id": id, "shard_token": "s", "command_type": "jsonrpc", "headers": {}, "jsonrpc": {"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}});

    for (round, end) in ["another", "clear"].into_iter().enumerate() {
        assert!(configure("tun_1").await.error.is_none());
        wait_state(&a, "connected").await;
        let id = |what: &str| format!("{what}{round}");
        // A client that knows the tool list gets a ticket for what waits.
        send(list(&id("list")));
        posted(&plane, &id("list")).await;
        let write = json!({"path": "a.txt", "content": "x"});
        send(call(&id("write"), "write_file", write));
        posted(&plane, &id("write")).await;
        send(call(
            &id("run"),
            "run_command",
            json!({"command": "echo hi"}),
        ));
        let r = posted(&plane, &id("run")).await;
        assert_eq!(
            r["resp_json"]["result"]["structuredContent"]["status"], "pending_approval",
            "{r}"
        );
        let held = || async {
            let p = a.request("approvals.pending", json!({})).await.payload;
            (
                g.hub.grants.len(),
                p.to_string().matches("run_command").count(),
            )
        };
        assert_eq!(held().await, (1, 1));

        assert!(configure("tun_1").await.error.is_none());
        wait_state(&a, "connected").await;
        assert_eq!(held().await, (1, 1), "the same tunnel, connected again");

        if end == "another" {
            assert!(configure("tun_2").await.error.is_none());
        } else {
            a.request("tunnel.openai.clear", json!({})).await;
        }
        for _ in 0..100 {
            if held().await == (0, 0) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(held().await, (0, 0), "{end}");
    }
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unchanged_push_from_another_window_keeps_the_running_tunnel() {
    let (url, plane) = serve().await;
    let (g, dir) = running("oai-same", &url).await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    async fn push(w: &Client, key: &str, only: bool) -> Value {
        let mut p = json!({"tunnelId": "tun_1", "apiKey": key});
        if only {
            p["onlyIfChanged"] = json!(true);
        }
        let r = w.request("tunnel.openai.configure", p).await;
        assert!(r.error.is_none(), "{r:?}");
        r.payload
    }
    push(&a, KEY, true).await;
    wait_state(&a, "connected").await;
    let same = push(&b, KEY, true).await;
    assert_eq!(
        same["state"], "connected",
        "kept, not started again: {same}"
    );
    assert!(!same.to_string().contains(KEY));
    // Without this a new connection may be established before the reply reads its status.
    plane.lock().unwrap().hold = Duration::from_secs(1);
    let other = push(&b, "sk-another-key", true).await;
    assert_eq!(
        other["state"], "connecting",
        "another key is another tunnel: {other}"
    );
    wait_state(&a, "connected").await;
    let forced = push(&a, "sk-another-key", false).await;
    assert_eq!(
        forced["state"], "connecting",
        "Reconnect always replaces: {forced}"
    );
    g.shutdown().await;
}
