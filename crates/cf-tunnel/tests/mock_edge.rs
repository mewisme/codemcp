//! Connector behaviour against the labelled MOCK Edge. These prove self-consistency of the protocol
//! implementation, not compatibility with the real Cloudflare Edge.
#![allow(missing_docs)]
#![cfg(feature = "mock-edge")]

use base64::Engine;
use bytes::Bytes;
use codemcp_cf_tunnel::mock_edge::{MockEdge, MockEdgeOptions, MockRequest};
use codemcp_cf_tunnel::{
    HandlerFuture, RequestContext, SecretString, TunnelClient, TunnelConfig, TunnelHandle,
    TunnelHttpHandler, TunnelState, WaitError,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use uuid::Uuid;

const TUNNEL: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET: &[u8] = b"connector-secret-bytes";
const T: Duration = Duration::from_secs(20);

fn token() -> SecretString {
    let e = base64::engine::general_purpose::STANDARD;
    let json = format!(
        r#"{{"a":"acct-tag","s":"{}","t":"{TUNNEL}"}}"#,
        e.encode(SECRET)
    );
    SecretString::new(e.encode(json))
}

fn opts() -> MockEdgeOptions {
    MockEdgeOptions::new("acct-tag", SECRET, Uuid::parse_str(TUNNEL).unwrap())
}

type LastRequest = (String, String, Vec<u8>, Vec<(String, String)>, usize);

#[derive(Default)]
struct Seen {
    calls: AtomicUsize,
    last: Mutex<Option<LastRequest>>,
    cancelled: AtomicBool,
}

struct Echo {
    seen: Arc<Seen>,
    delay: Duration,
}

impl TunnelHttpHandler for Echo {
    fn handle(&self, req: http::Request<Bytes>, ctx: RequestContext) -> HandlerFuture {
        let seen = Arc::clone(&self.seen);
        let delay = self.delay;
        Box::pin(async move {
            seen.calls.fetch_add(1, Ordering::SeqCst);
            let headers = req
                .headers()
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_owned()))
                .collect();
            *seen.last.lock().unwrap() = Some((
                req.method().to_string(),
                req.uri().to_string(),
                req.body().to_vec(),
                headers,
                ctx.route_index,
            ));
            if !delay.is_zero() {
                // Detached work observing the cancellation token, as the gateway's spawned dispatch does.
                let (cancel, flag) = (ctx.cancel.clone(), Arc::clone(&seen));
                tokio::spawn(async move {
                    cancel.cancelled().await;
                    flag.cancelled.store(true, Ordering::SeqCst);
                });
                tokio::time::sleep(delay).await;
            }
            http::Response::builder()
                .status(201)
                .header("content-type", "application/json")
                .header("x-test", "yes")
                .body(Bytes::from(format!("{{\"echo\":{}}}", req.body().len())))
                .unwrap()
        })
    }
}

const CONFIG: &str = r#"{"ingress":[
  {"hostname":"mcp.example.com","path":"^/mcp$","service":"http://127.0.0.1:1"},
  {"hostname":"gone.example.com","service":"http_status:410"},
  {"service":"http_status:404"}],"warp-routing":{"enabled":false}}"#;

async fn start_managed(edge: &MockEdge, delay: Duration) -> (TunnelHandle, Arc<Seen>) {
    let seen = Arc::new(Seen::default());
    let mut cfg = TunnelConfig::managed(token());
    cfg.edge = Some(edge.edge_override());
    cfg.backoff_base = Duration::from_millis(100);
    cfg.backoff_max = Duration::from_millis(400);
    cfg.shutdown_grace = Duration::from_millis(500);
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::clone(&seen),
            delay,
        }),
    )
    .await
    .unwrap();
    (h, seen)
}

