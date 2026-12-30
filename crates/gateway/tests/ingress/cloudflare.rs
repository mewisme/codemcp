//! Cloudflare ingress through the embedded connector. Requests arrive in memory from a MOCK Edge (see
//! `codemcp_cf_tunnel::mock_edge`: self-consistency, not evidence of compatibility with the real Edge); the gateway
//! authenticates every request itself, scopes it and hands it to the same dispatcher. The live Quick Tunnel test
//! runs only with CODEMCP_LIVE_QUICK_TUNNEL=1.
#![allow(missing_docs)]

use crate::common::*;
use base64::Engine;
use codemcp_cf_tunnel::mock_edge::{MockEdge, MockEdgeOptions, MockRequest};
use codemcp_cloudflare::{Jwk, JwksSource};
use codemcp_gateway::cloudflare::CloudflareSeams;
use codemcp_gateway::redial::Redial;
use codemcp_gateway::run::StartOptions;
use codemcp_protocol::Category;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::traits::PublicKeyParts;
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

const TEAM: &str = "acme.cloudflareaccess.com";
const AUD: &str = "aud-xyz";
const HOST: &str = "mcp.example.com";

fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..=c.len() {
            out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

struct Keys {
    enc: EncodingKey,
    jwk: Jwk,
}
struct Static(Jwk);
impl JwksSource for Static {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        let k = self.0.clone();
        Box::pin(async move { Ok(vec![k]) })
    }
}

fn keys() -> &'static Keys {
    static K: std::sync::OnceLock<Keys> = std::sync::OnceLock::new();
    K.get_or_init(|| {
        let key = RsaPrivateKey::new(&mut rand08::thread_rng(), 2048).unwrap();
        let pem = key.to_pkcs1_pem(rsa::pkcs8::LineEnding::LF).unwrap();
        let p = RsaPublicKey::from(&key);
        Keys {
            enc: EncodingKey::from_rsa_pem(pem.as_bytes()).unwrap(),
            jwk: Jwk {
                kid: "k1".into(),
                kty: "RSA".into(),
                n: b64(&p.n().to_bytes_be()),
                e: b64(&p.e().to_bytes_be()),
            },
        }
    })
}

fn token(over: Value) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut c = json!({"iss": format!("https://{TEAM}"), "aud": [AUD], "sub": "u1", "email": "alice@example.com", "nbf": now - 5, "exp": now + 300});
    for (k, v) in over.as_object().unwrap() {
        c[k] = v.clone();
    }
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some("k1".into());
    encode(&h, &c, &keys().enc).unwrap()
}

fn echo() -> Responder {
    Arc::new(|e| {
        Some(Ok(
            json!({"content": [{"type": "text", "text": "ok"}], "structuredContent": {"caller": e.payload["callerId"], "tool": e.payload["tool"]}}),
        ))
    })
}

const TUNNEL_ID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CONNECTOR_SECRET: &[u8] = b"connector-secret";
const LIVE: Duration = Duration::from_secs(20);

/// A connector token for the mock Edge. It authenticates the connector only.
fn connector_token() -> String {
    let e = base64::engine::general_purpose::STANDARD;
    e.encode(format!(
        r#"{{"a":"acct","s":"{}","t":"{TUNNEL_ID}"}}"#,
        e.encode(CONNECTOR_SECRET)
    ))
}

fn edge_options() -> MockEdgeOptions {
    MockEdgeOptions::new("acct", CONNECTOR_SECRET, TUNNEL_ID.parse().unwrap())
}

/// Dashboard rules that send every host to the tunnel's handler, so the gateway's own host policy is what is tested.
const ANY_HOST: &str = r#"{"ingress":[{"service":"http://localhost:1"}]}"#;

async fn start_gateway(
    dir: &std::path::Path,
    edge: &MockEdge,
    quick_api: Option<String>,
) -> codemcp_gateway::run::Running {
    let o = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(edge.edge_override()),
            quick_service: quick_api,
            jwks: Some(Arc::new(|| Box::new(Static(keys().jwk.clone())))),
            ready_wait: Some(Duration::from_secs(10)),
        },
        ..StartOptions::default()
    };
    start_with(cfg(dir), o).await.unwrap()
}

struct Resp {
    status: u16,
    body: Vec<u8>,
}

impl Resp {
    fn status(&self) -> u16 {
        self.status
    }
    async fn json(self) -> Result<Value, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }
}

async fn send(edge: &MockEdge, req: MockRequest) -> Resp {
    let r = edge.request(req).await.unwrap();
    Resp {
        status: r.status,
        body: r.body,
    }
}

