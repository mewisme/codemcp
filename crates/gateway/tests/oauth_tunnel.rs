//! The OAuth origin published through a Named Tunnel in `oauth` mode, with the existing OAuth handlers serving the
//! requests in memory (no listener involved). The Edge is the labelled MOCK from `codemcp_cf_tunnel::mock_edge`.
#![allow(missing_docs)]

mod common;

use base64::Engine;
use codemcp_cf_tunnel::mock_edge::{MockEdge, MockEdgeOptions, MockRequest, MockResponse};
use codemcp_gateway::cloudflare::CloudflareSeams;
use codemcp_gateway::run::{Running, StartOptions, start_with};
use common::*;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use url::Url;

const HOST: &str = "mcp.example.com";
const TUNNEL_ID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET: &[u8] = b"connector-secret";
const REDIRECT: &str = "https://claude.ai/api/mcp/auth_callback";
const LIVE: Duration = Duration::from_secs(20);

fn token() -> String {
    let e = base64::engine::general_purpose::STANDARD;
    e.encode(format!(
        r#"{{"a":"acct","s":"{}","t":"{TUNNEL_ID}"}}"#,
        e.encode(SECRET)
    ))
}

fn window() -> Responder {
    Arc::new(|e| match e.method.as_deref() {
        Some("ui.oauth.consent") => Some(Ok(json!({
            "consentId": e.payload["consentId"], "decisionToken": e.payload["decisionToken"],
            "approve": true, "scopes": ["read"],
        }))),
        Some("host.exec") => Some(Ok(json!({
            "content": [{"type": "text", "text": "ok"}],
            "structuredContent": {"tool": e.payload["tool"], "caller": e.payload["callerId"]},
        }))),
        _ => None,
    })
}

struct Env {
    g: Running,
    edge: MockEdge,
    w: Client,
}

async fn boot(name: &str) -> Env {
    let dir = temp_state_dir(name);
    let edge = MockEdge::start(MockEdgeOptions::new(
        "acct",
        SECRET,
        TUNNEL_ID.parse().unwrap(),
    ))
    .await;
    let so = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(edge.edge_override()),
            ready_wait: Some(Duration::from_secs(10)),
            ..CloudflareSeams::default()
        },
        ..StartOptions::default()
    };
    let g = start_with(cfg(&dir), so).await.unwrap();
    let w = Client::connect(&dir, "wa", window()).await;
    w.register("/proj/a").await;
    assert!(w.activate().await.error.is_none());
    let r = w
        .request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": format!("https://{HOST}"), "scopes": ["read"]}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    Env { g, edge, w }
}