#[tokio::test]
async fn managed_tunnel_waits_for_config_then_serves_in_memory() {
    // A listener standing in for the Dashboard's "origin": nothing may ever connect to it.
    let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin_port = origin.local_addr().unwrap().port();
    let accepted = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&accepted);
    tokio::spawn(async move {
        if origin.accept().await.is_ok() {
            flag.store(true, Ordering::SeqCst);
        }
    });

    let edge = MockEdge::start(opts()).await;
    let (h, seen) = start_managed(&edge, Duration::ZERO).await;
    h.wait_ready(T).await.unwrap();
    let s = h.status();
    assert_eq!(s.state, TunnelState::WaitingForRemoteConfig);
    assert_eq!(s.edge_location.as_deref(), Some("TST"));
    assert!(h.routes_snapshot().is_none());
    assert_eq!(h.tunnel_id(), Some(Uuid::parse_str(TUNNEL).unwrap()));
    assert!(
        edge.client_version()
            .unwrap()
            .starts_with("codemcp-cf-tunnel.v")
    );
    assert!(
        edge.client_features()
            .contains(&"allow_remote_config".to_owned())
    );

    // 503 before any valid configuration; the handler is not involved.
    let r = edge
        .request(MockRequest::post_json("mcp.example.com", "/mcp", "{}"))
        .await
        .unwrap();
    assert_eq!(r.status, 503);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);

    let config = CONFIG.replace("127.0.0.1:1", &format!("127.0.0.1:{origin_port}"));
    assert_eq!(edge.push_config(1, &config).await.unwrap(), (1, None));
    h.wait_configured(T).await.unwrap();
    assert_eq!(h.status().config_version, Some(1));
    let snap = h.routes_snapshot().unwrap();
    assert_eq!(snap.version, 1);
    assert_eq!(snap.routes.len(), 3);

    let body = r#"{"jsonrpc":"2.0"}"#;
    let r = edge
        .request(
            MockRequest::post_json("MCP.example.com:443", "/mcp?x=1", body)
                .header("Cf-Access-Jwt-Assertion", "jwt"),
        )
        .await
        .unwrap();
    assert_eq!(r.status, 201, "{r:?}");
    assert_eq!(r.header("x-test"), Some("yes"));
    assert_eq!(r.header("content-type"), Some("application/json"));
    assert_eq!(
        String::from_utf8(r.body.clone()).unwrap(),
        format!("{{\"echo\":{}}}", body.len())
    );
    {
        let last = seen.last.lock().unwrap();
        let (method, uri, got_body, headers, route) = last.as_ref().unwrap();
        assert_eq!(
            (method.as_str(), uri.as_str(), *route),
            ("POST", "/mcp?x=1", 0)
        );
        assert_eq!(got_body.as_slice(), body.as_bytes());
        let h = |n: &str| {
            headers
                .iter()
                .find(|(k, _)| k == n)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(h("host"), Some("MCP.example.com:443"));
        assert_eq!(h("cf-access-jwt-assertion"), Some("jwt"));
        assert_eq!(h("content-length"), Some(body.len().to_string().as_str()));
    }

    // Other hosts, other paths and status rules never reach the handler.
    let calls = seen.calls.load(Ordering::SeqCst);
    for (host, path, want) in [
        ("other.example.com", "/mcp", 404),
        ("mcp.example.com", "/other", 404),
        ("gone.example.com", "/mcp", 410),
        ("mcp.example.com", "/mcp/../mcp", 400),
        ("mcp.example.com", "/%2e%2e/mcp", 400),
    ] {
        let r = edge.request(MockRequest::get(host, path)).await.unwrap();
        assert_eq!(r.status, want, "{host}{path}");
    }
    assert_eq!(seen.calls.load(Ordering::SeqCst), calls);

    // The tunnel never dialled the origin the Dashboard named.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !accepted.load(Ordering::SeqCst),
        "the connector dialled a Dashboard origin"
    );

    h.shutdown().await;
    assert_eq!(h.status().state, TunnelState::Stopped);
    assert!(edge.unregistered());
    edge.shutdown();
}