async fn rpc(
    edge: &MockEdge,
    host: &str,
    headers: &[(&str, String)],
    method: &str,
    params: Value,
) -> Resp {
    let mut params = params;
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let mut r = MockRequest::post_json(host, "/mcp", &body)
        .header("mcp-method", method)
        .header("mcp-protocol-version", "2026-07-28");
    if let Some(name) = params["name"].as_str() {
        r = r.header("mcp-name", name);
    }
    for (k, v) in headers {
        r = r.header(k, v);
    }
    send(edge, r).await
}

fn named_params(over: Value) -> Value {
    let mut p = json!({"token": connector_token(), "hostname": HOST, "teamDomain": TEAM, "audience": AUD, "allowed": ["alice@example.com"], "allowedOrigins": ["https://chat.example.com"]});
    for (k, v) in over.as_object().unwrap() {
        if v.is_null() {
            p.as_object_mut().unwrap().remove(k);
        } else {
            p[k] = v.clone();
        }
    }
    p
}

async fn named_tunnel(
    dir: &std::path::Path,
    scopes: Vec<Category>,
) -> (codemcp_gateway::run::Running, MockEdge, Client) {
    named_tunnel_with(dir, scopes, echo()).await
}

async fn named_tunnel_with(
    dir: &std::path::Path,
    scopes: Vec<Category>,
    responder: Responder,
) -> (codemcp_gateway::run::Running, MockEdge, Client) {
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway(dir, &edge, None).await;
    let w = Client::connect(dir, "wa", responder).await;
    w.register("/proj/a").await;
    w.activate().await;
    let scopes: Vec<&str> = scopes.iter().map(|c| c.as_str()).collect();
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"scopes": scopes})),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(
        edge.wait_registrations(1, LIVE).await,
        "connector never registered"
    );
    assert_eq!(edge.push_config(1, ANY_HOST).await.unwrap(), (1, None));
    wait_named_ready(&w).await;
    (g, edge, w)
}

