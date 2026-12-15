//! Which client address the OAuth rate limits see: through the native tunnel it is the edge-supplied
//! `Cf-Connecting-Ip` (the tunnel is the trusted ingress), on the direct listener it is the socket peer and forwarded
//! headers are ignored. The Edge is the labelled MOCK from `codemcp_cf_tunnel::mock_edge`.
#![allow(missing_docs)]

mod common;

use base64::Engine;
use codemcp_cf_tunnel::mock_edge::{MockEdge, MockEdgeOptions, MockRequest, MockResponse};
use codemcp_gateway::cloudflare::CloudflareSeams;
use codemcp_gateway::run::{Running, StartOptions, start, start_with};
use common::*;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const HOST: &str = "mcp.example.com";
const TUNNEL_ID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET: &[u8] = b"connector-secret";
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
    _g: Running,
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
    Env { _g: g, edge, w }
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

async fn send(e: &Env, req: MockRequest) -> MockResponse {
    e.edge.request(req).await.unwrap()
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

/// A token request that fails fast (unknown code) but still counts against the limits.
async fn token_probe(e: &Env, ip: &str, client: &str) -> u16 {
    let r = send(
        e,
        form(
            HOST,
            "/token",
            &[
                ("grant_type", "refresh_token"),
                ("client_id", client),
                ("refresh_token", "cm_rt_x"),
            ],
        )
        .header("Cf-Connecting-Ip", ip),
    )
    .await;
    r.status
}

#[tokio::test]
async fn behind_the_tunnel_each_client_address_has_its_own_token_allowance() {
    let e = boot("oauth-client-ip-tunnel").await;
    publish(&e).await;
    // one address floods the token endpoint (60 per minute per address) until it is told to slow down
    let mut limited = false;
    for i in 0..80 {
        let s = token_probe(
            &e,
            "203.0.113.9",
            &format!("https://c{}.example/c.json", i % 3),
        )
        .await;
        if s == 429 {
            limited = true;
            break;
        }
        assert_eq!(s, 400);
    }
    assert!(limited, "a flooding address must be limited");
    // other users behind the same tunnel are not starved by it
    assert_eq!(
        token_probe(&e, "203.0.113.10", "https://d.example/c.json").await,
        400
    );
    assert_eq!(
        token_probe(&e, "2001:db8:1:2::5", "https://d.example/c.json").await,
        400
    );
    // and the flooder stays limited whatever client id it invents
    assert_eq!(
        token_probe(&e, "203.0.113.9", "https://fresh.example/c.json").await,
        429
    );
}

#[tokio::test]
async fn on_the_direct_listener_forwarded_headers_are_ignored() {
    let dir = temp_state_dir("oauth-client-ip-direct");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", window()).await;
    w.register("/proj/a").await;
    assert!(w.activate().await.error.is_none());
    let r = w
        .request(
            "oauth.configure",
            json!({"enabled": true, "devLoopback": true, "scopes": ["read"]}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = w.request("oauth.status", json!({})).await.payload;
    let base = st["localOriginUrl"].as_str().unwrap().to_owned();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut statuses = Vec::new();
    for i in 0..80 {
        let r = http
            .post(format!("{base}/token"))
            .header("content-type", "application/x-www-form-urlencoded")
            // a direct caller rotating forged addresses must not get a fresh allowance each time
            .header("x-forwarded-for", format!("198.51.100.{i}"))
            .header("cf-connecting-ip", format!("203.0.113.{i}"))
            .header("forwarded", format!("for=192.0.2.{i}"))
            .body("grant_type=refresh_token&client_id=https%3A%2F%2Fc.example%2Fc.json&refresh_token=cm_rt_x")
            .send()
            .await
            .unwrap();
        statuses.push(r.status().as_u16());
    }
    assert!(statuses.contains(&429), "{statuses:?}");
    drop(g);
}