#[tokio::test]
async fn invalid_and_stale_configs_keep_the_last_good_rules() {
    let edge = MockEdge::start(opts()).await;
    let (h, seen) = start_managed(&edge, Duration::ZERO).await;
    h.wait_ready(T).await.unwrap();
    assert_eq!(edge.push_config(5, CONFIG).await.unwrap(), (5, None));
    h.wait_configured(T).await.unwrap();

    let unsafe_cfg = r#"{"ingress":[{"hostname":"mcp.example.com","service":"ssh://localhost:22"},{"service":"http_status:404"}]}"#;
    let (v, err) = edge.push_config(6, unsafe_cfg).await.unwrap();
    assert_eq!(v, 5);
    assert!(err.unwrap().contains("rule 0"));
    assert_eq!(edge.push_config(6, "not json").await.unwrap().0, 5);
    // Stale and equal versions are no-ops.
    assert_eq!(
        edge.push_config(5, r#"{"ingress":[{"service":"http_status:500"}]}"#)
            .await
            .unwrap(),
        (5, None)
    );
    assert_eq!(
        edge.push_config(2, r#"{"ingress":[{"service":"http_status:500"}]}"#)
            .await
            .unwrap(),
        (5, None)
    );
    assert_eq!(h.status().configs_rejected, 2);
    assert_eq!(h.routes_snapshot().unwrap().version, 5);
    let r = edge
        .request(MockRequest::post_json("mcp.example.com", "/mcp", "{}"))
        .await
        .unwrap();
    assert_eq!(r.status, 201);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);

    // A newer valid configuration replaces the rules atomically.
    let next = r#"{"ingress":[{"hostname":"new.example.com","service":"https://x"},{"service":"http_status:404"}]}"#;
    assert_eq!(edge.push_config(9, next).await.unwrap(), (9, None));
    assert_eq!(
        edge.request(MockRequest::get("mcp.example.com", "/mcp"))
            .await
            .unwrap()
            .status,
        404
    );
    assert_eq!(
        edge.request(MockRequest::get("new.example.com", "/"))
            .await
            .unwrap()
            .status,
        201
    );
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn unsupported_and_malformed_streams_fail_closed() {
    let edge = MockEdge::start(opts()).await;
    let (h, seen) = start_managed(&edge, Duration::ZERO).await;
    h.wait_ready(T).await.unwrap();
    edge.push_config(1, CONFIG).await.unwrap();
    h.wait_configured(T).await.unwrap();

    let mut ws = MockRequest::get("mcp.example.com", "/mcp");
    ws.kind = "websocket".into();
    assert_eq!(edge.request(ws).await.unwrap().status, 501);
    let mut tcp = MockRequest::get("mcp.example.com", "/mcp");
    tcp.kind = "tcp".into();
    let r = edge.request(tcp).await.unwrap();
    assert!(r.error.is_some() && r.status == 0, "{r:?}");

    // Declared body larger than the limit.
    let big = MockRequest::get("mcp.example.com", "/mcp").header("Content-Length", "99999999");
    assert_eq!(
        edge.request(MockRequest {
            method: "POST".into(),
            ..big
        })
        .await
        .unwrap()
        .status,
        413
    );
    // Missing method / bad header name.
    let mut no_host = MockRequest::get("", "/mcp");
    no_host.host = String::new();
    assert_eq!(edge.request(no_host).await.unwrap().status, 400);
    assert_eq!(
        edge.request(MockRequest::get("mcp.example.com", "/mcp").header("Bad Name", "v"))
            .await
            .unwrap()
            .status,
        400
    );
    // Garbage after a valid preamble and a wrong version are refused without reaching the handler.
    let mut junk = Vec::new();
    junk.extend_from_slice(&[0x0A, 0x36, 0xCD, 0x12, 0xA1, 0x3E]);
    junk.extend_from_slice(b"01");
    junk.extend_from_slice(&[0xff; 64]);
    let r = edge.request_raw(junk).await.unwrap();
    assert!(r.error.is_some(), "{r:?}");
    let mut wrong_version = Vec::new();
    wrong_version.extend_from_slice(&[0x0A, 0x36, 0xCD, 0x12, 0xA1, 0x3E]);
    wrong_version.extend_from_slice(b"99");
    assert!(
        edge.request_raw(wrong_version)
            .await
            .unwrap()
            .error
            .is_some()
    );
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
    let s = h.status();
    assert!(
        s.rejected_unsupported >= 2 && s.rejected_malformed >= 4,
        "{s:?}"
    );

    // The connection survives all of that.
    assert_eq!(
        edge.request(MockRequest::post_json("mcp.example.com", "/mcp", "{}"))
            .await
            .unwrap()
            .status,
        201
    );
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn permanent_refusal_is_auth_failed_and_final() {
    let edge = MockEdge::start(MockEdgeOptions::new(
        "acct-tag",
        b"different-secret",
        Uuid::parse_str(TUNNEL).unwrap(),
    ))
    .await;
    let (h, _) = start_managed(&edge, Duration::ZERO).await;
    let err = h.wait_ready(T).await.unwrap_err();
    assert_eq!(err, WaitError::Ended("auth_failed"));
    let s = h.status();
    assert_eq!(s.state, TunnelState::AuthFailed);
    let msg = s.last_error.unwrap();
    assert!(msg.contains("permanently refused") && !msg.contains("different-secret"));
    assert_eq!(edge.registrations(), 0);
    h.wait().await;
    edge.shutdown();
}

#[tokio::test]
async fn transient_refusal_retries_with_backoff() {
    let mut o = opts();
    o.reject = Some(("try later".to_owned(), true));
    let edge = MockEdge::start(o).await;
    let (h, _) = start_managed(&edge, Duration::ZERO).await;
    let mut rx = h.subscribe();
    tokio::time::timeout(T, rx.wait_for(|s| s.consecutive_failures >= 2))
        .await
        .unwrap()
        .unwrap();
    let s = h.status();
    assert!(
        matches!(s.state, TunnelState::Retrying | TunnelState::Connecting),
        "{s:?}"
    );
    assert!(s.last_error.unwrap().contains("refused registration"));
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn reconnects_after_the_edge_drops_the_connection_and_keeps_rules() {
    let edge = MockEdge::start(opts()).await;
    let (h, _) = start_managed(&edge, Duration::ZERO).await;
    h.wait_ready(T).await.unwrap();
    edge.push_config(3, CONFIG).await.unwrap();
    h.wait_configured(T).await.unwrap();
    assert_eq!(edge.registrations(), 1);

    edge.drop_connection();
    let mut rx = h.subscribe();
    tokio::time::timeout(T, rx.wait_for(|s| s.state == TunnelState::Retrying))
        .await
        .unwrap()
        .unwrap();
    assert!(edge.wait_registrations(2, T).await);
    h.wait_configured(T).await.unwrap();
    assert!(h.status().sessions >= 2);
    assert_eq!(h.status().config_version, Some(3));
    // Requests work on the new connection with the retained rules.
    assert_eq!(
        edge.request(MockRequest::post_json("mcp.example.com", "/mcp", "{}"))
            .await
            .unwrap()
            .status,
        201
    );
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn abandoned_requests_cancel_the_handler() {
    let edge = MockEdge::start(opts()).await;
    let (h, seen) = start_managed(&edge, Duration::from_secs(30)).await;
    h.wait_ready(T).await.unwrap();
    edge.push_config(1, CONFIG).await.unwrap();
    h.wait_configured(T).await.unwrap();
    edge.request_and_abandon(MockRequest::post_json("mcp.example.com", "/mcp", "{}"))
        .await
        .unwrap();
    tokio::time::timeout(T, async {
        while !seen.cancelled.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("handler was not cancelled");
    assert!(h.status().abandoned >= 1);
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn shutdown_while_connecting_returns_promptly() {
    // Nothing listens on this UDP port, so the handshake would hang until its timeout.
    let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let edge = MockEdge::start(opts()).await;
    let mut ov = edge.edge_override();
    ov.addrs = vec![sock.local_addr().unwrap()];
    let mut cfg = TunnelConfig::managed(token());
    cfg.edge = Some(ov);
    cfg.handshake_timeout = Duration::from_secs(30);
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.status().state, TunnelState::Connecting);
    let t = std::time::Instant::now();
    h.shutdown().await;
    h.shutdown().await;
    assert!(t.elapsed() < Duration::from_secs(3));
    assert_eq!(h.status().state, TunnelState::Stopped);
    edge.shutdown();
}

#[tokio::test]
async fn shutdown_during_edge_discovery_returns_promptly() {
    let mut cfg = TunnelConfig::managed(token());
    cfg.discovery_stalls = true;
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(h.status().state, TunnelState::Connecting);
    tokio::time::timeout(Duration::from_secs(1), h.shutdown())
        .await
        .expect("shutdown must not wait for discovery");
    assert_eq!(h.status().state, TunnelState::Stopped);
}

#[tokio::test]
async fn unreachable_edge_never_claims_readiness() {
    let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let edge = MockEdge::start(opts()).await;
    let mut ov = edge.edge_override();
    ov.addrs = vec![sock.local_addr().unwrap()];
    let mut cfg = TunnelConfig::managed(token());
    cfg.edge = Some(ov);
    cfg.handshake_timeout = Duration::from_millis(300);
    cfg.backoff_base = Duration::from_millis(50);
    cfg.backoff_max = Duration::from_millis(100);
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.wait_ready(Duration::from_secs(2)).await.unwrap_err(),
        WaitError::Timeout
    );
    let s = h.status();
    assert!(matches!(
        s.state,
        TunnelState::Retrying | TunnelState::Connecting
    ));
    assert!(s.last_error.unwrap().contains("handshake"));
    h.shutdown().await;
    edge.shutdown();
}

#[tokio::test]
async fn wrong_roots_fail_tls_without_registering() {
    let edge = MockEdge::start(opts()).await;
    let other = MockEdge::start(opts()).await;
    let mut ov = edge.edge_override();
    ov.roots_pem = other.edge_override().roots_pem;
    let mut cfg = TunnelConfig::managed(token());
    cfg.edge = Some(ov);
    cfg.backoff_base = Duration::from_millis(50);
    cfg.backoff_max = Duration::from_millis(100);
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await
    .unwrap();
    assert!(h.wait_ready(Duration::from_secs(2)).await.is_err());
    assert_eq!(edge.registrations(), 0);
    assert!(h.status().last_error.unwrap().contains("handshake failed"));
    h.shutdown().await;
    edge.shutdown();
    other.shutdown();
}

#[tokio::test]
async fn invalid_token_is_refused_before_any_network_use() {
    let cfg = TunnelConfig::managed(SecretString::new("definitely not a token"));
    let err = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await;
    let msg = format!("{}", err.err().unwrap());
    assert!(msg.contains("token") && !msg.contains("definitely"));
}

/// Minimal fake of the Quick Tunnel API.
async fn fake_quick_api(
    hostname: &str,
    tunnel: &str,
    account: &str,
    secret: &[u8],
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let e = base64::engine::general_purpose::STANDARD;
    let body = format!(
        r#"{{"success":true,"result":{{"id":"{tunnel}","hostname":"{hostname}","account_tag":"{account}","secret":"{}"}},"errors":[]}}"#,
        e.encode(secret)
    );
    let t = tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
    });
    (url, t)
}

#[tokio::test]
async fn quick_tunnel_serves_everything_in_memory_and_stops_cleanly() {
    let quick_id = "11111111-2222-3333-4444-555555555555";
    let mut o = MockEdgeOptions::new(
        "quick-acct",
        b"quick-secret",
        Uuid::parse_str(quick_id).unwrap(),
    );
    o.remotely_managed = false;
    let edge = MockEdge::start(o).await;
    let (api, api_task) = fake_quick_api(
        "calm-fox-1.trycloudflare.com",
        quick_id,
        "quick-acct",
        b"quick-secret",
    )
    .await;
    let seen = Arc::new(Seen::default());
    let mut cfg = TunnelConfig::quick();
    cfg.quick_service = Some(api);
    cfg.edge = Some(edge.edge_override());
    let h = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::clone(&seen),
            delay: Duration::ZERO,
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.quick().unwrap().url,
        "https://calm-fox-1.trycloudflare.com"
    );
    assert_eq!(h.tunnel_id(), None);
    h.wait_configured(T).await.unwrap();
    assert_eq!(h.status().state, TunnelState::Ready);
    let r = edge
        .request(MockRequest::post_json(
            "calm-fox-1.trycloudflare.com",
            "/mcp",
            "{}",
        ))
        .await
        .unwrap();
    assert_eq!(r.status, 201);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    // Non-managed tunnels push informational local configuration.
    tokio::time::timeout(T, async {
        while edge.local_config().is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    h.shutdown().await;
    assert!(edge.unregistered());
    api_task.abort();
    edge.shutdown();
}

#[tokio::test]
async fn quick_provisioning_rejects_untrusted_hostnames() {
    let (api, task) = fake_quick_api("evil.example.com", TUNNEL, "a", b"s").await;
    let mut cfg = TunnelConfig::quick();
    cfg.quick_service = Some(api);
    let err = TunnelClient::connect(
        cfg,
        Arc::new(Echo {
            seen: Arc::default(),
            delay: Duration::ZERO,
        }),
    )
    .await;
    assert!(format!("{}", err.err().unwrap()).contains("untrusted hostname"));
    task.abort();
}

#[test]
fn crate_has_no_process_spawning_and_no_listeners() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "rs")
            || path.file_name().is_some_and(|n| n == "mock_edge.rs")
        {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        // Strip test modules and comments before scanning.
        let code = text.split("#[cfg(test)]").next().unwrap();
        for banned in [
            "process::Command",
            "tokio::process",
            "TcpListener",
            "UnixListener",
            "TcpStream::connect",
        ] {
            let hits: Vec<_> = code
                .lines()
                .filter(|l| !l.trim_start().starts_with("//") && l.contains(banned))
                .collect();
            assert!(
                hits.is_empty(),
                "{} uses {banned}: {hits:?}",
                path.display()
            );
        }
    }
}