async fn wait_named_ready(w: &Client) {
    for _ in 0..200 {
        let s = w
            .request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
        if s["named"]["state"] == "ready" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("named tunnel never became ready");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_tunnel_requires_a_valid_authorized_access_assertion() {
    let dir = temp_state_dir("cf-named");
    let (g, edge, w) = named_tunnel(&dir, vec![Category::Read]).await;
    let call = json!({"name": "workspace_info", "arguments": {}});
    let hdr = |t: String| vec![("cf-access-jwt-assertion", t)];

    // The connector token authenticated the connector; it grants callers nothing.
    assert_eq!(
        rpc(&edge, HOST, &[], "tools/call", call.clone())
            .await
            .status(),
        401,
        "no assertion"
    );
    assert_eq!(
        rpc(
            &edge,
            HOST,
            &hdr(token(json!({"aud": ["other"]}))),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        401,
        "wrong audience"
    );
    assert_eq!(
        rpc(
            &edge,
            HOST,
            &hdr(token(json!({"iss": "https://evil.cloudflareaccess.com"}))),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        401,
        "wrong issuer"
    );
    assert_eq!(
        rpc(
            &edge,
            HOST,
            &hdr(token(json!({"exp": 1}))),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        401,
        "expired"
    );
    assert_eq!(
        rpc(
            &edge,
            HOST,
            &hdr("a.b.c".into()),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        401,
        "garbage"
    );
    assert_eq!(
        rpc(
            &edge,
            HOST,
            &hdr(token(json!({"email": "mallory@example.com", "sub": "m"}))),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        403,
        "valid but not allow-listed"
    );
    assert_eq!(
        w.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
        0,
        "nothing reached the workspace"
    );

    let ok = rpc(&edge, HOST, &hdr(token(json!({}))), "tools/call", call).await;
    assert_eq!(ok.status(), 200);
    let body: Value = ok.json().await.unwrap();
    assert_eq!(
        body["result"]["structuredContent"]["caller"], "access:alice_example.com",
        "principal comes from the verified assertion (id-safe form)"
    );
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_named_tunnel_or_changing_its_rules_ends_session_approvals() {
    let allow: Responder = Arc::new(|e| {
        Some(Ok(match e.method.as_deref() {
            Some("ui.approve") => {
                json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowSession"})
            }
            _ => json!({"content": [], "structuredContent": {}}),
        }))
    });
    let dir = temp_state_dir("cf-access-end");
    let (g, edge, w) = named_tunnel_with(&dir, vec![Category::Write], allow).await;
    let headers = [("cf-access-jwt-assertion", token(json!({})))];
    let configure = |over: Value| w.request("tunnel.cloudflare.configure", named_params(over));
    let write = || async {
        let args = json!({"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}});
        let r = rpc(&edge, HOST, &headers, "tools/call", args).await;
        assert_eq!(r.status(), 200);
        assert_eq!(g.hub.grants.len(), 1);
    };
    write().await;
    // The same rules again: a reconnect.
    let r = configure(json!({"scopes": ["write"]})).await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(g.hub.grants.len(), 1);
    let r = configure(json!({"scopes": ["write"], "allowed": ["bob@example.com"]})).await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(g.hub.grants.len(), 0, "other rules");

    let r = configure(json!({"scopes": ["write"]})).await;
    assert!(r.error.is_none(), "{r:?}");
    edge.push_config(1, ANY_HOST).await.unwrap();
    wait_named_ready(&w).await;
    write().await;
    w.request("tunnel.cloudflare.stop", json!({"mode": "named"}))
        .await;
    assert_eq!(g.hub.grants.len(), 0, "stopped");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_and_origin_must_match_the_tunnel() {
    let dir = temp_state_dir("cf-host");
    let (g, edge, _w) = named_tunnel(&dir, vec![Category::Read]).await;
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let call = json!({"name": "workspace_info", "arguments": {}});
    assert_eq!(
        rpc(&edge, "evil.example.net", &auth, "tools/call", call.clone())
            .await
            .status(),
        403,
        "foreign Host"
    );
    assert_eq!(
        rpc(&edge, "127.0.0.1:1234", &auth, "tools/call", call.clone())
            .await
            .status(),
        403,
        "direct local Host"
    );
    assert_eq!(
        rpc(
            &edge,
            &HOST.to_uppercase(),
            &auth,
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        200,
        "host compare is case-insensitive"
    );
    let mut with_origin = auth.clone();
    with_origin.push(("origin", "https://evil.example.net".into()));
    assert_eq!(
        rpc(&edge, HOST, &with_origin, "tools/call", call.clone())
            .await
            .status(),
        403
    );
    let mut ok_origin = auth.clone();
    ok_origin.push(("origin", "https://chat.example.com".into()));
    assert_eq!(
        rpc(&edge, HOST, &ok_origin, "tools/call", call.clone())
            .await
            .status(),
        200,
        "allow-listed browser origin"
    );
    assert_eq!(
        send(&edge, MockRequest::get(HOST, "/mcp")).await.status(),
        405
    );
    // OAuth and discovery routes are not part of an Access route.
    for path in [
        "/.well-known/oauth-protected-resource",
        "/authorize",
        "/token",
        "/register",
    ] {
        assert_eq!(
            send(&edge, MockRequest::get(HOST, path)).await.status(),
            404,
            "{path}"
        );
    }
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scopes_apply_independently_of_tunnel_access() {
    let dir = temp_state_dir("cf-scopes");
    // An authenticated caller scoped to read only.
    let (g, edge, w) = named_tunnel(&dir, vec![Category::Read]).await;
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let list: Value = rpc(&edge, HOST, &auth, "tools/list", json!({}))
        .await
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"read_file") && !names.contains(&"write_file"),
        "{names:?}"
    );
    let denied: Value = rpc(
        &edge,
        HOST,
        &auth,
        "tools/call",
        json!({"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}}),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "Forbidden"
    );
    assert_eq!(w.exec_seen.load(std::sync::atomic::Ordering::Relaxed), 0);
    g.shutdown().await;
    edge.shutdown();
}

/// Minimal fake of the public Quick Tunnel API.
async fn fake_quick_api(hostname: &str) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let e = base64::engine::general_purpose::STANDARD;
    let body = format!(
        r#"{{"success":true,"result":{{"id":"{TUNNEL_ID}","hostname":"{hostname}","account_tag":"acct","secret":"{}"}},"errors":[]}}"#,
        e.encode(CONNECTOR_SECRET)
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quick_tunnel_needs_the_bearer_token_and_its_assigned_host() {
    let dir = temp_state_dir("cf-quick");
    let host = "quiet-fake-tunnel.trycloudflare.com";
    let mut o = edge_options();
    o.remotely_managed = false;
    let edge = MockEdge::start(o).await;
    let (api, api_task) = fake_quick_api(host).await;
    let g = start_gateway(&dir, &edge, Some(api)).await;
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/p").await;
    w.activate().await;
    let started = w
        .request(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
        )
        .await;
    assert!(started.error.is_none(), "{started:?}");
    let token = started.payload["quick"]["token"]
        .as_str()
        .expect("token is returned once")
        .to_owned();
    assert_eq!(started.payload["quick"]["url"], format!("https://{host}"));
    let st = w
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert!(
        st["quick"].get("token").is_none(),
        "status never carries the token"
    );
    assert!(!st.to_string().contains(&token));
    let bearer = |t: &str| vec![("authorization", format!("Bearer {t}"))];
    let call = json!({"name": "workspace_info", "arguments": {}});
    assert_eq!(
        rpc(&edge, host, &[], "tools/call", call.clone())
            .await
            .status(),
        401,
        "knowing the URL alone is not enough"
    );
    assert_eq!(
        rpc(&edge, host, &bearer("wrong"), "tools/call", call.clone())
            .await
            .status(),
        401
    );
    assert_eq!(
        rpc(
            &edge,
            "evil.example.com",
            &bearer(&token),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        403
    );
    assert_eq!(
        rpc(
            &edge,
            "other-name.trycloudflare.com",
            &bearer(&token),
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        403,
        "only the assigned name is served"
    );
    let ok = rpc(&edge, host, &bearer(&token), "tools/call", call).await;
    assert_eq!(ok.status(), 200);
    assert_eq!(
        ok.json().await.unwrap()["result"]["structuredContent"]["caller"],
        "quick-tunnel"
    );
    // Its client is reported for a changed tool list while the tunnel is up.
    let mode = |m: &str| w.request("mcp.configure", json!({"mode": m}));
    mode("direct").await;
    let listed = rpc(&edge, host, &bearer(&token), "tools/list", json!({})).await;
    assert_eq!(listed.status(), 200);
    let clients = mode("code").await.payload["clients"].clone();
    assert_eq!(clients[0]["label"], "Cloudflare Quick Tunnel", "{clients}");
    let clients = mode("direct").await.payload["clients"].clone();
    assert_eq!(clients, json!([]));
    // The per-run token has every scope: the workspace policy decides, not the route.
    let denied: Value = rpc(
        &edge,
        host,
        &bearer(&token),
        "tools/call",
        json!({"name": "run_command", "arguments": {"command": "echo hi"}}),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "ApprovalDenied"
    );
    // Stopping ends the tunnel.
    let stopped = w
        .request("tunnel.cloudflare.stop", json!({"mode": "quick"}))
        .await;
    assert_eq!(stopped.payload["quick"], json!({"configured": false}));
    assert!(edge.unregistered());
    g.shutdown().await;
    api_task.abort();
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ipc_refuses_unsafe_cloudflare_configuration_and_reports_sanitized_status() {
    let dir = temp_state_dir("cf-ipc");
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway(&dir, &edge, None).await;
    let a = Client::connect(&dir, "wa", echo()).await;
    for (name, bad) in [
        ("no allowed callers", named_params(json!({"allowed": []}))),
        (
            "hostname with scheme",
            named_params(json!({"hostname": "https://mcp.example.com"})),
        ),
        (
            "hostname with port",
            named_params(json!({"hostname": "mcp.example.com:443"})),
        ),
        (
            "wrong team domain",
            named_params(json!({"teamDomain": "evil.com"})),
        ),
        ("no audience", named_params(json!({"audience": null}))),
        ("unknown scope", named_params(json!({"scopes": ["root"]}))),
        (
            "unknown auth mode",
            named_params(json!({"authMode": "none"})),
        ),
        (
            "malformed connector token",
            named_params(json!({"token": "TUNNEL-TOKEN-SECRET"})),
        ),
    ] {
        let r = a.request("tunnel.cloudflare.configure", bad).await;
        assert!(r.error.is_some(), "{name} must be refused");
        assert!(
            !serde_json::to_string(&r.error)
                .unwrap()
                .contains("TUNNEL-TOKEN-SECRET"),
            "{name}: error leaks the token"
        );
    }
    let quick = a.request("tunnel.cloudflare.quick.start", json!({})).await;
    assert!(
        quick.error.is_some(),
        "Quick Tunnel needs explicit acknowledgement"
    );
    let st = a
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert_eq!(
        st,
        json!({"named": {"configured": false}, "quick": {"configured": false}, "oauthQuick": {"configured": false}})
    );
    assert_eq!(
        edge.registrations(),
        0,
        "nothing connected for refused configurations"
    );
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn legacy_binary_and_origin_port_settings_are_ignored() {
    let dir = temp_state_dir("cf-legacy");
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway(&dir, &edge, None).await;
    let a = Client::connect(&dir, "wa", echo()).await;
    let r = a
        .request(
            "tunnel.cloudflare.configure",
            named_params(
                json!({"binary": "C:/nope/cloudflared.exe", "sha256": "zz", "originPort": 8788}),
            ),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(edge.wait_registrations(1, LIVE).await);
    assert!(!r.payload.to_string().contains("8788"));
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_status_tells_edge_registration_from_route_readiness() {
    let dir = temp_state_dir("cf-status");
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway(&dir, &edge, None).await;
    let a = Client::connect(&dir, "wa", echo()).await;
    let r = a
        .request("tunnel.cloudflare.configure", named_params(json!({})))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let s = a
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert_eq!(s["named"]["state"], "waiting_for_remote_config", "{s}");
    assert_eq!(s["named"]["routesReady"], false);
    assert_eq!(s["named"]["edgeLocation"], "TST");
    assert!(!s.to_string().contains(&connector_token()));
    // Edge-registered but no routes: requests are answered 503 before the handler is involved.
    assert_eq!(
        send(&edge, MockRequest::get(HOST, "/mcp")).await.status(),
        503
    );
    edge.push_config(2, ANY_HOST).await.unwrap();
    wait_named_ready(&a).await;
    let s = a
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert_eq!(s["named"]["routesReady"], true);
    assert_eq!(s["named"]["configVersion"], 2);
    assert_eq!(s["named"]["routes"][0]["service"], "in-memory");
    // Stop: unregistered, nothing configured.
    let stopped = a
        .request("tunnel.cloudflare.stop", json!({"mode": "named"}))
        .await;
    assert_eq!(stopped.payload["named"], json!({"configured": false}));
    assert!(edge.unregistered());
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_replacement_keeps_the_running_tunnel_and_a_good_one_replaces_it() {
    let dir = temp_state_dir("cf-replace");
    let (g, edge, w) = named_tunnel(&dir, vec![Category::Read]).await;
    // A replacement the Edge refuses for good is an error and the old connector keeps serving.
    let wrong = base64::engine::general_purpose::STANDARD.encode(format!(
        r#"{{"a":"acct","s":"{}","t":"{TUNNEL_ID}"}}"#,
        base64::engine::general_purpose::STANDARD.encode(b"revoked-secret")
    ));
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"token": wrong})),
        )
        .await;
    assert!(r.error.is_some(), "{r:?}");
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let call = json!({"name": "workspace_info", "arguments": {}});
    assert_eq!(
        rpc(&edge, HOST, &auth, "tools/call", call.clone())
            .await
            .status(),
        200,
        "old tunnel still serves"
    );
    // A good replacement registers a second connector, then the first one is retired.
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"scopes": ["read"]})),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(edge.wait_registrations(2, LIVE).await);
    // The first connector is retired, and the new one serves.
    eventually(|| edge.unregistered(), "the first connector to unregister").await;
    // Like the real Edge, the mock sends the replacement its configuration; it has none until then.
    assert_eq!(edge.push_config(1, ANY_HOST).await.unwrap(), (1, None));
    wait_named_ready(&w).await;
    assert_eq!(
        rpc(&edge, HOST, &auth, "tools/call", call).await.status(),
        200
    );
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_control_never_widens_what_a_tunnel_may_call() {
    let dir = temp_state_dir("cf-fullcontrol");
    // A read-only Named Tunnel caller.
    let (g, edge, w) = named_tunnel(&dir, vec![Category::Read]).await;
    let set = w
        .request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert_eq!(set.payload["mode"], "full_control", "{set:?}");
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let tools: Value = rpc(&edge, HOST, &auth, "tools/list", json!({}))
        .await
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(
        !names.contains(&"run_command") && !names.contains(&"write_file"),
        "{names:?}"
    );
    for (tool, args) in [
        ("run_command", json!({"command": "echo hi"})),
        ("write_file", json!({"path": "a.txt", "content": "x"})),
        ("browser_open", json!({"url": "https://example.com/"})),
    ] {
        let r: Value = rpc(
            &edge,
            HOST,
            &auth,
            "tools/call",
            json!({"name": tool, "arguments": args}),
        )
        .await
        .json()
        .await
        .unwrap();
        assert_eq!(
            r["result"]["structuredContent"]["error"]["code"], "Forbidden",
            "{tool}: Full Control does not widen the scopes of the connection: {r}"
        );
    }
    assert_eq!(
        w.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
        0,
        "nothing reached the workspace"
    );
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tunnels_open_no_listener_and_no_process() {
    // With local HTTP off, an active Named and Quick tunnel leave the gateway with no TCP listener of its own.
    let dir = temp_state_dir("cf-nolisten");
    let mut o = edge_options();
    o.remotely_managed = true;
    let edge = MockEdge::start(o).await;
    let mut c = cfg(&dir);
    c.local_http_enabled = false;
    let so = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(edge.edge_override()),
            jwks: Some(Arc::new(|| Box::new(Static(keys().jwk.clone())))),
            ..CloudflareSeams::default()
        },
        ..StartOptions::default()
    };
    let g = start_with(c, so).await.unwrap();
    let a = Client::connect(&dir, "wa", echo()).await;
    let r = a
        .request("tunnel.cloudflare.configure", named_params(json!({})))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(edge.wait_registrations(1, LIVE).await);
    assert!(!dir.join("mcp-endpoint.json").exists());
    assert!(g.local_http.url().is_none());
    // The state directory holds no origin descriptor; the connector reached the Edge purely outbound.
    let st = a
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert!(!st.to_string().contains("originPort"));
    g.shutdown().await;
    edge.shutdown();
}

/// Real Quick Tunnel through Cloudflare's Edge. Opt-in: needs network and creates a short-lived, bearer-protected,
/// read-only public URL.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_quick_tunnel_end_to_end() {
    if std::env::var("CODEMCP_LIVE_QUICK_TUNNEL").as_deref() != Ok("1") {
        eprintln!(
            "SKIPPED: set CODEMCP_LIVE_QUICK_TUNNEL=1 to run the live Quick Tunnel test against Cloudflare"
        );
        return;
    }
    let dir = temp_state_dir("cf-live");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/proj/live").await;
    w.activate().await;
    let started = w
        .request(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
        )
        .await;
    assert!(started.error.is_none(), "{started:?}");
    let token = started.payload["quick"]["token"]
        .as_str()
        .expect("quick token returned once")
        .to_owned();
    let url = started.payload["quick"]["url"]
        .as_str()
        .expect("quick url")
        .to_owned();
    assert!(
        url.starts_with("https://") && url.ends_with(".trycloudflare.com"),
        "no tunnel URL: {url}"
    );
    let client = reqwest::Client::new();
    let mut ok = None;
    let mut last_line: Option<String> = None;
    for _ in 0..60 {
        let r = client.post(format!("{url}/mcp")).bearer_auth(&token).header("content-type", "application/json").header("mcp-method", "tools/call").header("mcp-protocol-version", "2026-07-28").header("mcp-name", "workspace_info")
            .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "workspace_info", "arguments": {}, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}).to_string()).send().await;
        if let Ok(r) = r
            && r.status() == 200
        {
            ok = Some(r.json::<Value>().await.unwrap());
            break;
        }
        let st = w
            .request("tunnel.cloudflare.status", json!({}))
            .await
            .payload["quick"]
            .clone();
        let line = format!(
            "live quick: state={} location={} failures={} lastError={}",
            st["state"], st["edgeLocation"], st["consecutiveFailures"], st["lastError"]
        );
        if last_line.as_deref() != Some(line.as_str()) {
            eprintln!("{line}");
            last_line = Some(line);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    let ok = ok.expect("tool call through the real tunnel");
    assert_eq!(ok["result"]["structuredContent"]["caller"], "quick-tunnel");
    let denied = client
        .post(format!("{url}/mcp"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 401);
    w.request("tunnel.cloudflare.stop", json!({"mode": "quick"}))
        .await;
    assert_eq!(
        w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload["quick"],
        json!({"configured": false})
    );
    g.shutdown().await;
}

/// A gateway whose tunnels are redialed at `step_ms` per step instead of 10 s.
async fn start_gateway_redialing(
    dir: &std::path::Path,
    edge: &MockEdge,
    step_ms: u64,
) -> codemcp_gateway::run::Running {
    let mut c = cfg(dir);
    c.tunnel_redial = Redial {
        step: Duration::from_millis(step_ms),
        cap: Duration::from_secs(10),
        stable: Duration::from_secs(30),
    };
    let o = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(edge.edge_override()),
            quick_service: None,
            jwks: Some(Arc::new(|| Box::new(Static(keys().jwk.clone())))),
            ready_wait: Some(Duration::from_secs(10)),
        },
        ..StartOptions::default()
    };
    start_with(c, o).await.unwrap()
}

async fn named_status(w: &Client) -> Value {
    w.request("tunnel.cloudflare.status", json!({}))
        .await
        .payload["named"]
        .clone()
}

async fn wait_named(w: &Client, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..400 {
        let s = named_status(w).await;
        if ok(&s) {
            return s;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("named tunnel never {what}: {}", named_status(w).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_named_tunnel_the_edge_refused_for_good_is_connected_again_without_a_reconnect() {
    let dir = temp_state_dir("cf-redial");
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway_redialing(&dir, &edge, 100).await;
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/proj/a").await;
    w.activate().await;
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"scopes": ["read"]})),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(edge.wait_registrations(1, LIVE).await);
    assert_eq!(edge.push_config(1, ANY_HOST).await.unwrap(), (1, None));
    wait_named_ready(&w).await;

    // The Edge stops accepting the credentials and drops the connector: the client gives up for good.
    edge.set_revoked(true);
    edge.drop_connection();
    // The watcher notices the end within a poll and then announces when it will connect again.
    let s = wait_named(&w, "showed a pending redial", |s| {
        s["state"] == "auth_failed" && s["nextRetryMs"].is_u64()
    })
    .await;
    assert!(!s.to_string().contains(&connector_token()));
    wait_named(&w, "was redialed twice", |s| {
        s["restarts"].as_u64().unwrap_or(0) >= 2
    })
    .await;

    // The Edge accepts the same credentials again; nobody presses Reconnect.
    edge.set_revoked(false);
    assert!(
        edge.wait_registrations(2, LIVE).await,
        "never registered again"
    );
    assert_eq!(edge.push_config(1, ANY_HOST).await.unwrap(), (1, None));
    wait_named_ready(&w).await;
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_named_tunnel_while_a_redial_is_pending_is_never_undone() {
    let dir = temp_state_dir("cf-redial-stop");
    let edge = MockEdge::start(edge_options()).await;
    let g = start_gateway_redialing(&dir, &edge, 150).await;
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/proj/a").await;
    w.activate().await;
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"scopes": ["read"]})),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(edge.wait_registrations(1, LIVE).await);
    edge.set_revoked(true);
    edge.drop_connection();
    wait_named(&w, "was refused", |s| s["state"] == "auth_failed").await;

    w.request("tunnel.cloudflare.stop", json!({"mode": "named"}))
        .await;
    edge.set_revoked(false);
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(edge.registrations(), 1, "a stopped tunnel is not redialed");
    assert_eq!(named_status(&w).await, json!({"configured": false}));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn status_tells_access_configurations_apart_and_an_unchanged_push_keeps_the_connector() {
    let dir = temp_state_dir("cf-digest");
    let (g, edge, w) = named_tunnel(&dir, vec![Category::Read]).await;
    let digest = |s: &Value| {
        let d = s["named"]["detail"]["configDigest"].as_str().unwrap();
        assert_eq!(d.len(), 64, "{s}");
        d.to_owned()
    };
    let push = |over: Value| {
        let mut p = named_params(over);
        p["onlyIfChanged"] = json!(true);
        w.request("tunnel.cloudflare.configure", p)
    };
    let base = digest(
        &w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload,
    );

    // The same rules, written differently: the running connector stays.
    let r = push(json!({"allowed": ["ALICE@example.com", "alice@example.com"]})).await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(digest(&r.payload), base);
    assert!(
        !r.payload.to_string().contains("alice"),
        "callers stay out of status"
    );
    assert_eq!(edge.registrations(), 1);

    // Each rule alone makes another configuration, also when the number of callers stays the same.
    let mut seen = vec![base];
    for change in [
        json!({"allowed": ["bob@example.com"]}),
        json!({"audience": "other-aud"}),
        json!({"teamDomain": "other.cloudflareaccess.com"}),
        json!({"allowedOrigins": ["https://other.example.com"]}),
        json!({"scopes": ["read", "write"]}),
    ] {
        let r = push(change.clone()).await;
        assert!(r.error.is_none(), "{change}: {r:?}");
        let d = digest(&r.payload);
        assert!(!seen.contains(&d), "{change} is not told apart");
        seen.push(d);
        assert_eq!(edge.registrations(), seen.len(), "{change} is applied");
    }

    // The same windows' settings again, at the same moment: still one connector.
    let again = json!({"scopes": ["read", "write"]});
    let (a, b) = tokio::join!(push(again.clone()), push(again));
    assert!(a.error.is_none() && b.error.is_none());
    assert_eq!(edge.registrations(), seen.len());

    // Without the flag (Reconnect, a new token) the connector is replaced.
    let r = w
        .request(
            "tunnel.cloudflare.configure",
            named_params(json!({"scopes": ["read", "write"]})),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(edge.registrations(), seen.len() + 1);
    g.shutdown().await;
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_quick_tunnel_is_resumed_once_and_never_after_the_owner_stopped_it() {
    let dir = temp_state_dir("cf-resume");
    let mut o = edge_options();
    o.remotely_managed = false;
    let edge = MockEdge::start(o).await;
    let (api, api_task) = fake_quick_api("resumed-fake.trycloudflare.com").await;
    let g = start_gateway(&dir, &edge, Some(api)).await;
    let a = Client::connect(&dir, "wa", echo()).await;
    let b = Client::connect(&dir, "wb", echo()).await;
    let resume = json!({"acknowledge": true, "resume": true});
    let (ra, rb) = tokio::join!(
        a.request("tunnel.cloudflare.quick.start", resume.clone()),
        b.request("tunnel.cloudflare.quick.start", resume.clone())
    );
    assert!(ra.error.is_none() && rb.error.is_none(), "{ra:?} {rb:?}");
    let (first, second) = if rb.payload["resumed"] == false {
        (ra.payload, rb.payload)
    } else {
        (rb.payload, ra.payload)
    };
    assert!(first["quick"]["token"].is_string(), "{first}");
    assert!(first.get("resumed").is_none());
    assert_eq!(second["resumed"], false);
    assert_eq!(second["quick"]["configured"], true);
    assert!(second["quick"].get("token").is_none());
    assert_eq!(edge.registrations(), 1);

    a.request("tunnel.cloudflare.stop", json!({"mode": "quick"}))
        .await;
    let late = b.request("tunnel.cloudflare.quick.start", resume).await;
    assert_eq!(late.payload["resumed"], false);
    assert_eq!(late.payload["quick"], json!({"configured": false}));
    // The owner can still start one.
    let own = a
        .request(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
        )
        .await;
    assert_eq!(own.payload["quick"]["configured"], true, "{own:?}");
    g.shutdown().await;
    api_task.abort();
    edge.shutdown();
}

/// A Quick Tunnel API that answers only once `release` is notified, after telling `asked` that it was called.
async fn held_quick_api(
    asked: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let secret = base64::engine::general_purpose::STANDARD.encode(CONNECTOR_SECRET);
    let body = format!(
        r#"{{"success":true,"result":{{"id":"{TUNNEL_ID}","hostname":"held-fake-tunnel.trycloudflare.com","account_tag":"acct","secret":"{secret}"}},"errors":[]}}"#
    );
    let t = tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).await;
            asked.notify_one();
            release.notified().await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
    });
    (url, t)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn status_and_stop_answer_during_a_slow_quick_start_and_the_stop_wins() {
    let dir = temp_state_dir("cf-quick-slow");
    let mut o = edge_options();
    o.remotely_managed = false;
    let edge = MockEdge::start(o).await;
    let (asked, release) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let (api, api_task) = held_quick_api(asked.clone(), release.clone()).await;
    let g = start_gateway(&dir, &edge, Some(api)).await;
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/p").await;
    let start = w.request(
        "tunnel.cloudflare.quick.start",
        json!({"acknowledge": true}),
    );
    let during = async {
        asked.notified().await;
        let prompt = Duration::from_secs(2);
        tokio::time::timeout(prompt, w.request("tunnel.cloudflare.status", json!({})))
            .await
            .expect("status waits for the start");
        tokio::time::timeout(
            prompt,
            w.request("tunnel.cloudflare.stop", json!({"mode": "quick"})),
        )
        .await
        .expect("stop waits for the start");
        release.notify_one();
    };
    let (started, ()) = tokio::join!(start, during);
    assert_eq!(
        started.error.expect("cancelled").code,
        codemcp_protocol::ErrorCode::Cancelled
    );
    let s = w
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert_eq!(s["quick"], json!({"configured": false}), "{s}");
    g.shutdown().await;
    api_task.abort();
    edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_during_a_named_configure_wins() {
    let dir = temp_state_dir("cf-named-stop-race");
    let edge = MockEdge::start(edge_options()).await;
    // Nothing answers on this UDP port, so the configure waits out its whole ready wait.
    let silent = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let mut ov = edge.edge_override();
    ov.addrs = vec![silent.local_addr().unwrap()];
    let o = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(ov),
            quick_service: None,
            jwks: Some(Arc::new(|| Box::new(Static(keys().jwk.clone())))),
            ready_wait: Some(Duration::from_secs(3)),
        },
        ..StartOptions::default()
    };
    let g = start_with(cfg(&dir), o).await.unwrap();
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/p").await;
    w.activate().await;
    let configure = w.request("tunnel.cloudflare.configure", named_params(json!({})));
    let stop = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        w.request("tunnel.cloudflare.stop", json!({"mode": "named"}))
            .await
    };
    let (configured, _) = tokio::join!(configure, stop);
    assert_eq!(
        configured.error.expect("cancelled").code,
        codemcp_protocol::ErrorCode::Cancelled
    );
    let s = w
        .request("tunnel.cloudflare.status", json!({}))
        .await
        .payload;
    assert_eq!(s["named"], json!({"configured": false}), "{s}");
    g.shutdown().await;
    edge.shutdown();
}