async fn publish(e: &Env) {
    let r =
        e.w.request(
            "tunnel.cloudflare.configure",
            json!({"token": token(), "hostname": HOST, "authMode": "oauth"}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(e.edge.wait_registrations(1, LIVE).await);
    e.edge
        .push_config(1, r#"{"ingress":[{"service":"http://localhost:1"}]}"#)
        .await
        .unwrap();
    for _ in 0..200 {
        let s =
            e.w.request("tunnel.cloudflare.status", json!({}))
                .await
                .payload;
        if s["named"]["state"] == "ready" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("tunnel never ready");
}

async fn send(e: &Env, mut req: MockRequest) -> MockResponse {
    req.headers
        .push(("Cf-Connecting-Ip".into(), "203.0.113.9".into()));
    e.edge.request(req).await.unwrap()
}

fn json_of(r: &MockResponse) -> Value {
    serde_json::from_slice(&r.body)
        .unwrap_or_else(|_| panic!("not json: {}", String::from_utf8_lossy(&r.body)))
}

fn form(host: &str, path: &str, pairs: &[(&str, &str)]) -> MockRequest {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        s.append_pair(k, v);
    }
    let body = s.finish();
    MockRequest {
        method: "POST".into(),
        host: host.into(),
        path: path.into(),
        headers: vec![
            (
                "Content-Type".into(),
                "application/x-www-form-urlencoded".into(),
            ),
            ("Content-Length".into(), body.len().to_string()),
        ],
        body: body.into_bytes(),
        kind: "http".into(),
    }
}

fn mcp_call(host: &str, bearer: Option<&str>, method: &str, params: Value) -> MockRequest {
    let mut params = params;
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let mut r = MockRequest::post_json(host, "/mcp", &body)
        .header("mcp-method", method)
        .header("mcp-protocol-version", "2026-07-28");
    if let Some(b) = bearer {
        r = r.header("Authorization", &format!("Bearer {b}"));
    }
    r
}

fn sha256_challenge(verifier: &str) -> String {
    codemcp_oauth::pkce_challenge(verifier)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oauth_flow_works_end_to_end_through_the_tunnel_and_stops_with_oauth() {
    let e = boot("oauth-tunnel").await;
    publish(&e).await;

    // Discovery.
    let prm = send(
        &e,
        MockRequest::get(HOST, "/.well-known/oauth-protected-resource/mcp"),
    )
    .await;
    assert_eq!(prm.status, 200, "{prm:?}");
    let prm_json = json_of(&prm);
    assert_eq!(prm_json["resource"], format!("https://{HOST}/mcp"));
    let issuer = format!("https://{HOST}");
    let asm = send(
        &e,
        MockRequest::get(HOST, "/.well-known/oauth-authorization-server"),
    )
    .await;
    assert_eq!(asm.status, 200);
    assert_eq!(json_of(&asm)["issuer"], issuer);

    // A call without a token gets the OAuth challenge, not an Access one.
    let r = send(&e, mcp_call(HOST, None, "tools/list", json!({}))).await;
    assert_eq!(r.status, 401);
    assert!(
        r.header("www-authenticate")
            .unwrap_or("")
            .contains("resource_metadata"),
        "{r:?}"
    );
    // An Access assertion or a made-up bearer does not substitute for an OAuth token (no cross-scheme fallback).
    let r = send(
        &e,
        mcp_call(HOST, None, "tools/list", json!({})).header("Cf-Access-Jwt-Assertion", "a.b.c"),
    )
    .await;
    assert_eq!(r.status, 401);
    let r = send(
        &e,
        mcp_call(HOST, Some("quick-secret"), "tools/list", json!({})),
    )
    .await;
    assert_eq!(r.status, 401);

    // Dynamic client registration, authorization with owner consent, token exchange.
    let reg = send(
        &e,
        MockRequest::post_json(HOST, "/register", &json!({"client_name": "Tunnel Client", "redirect_uris": [REDIRECT], "token_endpoint_auth_method": "none"}).to_string()),
    )
    .await;
    assert_eq!(reg.status, 201, "{reg:?}");
    let client_id = json_of(&reg)["client_id"].as_str().unwrap().to_owned();
    let verifier = format!("tunnel-{}", "v".repeat(43));
    let resource = format!("https://{HOST}/mcp");
    let q = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("response_type", "code"),
            ("client_id", client_id.as_str()),
            ("redirect_uri", REDIRECT),
            ("code_challenge", sha256_challenge(&verifier).as_str()),
            ("code_challenge_method", "S256"),
            ("state", "st"),
            ("scope", "read"),
            ("resource", resource.as_str()),
        ])
        .finish();
    let begin = send(&e, MockRequest::get(HOST, &format!("/authorize?{q}"))).await;
    assert_eq!(begin.status, 200, "{begin:?}");
    let cookie = begin
        .header("set-cookie")
        .expect("binding cookie")
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let tx = cookie
        .strip_prefix("cm_oauth_bind_")
        .unwrap()
        .split('=')
        .next()
        .unwrap()
        .to_owned();
    let mut location = None;
    for _ in 0..200 {
        let r = send(
            &e,
            MockRequest::get(HOST, &format!("/authorize/status?tx={tx}")).header("Cookie", &cookie),
        )
        .await;
        if r.status == 302 {
            location = Some(r.header("location").unwrap().to_owned());
            break;
        }
        assert_eq!(r.status, 200, "{r:?}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let done = Url::parse(&location.expect("consent resolved")).unwrap();
    let code = done
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .expect("authorization code");
    // A wrong PKCE verifier is refused; the right one is accepted.
    let bad = send(
        &e,
        form(
            HOST,
            "/token",
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", REDIRECT),
                ("client_id", &client_id),
                ("code_verifier", &"x".repeat(50)),
                ("resource", &resource),
            ],
        ),
    )
    .await;
    assert_eq!(bad.status, 400, "{bad:?}");
    let ok = send(
        &e,
        form(
            HOST,
            "/token",
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", REDIRECT),
                ("client_id", &client_id),
                ("code_verifier", &verifier),
                ("resource", &resource),
            ],
        ),
    )
    .await;
    // The code is single use: a failed verifier attempt may already have burned it.
    let access = if ok.status == 200 {
        json_of(&ok)["access_token"].as_str().unwrap().to_owned()
    } else {
        // Run the whole flow again with the right verifier only.
        let begin = send(&e, MockRequest::get(HOST, &format!("/authorize?{q}"))).await;
        let cookie = begin
            .header("set-cookie")
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let tx = cookie
            .strip_prefix("cm_oauth_bind_")
            .unwrap()
            .split('=')
            .next()
            .unwrap()
            .to_owned();
        let mut code2 = None;
        for _ in 0..200 {
            let r = send(
                &e,
                MockRequest::get(HOST, &format!("/authorize/status?tx={tx}"))
                    .header("Cookie", &cookie),
            )
            .await;
            if r.status == 302 {
                let u = Url::parse(r.header("location").unwrap()).unwrap();
                code2 = u
                    .query_pairs()
                    .find(|(k, _)| k == "code")
                    .map(|(_, v)| v.into_owned());
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let ok = send(
            &e,
            form(
                HOST,
                "/token",
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code2.unwrap()),
                    ("redirect_uri", REDIRECT),
                    ("client_id", &client_id),
                    ("code_verifier", &verifier),
                    ("resource", &resource),
                ],
            ),
        )
        .await;
        assert_eq!(ok.status, 200, "{ok:?}");
        json_of(&ok)["access_token"].as_str().unwrap().to_owned()
    };

    // The token works over the tunnel, scoped to read.
    let r = send(
        &e,
        mcp_call(
            HOST,
            Some(&access),
            "tools/call",
            json!({"name": "workspace_info", "arguments": {}}),
        ),
    )
    .await;
    assert_eq!(r.status, 200, "{r:?}");
    assert!(
        json_of(&r)["result"]["structuredContent"]["caller"]
            .as_str()
            .unwrap()
            .starts_with("oauth"),
        "{r:?}"
    );
    let denied = send(
        &e,
        mcp_call(
            HOST,
            Some(&access),
            "tools/call",
            json!({"name": "run_command", "arguments": {"command": "echo hi"}}),
        ),
    )
    .await;
    assert_eq!(denied.status, 403, "{denied:?}");
    assert_eq!(
        e.w.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "only the permitted call reached the workspace"
    );

    // Another host on the same tunnel never reaches OAuth.
    let r = send(
        &e,
        mcp_call("other.example.com", Some(&access), "tools/list", json!({})),
    )
    .await;
    assert_eq!(r.status, 403);
    // The Access-only assertion route does not exist here, and OAuth routes do not exist for quick names.
    assert_eq!(
        send(&e, MockRequest::get("abc.trycloudflare.com", "/authorize"))
            .await
            .status,
        403
    );

    // Turning OAuth off stops the tunnel route immediately; the tunnel itself stays up.
    let off =
        e.w.request("oauth.configure", json!({"enabled": false}))
            .await;
    assert!(off.error.is_none(), "{off:?}");
    assert_eq!(
        send(&e, mcp_call(HOST, Some(&access), "tools/list", json!({})))
            .await
            .status,
        403
    );
    assert_eq!(
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload["named"]["state"],
        "ready"
    );
    e.g.shutdown().await;
    e.edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oauth_mode_is_refused_for_another_host_than_the_owners_own_url() {
    let e = boot("oauth-tunnel-refuse").await;
    let r =
        e.w.request(
            "tunnel.cloudflare.configure",
            json!({"token": token(), "hostname": "other.example.com", "authMode": "oauth"}),
        )
        .await;
    assert!(
        r.error.is_some(),
        "an owner-chosen OAuth URL is published on exactly its own host"
    );
    assert_eq!(e.edge.registrations(), 0);
    e.g.shutdown().await;
    e.edge.shutdown();
}

/// Minimal fake of the public Quick Tunnel API.
async fn fake_quick_api(hostname: &str) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let e = base64::engine::general_purpose::STANDARD;
    let body = format!(
        r#"{{"success":true,"result":{{"id":"{TUNNEL_ID}","hostname":"{hostname}","account_tag":"acct","secret":"{}"}},"errors":[]}}"#,
        e.encode(SECRET)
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

async fn boot_auto(name: &str, quick_api: Option<String>, managed: bool) -> Env {
    let dir = temp_state_dir(name);
    let mut o = MockEdgeOptions::new("acct", SECRET, TUNNEL_ID.parse().unwrap());
    o.remotely_managed = managed;
    let edge = MockEdge::start(o).await;
    let so = StartOptions {
        cloudflare: CloudflareSeams {
            edge: Some(edge.edge_override()),
            quick_service: quick_api,
            ready_wait: Some(Duration::from_secs(10)),
            ..CloudflareSeams::default()
        },
        ..StartOptions::default()
    };
    let g = start_with(cfg(&dir), so).await.unwrap();
    let w = Client::connect(&dir, "wa", window()).await;
    w.register("/proj/a").await;
    assert!(w.activate().await.error.is_none());
    Env { g, edge, w }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_named_tunnel_oauth_starts_a_quick_tunnel_and_serves_oauth_on_its_name() {
    let host = "quiet-fake-tunnel.trycloudflare.com";
    let (api, api_task) = fake_quick_api(host).await;
    let e = boot_auto("oauth-auto-quick", Some(api), false).await;
    let r =
        e.w.request("oauth.configure", json!({"enabled": true}))
            .await;
    assert!(r.error.is_none(), "no URL is asked for: {r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "quick");
    assert_eq!(st["issuer"], format!("https://{host}"));
    assert_eq!(st["mcpUrl"], format!("https://{host}/mcp"));
    assert!(st["tunnel"]["state"].is_string(), "{st}");
    let ts =
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
    assert_eq!(ts["oauthQuick"]["configured"], true);
    assert_eq!(
        ts["quick"],
        json!({"configured": false}),
        "the bearer Quick Tunnel is separate"
    );

    let prm = send(
        &e,
        MockRequest::get(host, "/.well-known/oauth-protected-resource/mcp"),
    )
    .await;
    assert_eq!(prm.status, 200, "{prm:?}");
    assert_eq!(json_of(&prm)["resource"], format!("https://{host}/mcp"));
    let r = send(&e, mcp_call(host, None, "tools/list", json!({}))).await;
    assert_eq!(
        r.status, 401,
        "OAuth challenges; no bearer scheme exists here"
    );
    let other = send(
        &e,
        MockRequest::get(
            "other.trycloudflare.com",
            "/.well-known/oauth-protected-resource/mcp",
        ),
    )
    .await;
    assert_eq!(other.status, 403, "only the assigned name is served");

    // Asking again keeps the same address (nothing restarts).
    let again = e.w.request("oauth.ensure", json!({})).await.payload;
    assert_eq!(again["issuer"], format!("https://{host}"));
    assert_eq!(e.edge.registrations(), 1);

    // Turning OAuth off takes the tunnel down with it.
    e.w.request("oauth.configure", json!({"enabled": false}))
        .await;
    let ts =
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
    assert_eq!(ts["oauthQuick"], json!({"configured": false}));
    e.g.shutdown().await;
    e.edge.shutdown();
    api_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_a_named_tunnel_in_oauth_mode_oauth_uses_its_hostname_and_never_a_quick_tunnel() {
    // No Quick API is configured: a Quick Tunnel attempt would fail the test.
    let e = boot_auto("oauth-auto-named", None, true).await;
    let r =
        e.w.request(
            "tunnel.cloudflare.configure",
            json!({"token": token(), "hostname": HOST, "authMode": "oauth"}),
        )
        .await;
    assert!(r.error.is_none(), "allowed before OAuth is on: {r:?}");
    assert!(e.edge.wait_registrations(1, LIVE).await);
    let r =
        e.w.request("oauth.configure", json!({"enabled": true}))
            .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "named");
    assert_eq!(st["issuer"], format!("https://{HOST}"));
    let ts =
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
    assert_eq!(ts["oauthQuick"], json!({"configured": false}));

    // Stopping the Named Tunnel moves OAuth to a Quick Tunnel only when one can be started; here it cannot, and OAuth
    // reports that instead of silently serving nothing.
    e.w.request("tunnel.cloudflare.stop", json!({"mode": "named"}))
        .await;
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["state"], "error", "{st}");
    e.g.shutdown().await;
    e.edge.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_named_tunnel_in_access_mode_is_not_used_for_oauth_a_quick_tunnel_is() {
    let host = "quiet-fake-tunnel.trycloudflare.com";
    let (api, api_task) = fake_quick_api(host).await;
    let e = boot_auto("oauth-auto-access", Some(api), true).await;
    let r =
        e.w.request(
            "tunnel.cloudflare.configure",
            json!({
                "token": token(), "hostname": HOST, "authMode": "access",
                "teamDomain": "acme.cloudflareaccess.com", "audience": "aud", "allowed": ["a@example.com"],
            }),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let r =
        e.w.request("oauth.configure", json!({"enabled": true}))
            .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "quick", "{st}");
    assert_eq!(st["issuer"], format!("https://{host}"));
    e.g.shutdown().await;
    e.edge.shutdown();
    api_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owner_can_switch_oauth_between_the_named_and_the_quick_tunnel() {
    let host = "quiet-fake-tunnel.trycloudflare.com";
    let (api, api_task) = fake_quick_api(host).await;
    let e = boot_auto("oauth-switch-ingress", Some(api), true).await;
    let r =
        e.w.request(
            "tunnel.cloudflare.configure",
            json!({"token": token(), "hostname": HOST, "authMode": "oauth"}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let r =
        e.w.request("oauth.configure", json!({"enabled": true}))
            .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "named", "{st}");
    assert_eq!(st["available"], json!(["named", "quick"]));

    // To the Quick Tunnel: the address changes and the Named Tunnel keeps running.
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "ingress": "quick", "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "quick", "{st}");
    assert_eq!(st["issuer"], format!("https://{host}"));
    assert_eq!(st["prefer"], "quick");
    let ts =
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
    assert_eq!(ts["named"]["configured"], true);
    assert_eq!(ts["oauthQuick"]["configured"], true);

    // Back to the Named Tunnel: the Quick Tunnel for OAuth is stopped.
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "ingress": "named", "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = e.w.request("oauth.status", json!({})).await.payload;
    assert_eq!(st["ingress"], "named", "{st}");
    assert_eq!(st["issuer"], format!("https://{HOST}"));
    let ts =
        e.w.request("tunnel.cloudflare.status", json!({}))
            .await
            .payload;
    assert_eq!(ts["oauthQuick"], json!({"configured": false}));
    e.g.shutdown().await;
    e.edge.shutdown();
    api_task.abort();
}
