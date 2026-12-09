//! Cloudflare ingress: the origin listener behind a tunnel authenticates each request itself, scopes what the caller
//! may use and calls the same dispatcher. The tunnel process is covered separately (codemcp-cloudflare); the optional
//! real Quick Tunnel test runs only when CODEMCP_REAL_CLOUDFLARED points at an installed cloudflared.
#![allow(missing_docs)]

mod common;

use codemcp_cloudflare::{AccessConfig, AccessVerifier, Jwk, JwksSource};
use codemcp_gateway::origin::{OriginAuth, OriginConfig, serve};
use codemcp_gateway::run::start;
use codemcp_protocol::Category;
use common::*;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::traits::PublicKeyParts;
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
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

fn verifier() -> Arc<AccessVerifier> {
    Arc::new(
        AccessVerifier::new(
            AccessConfig::new(TEAM, AUD, vec!["alice@example.com".into()]),
            Box::new(Static(keys().jwk.clone())),
        )
        .unwrap(),
    )
}

async fn rpc(
    url: &str,
    host: &str,
    headers: &[(&str, String)],
    method: &str,
    params: Value,
) -> reqwest::Response {
    let mut params = params;
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
    let mut r = reqwest::Client::new()
        .post(url)
        .header("host", host)
        .header("content-type", "application/json")
        .header("mcp-method", method)
        .header("mcp-protocol-version", "2026-07-28");
    for (k, v) in headers {
        r = r.header(*k, v.as_str());
    }
    r.body(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string())
        .send()
        .await
        .unwrap()
}

async fn named_origin(
    dir: &std::path::Path,
    scopes: Vec<Category>,
) -> (
    codemcp_gateway::run::Running,
    codemcp_gateway::origin::Origin,
    String,
    Client,
) {
    let g = start(cfg(dir)).await.unwrap();
    let w = Client::connect(dir, "wa", echo()).await;
    w.register("/proj/a").await;
    w.activate().await;
    let origin = serve(
        Arc::clone(&g.mcp),
        OriginConfig {
            auth: OriginAuth::Access {
                verifier: verifier(),
                hostname: HOST.into(),
            },
            scopes,
            allowed_origins: vec!["https://chat.example.com".into()],
            transport: "cloudflare-named",
        },
        0,
    )
    .await
    .unwrap();
    let url = format!("http://{}/mcp", origin.addr);
    (g, origin, url, w)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_origin_requires_a_valid_authorized_access_assertion() {
    let dir = temp_state_dir("cf-named");
    let (g, _o, url, w) = named_origin(&dir, vec![Category::Read]).await;
    let call = json!({"name": "workspace_info", "arguments": {}});
    let hdr = |t: String| vec![("cf-access-jwt-assertion", t)];

    assert_eq!(
        rpc(&url, HOST, &[], "tools/call", call.clone())
            .await
            .status(),
        401,
        "no assertion"
    );
    assert_eq!(
        rpc(
            &url,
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
            &url,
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
            &url,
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
        rpc(&url, HOST, &hdr("a.b.c".into()), "tools/call", call.clone())
            .await
            .status(),
        401,
        "garbage"
    );
    assert_eq!(
        rpc(
            &url,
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

    let ok = rpc(&url, HOST, &hdr(token(json!({}))), "tools/call", call).await;
    assert_eq!(ok.status(), 200);
    let body: Value = ok.json().await.unwrap();
    assert_eq!(
        body["result"]["structuredContent"]["caller"], "access:alice_example.com",
        "principal comes from the verified assertion (id-safe form)"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_and_origin_must_match_the_tunnel() {
    let dir = temp_state_dir("cf-host");
    let (g, _o, url, _w) = named_origin(&dir, vec![Category::Read]).await;
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let call = json!({"name": "workspace_info", "arguments": {}});
    assert_eq!(
        rpc(&url, "evil.example.net", &auth, "tools/call", call.clone())
            .await
            .status(),
        403,
        "foreign Host"
    );
    assert_eq!(
        rpc(&url, "127.0.0.1:1234", &auth, "tools/call", call.clone())
            .await
            .status(),
        403,
        "direct local Host"
    );
    assert_eq!(
        rpc(
            &url,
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
        rpc(&url, HOST, &with_origin, "tools/call", call.clone())
            .await
            .status(),
        403
    );
    let mut ok_origin = auth.clone();
    ok_origin.push(("origin", "https://chat.example.com".into()));
    assert_eq!(
        rpc(&url, HOST, &ok_origin, "tools/call", call.clone())
            .await
            .status(),
        200,
        "allow-listed browser origin"
    );
    let r = reqwest::Client::new()
        .get(&url)
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 405);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scopes_apply_independently_of_tunnel_access() {
    let dir = temp_state_dir("cf-scopes");
    let (g, _o, url, w) = named_origin(&dir, vec![]).await; // authenticated caller with no tool scopes at all
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let list: Value = rpc(&url, HOST, &auth, "tools/list", json!({}))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 0);
    let call: Value = rpc(
        &url,
        HOST,
        &auth,
        "tools/call",
        json!({"name": "read_file", "arguments": {"path": "a.txt"}}),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        call["result"]["structuredContent"]["error"]["code"],
        "Forbidden"
    );
    assert_eq!(w.exec_seen.load(std::sync::atomic::Ordering::Relaxed), 0);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quick_origin_needs_the_bearer_token_and_a_trycloudflare_host() {
    let dir = temp_state_dir("cf-quick");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/p").await;
    w.activate().await;
    let o = serve(
        Arc::clone(&g.mcp),
        OriginConfig {
            auth: OriginAuth::QuickToken("quick-secret-token".into()),
            scopes: vec![Category::Read],
            allowed_origins: vec![],
            transport: "cloudflare-quick",
        },
        0,
    )
    .await
    .unwrap();
    let url = format!("http://{}/mcp", o.addr);
    let call = json!({"name": "workspace_info", "arguments": {}});
    let host = "quiet-fake-tunnel.trycloudflare.com";
    assert_eq!(
        rpc(&url, host, &[], "tools/call", call.clone())
            .await
            .status(),
        401,
        "knowing the URL alone is not enough"
    );
    assert_eq!(
        rpc(
            &url,
            host,
            &[("authorization", "Bearer wrong".into())],
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        401
    );
    assert_eq!(
        rpc(
            &url,
            "evil.example.com",
            &[("authorization", "Bearer quick-secret-token".into())],
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        403
    );
    assert_eq!(
        rpc(
            &url,
            "a.b.trycloudflare.com",
            &[("authorization", "Bearer quick-secret-token".into())],
            "tools/call",
            call.clone()
        )
        .await
        .status(),
        403
    );
    assert_eq!(
        rpc(
            &url,
            host,
            &[("authorization", "Bearer quick-secret-token".into())],
            "tools/call",
            call
        )
        .await
        .status(),
        200
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ipc_refuses_unsafe_cloudflare_configuration_and_reports_sanitized_status() {
    let dir = temp_state_dir("cf-ipc");
    let g = start(cfg(&dir)).await.unwrap();
    let a = Client::connect(&dir, "wa", echo()).await;
    let named = |over: Value| {
        let mut p = json!({"mode": "named", "binary": "C:/nope/cloudflared.exe", "token": "TUNNEL-TOKEN-SECRET", "hostname": "mcp.example.com", "teamDomain": TEAM, "audience": AUD, "allowed": ["alice@example.com"], "originPort": 8788});
        for (k, v) in over.as_object().unwrap() {
            if v.is_null() {
                p.as_object_mut().unwrap().remove(k);
            } else {
                p[k] = v.clone();
            }
        }
        p
    };
    for (name, bad) in [
        ("no allowed callers", named(json!({"allowed": []}))),
        (
            "hostname with scheme",
            named(json!({"hostname": "https://mcp.example.com"})),
        ),
        (
            "hostname with port",
            named(json!({"hostname": "mcp.example.com:443"})),
        ),
        (
            "wrong team domain",
            named(json!({"teamDomain": "evil.com"})),
        ),
        ("no audience", named(json!({"audience": null}))),
        ("privileged port", named(json!({"originPort": 80}))),
        ("unknown scope", named(json!({"scopes": ["root"]}))),
        ("relative binary", named(json!({"binary": "cloudflared"}))),
        ("missing binary file", named(json!({}))),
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
    let quick = a
        .request(
            "tunnel.cloudflare.quick.start",
            json!({"binary": "C:/x/cloudflared.exe"}),
        )
        .await;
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
        json!({"named": {"configured": false}, "quick": {"configured": false}})
    );
    g.shutdown().await;
}

/// Real Quick Tunnel through Cloudflare's edge. Opt-in: needs network and an installed cloudflared.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_quick_tunnel_end_to_end() {
    let Ok(bin) = std::env::var("CODEMCP_REAL_CLOUDFLARED") else {
        eprintln!(
            "skipped: set CODEMCP_REAL_CLOUDFLARED to an installed cloudflared to run this test"
        );
        return;
    };
    let dir = temp_state_dir("cf-real");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", echo()).await;
    w.register("/proj/real").await;
    w.activate().await;
    let started = w
        .request(
            "tunnel.cloudflare.quick.start",
            json!({"binary": bin, "acknowledge": true}),
        )
        .await;
    let token = started.payload["quick"]["token"]
        .as_str()
        .expect("quick token returned once")
        .to_owned();
    let mut url = String::new();
    for _ in 0..120 {
        let s = w
            .request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
        assert!(
            s["quick"].get("token").is_none(),
            "status never carries the token"
        );
        if let Some(u) = s["quick"]["url"].as_str() {
            url = u.to_owned();
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    assert!(
        url.starts_with("https://") && url.ends_with(".trycloudflare.com"),
        "no tunnel URL: {url}"
    );
    let client = reqwest::Client::new();
    // the edge may need a moment before the hostname resolves/routes
    let mut ok = None;
    for _ in 0..60 {
        let r = client.post(format!("{url}/mcp")).bearer_auth(&token).header("content-type", "application/json").header("mcp-method", "tools/call").header("mcp-protocol-version", "2026-07-28").header("mcp-name", "workspace_info")
            .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "workspace_info", "arguments": {}, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}).to_string()).send().await;
        if let Ok(r) = r
            && r.status() == 200
        {
            ok = Some(r.json::<Value>().await.unwrap());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_control_never_widens_what_a_tunnel_may_call() {
    let dir = temp_state_dir("cf-fullcontrol");
    // A read-only Named Tunnel caller, and a Quick Tunnel (read only by construction).
    let (g, _o, url, w) = named_origin(&dir, vec![Category::Read]).await;
    let set = w
        .request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert_eq!(set.payload["mode"], "full_control", "{set:?}");
    let auth = vec![("cf-access-jwt-assertion", token(json!({})))];
    let tools: Value = rpc(&url, HOST, &auth, "tools/list", json!({}))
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
            &url,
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
}
