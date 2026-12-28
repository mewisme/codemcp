//! The optional local HTTP endpoint: off by default, hot-toggled, independent of every other transport.
#![allow(missing_docs)]

use crate::common::*;
use serde_json::{Value, json};
use std::time::Duration;

fn off(dir: &std::path::Path) -> codemcp_gateway::config::Config {
    let mut c = cfg(dir);
    c.local_http_enabled = false;
    c
}

fn descriptor(dir: &std::path::Path) -> Option<(String, String)> {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).ok()?).ok()?;
    Some((
        v["url"].as_str()?.to_owned(),
        v["token"].as_str()?.to_owned(),
    ))
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
}

async fn list_tools(
    http: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    headers: &[(&str, &str)],
) -> reqwest::Result<u16> {
    let mut r = http
        .post(url)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/list")
        .header("mcp-protocol-version", "2026-07-28");
    if let Some(t) = token {
        r = r.bearer_auth(t);
    }
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}});
    Ok(r.body(body.to_string()).send().await?.status().as_u16())
}

fn port_of(url: &str) -> u16 {
    url::Url::parse(url).unwrap().port().unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn default_start_has_no_listener_no_token_and_no_descriptor() {
    let dir = temp_state_dir("lh-default");
    // A descriptor left by a crashed gateway holds a dead token: starting removes it.
    std::fs::write(
        dir.join("mcp-endpoint.json"),
        r#"{"url":"http://127.0.0.1:1/mcp","token":"stale"}"#,
    )
    .unwrap();
    let g = start(off(&dir)).await.unwrap();
    assert!(
        !dir.join("mcp-endpoint.json").exists(),
        "stale descriptor must be removed"
    );
    assert!(g.local_http.url().is_none());
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    let info = w.request("gateway.info", json!({})).await.payload;
    assert_eq!(info["localHttp"]["enabled"], false, "{info}");
    assert!(info["bindAddress"].is_null());
    assert_eq!(info["transports"], json!([]));
    // IPC keeps working with the endpoint off.
    assert!(w.request("localhttp.status", json!({})).await.payload["enabled"] == false);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enabling_binds_loopback_with_a_bearer_and_disabling_revokes_everything() {
    let dir = temp_state_dir("lh-toggle");
    let g = start(off(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    w.register("/proj/a").await;
    w.activate().await;
    let http = client();

    let r = w
        .request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(r.payload["enabled"], true);
    assert!(
        !r.payload.to_string().contains(&descriptor(&dir).unwrap().1),
        "status never carries the token"
    );
    let (url, token) = descriptor(&dir).expect("descriptor written");
    assert!(url.starts_with("http://127.0.0.1:"), "{url}");
    assert_eq!(token.len(), 64);
    let info = w.request("gateway.info", json!({})).await.payload;
    assert_eq!(info["localHttp"]["enabled"], true);
    assert!(
        info["bindAddress"]
            .as_str()
            .unwrap()
            .starts_with("127.0.0.1:")
    );
    assert!(!info.to_string().contains(&token));

    assert_eq!(
        list_tools(&http, &url, Some(&token), &[]).await.unwrap(),
        200
    );
    assert_eq!(
        list_tools(&http, &url, None, &[]).await.unwrap(),
        401,
        "no bearer"
    );
    assert_eq!(
        list_tools(&http, &url, Some("wrong"), &[]).await.unwrap(),
        401,
        "wrong bearer"
    );
    assert_eq!(
        list_tools(&http, &url, Some(&token), &[("host", "evil.example.com")])
            .await
            .unwrap(),
        403,
        "wrong Host"
    );
    assert_eq!(
        list_tools(
            &http,
            &url,
            Some(&token),
            &[("origin", "https://evil.example.com")]
        )
        .await
        .unwrap(),
        403,
        "wrong Origin"
    );

    // Idempotent: enabling again keeps the listener and token.
    w.request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert_eq!(descriptor(&dir).unwrap(), (url.clone(), token.clone()));

    // Disable: descriptor gone, listener closed, the pooled keep-alive connection is refused too.
    let r = w
        .request("localhttp.configure", json!({"enabled": false}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert_eq!(r.payload["enabled"], false);
    assert!(descriptor(&dir).is_none(), "descriptor must be deleted");
    assert!(g.local_http.url().is_none());
    let fresh = client();
    assert!(
        list_tools(&fresh, &url, Some(&token), &[]).await.is_err(),
        "old port must be closed"
    );
    if let Ok(status) = list_tools(&http, &url, Some(&token), &[]).await {
        assert_ne!(
            status, 200,
            "a connection that outlived the listener must not serve"
        );
    }
    // Disabling twice is fine.
    assert!(
        w.request("localhttp.configure", json!({"enabled": false}))
            .await
            .error
            .is_none()
    );

    // Re-enable: a different token; the old one is dead.
    let r = w
        .request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let (url2, token2) = descriptor(&dir).unwrap();
    assert_ne!(token2, token, "re-enable rotates the token");
    assert_eq!(
        list_tools(&fresh, &url2, Some(&token2), &[]).await.unwrap(),
        200
    );
    assert_eq!(
        list_tools(&fresh, &url2, Some(&token), &[]).await.unwrap(),
        401,
        "old token is revoked"
    );
    g.shutdown().await;
    assert!(
        descriptor(&dir).is_none(),
        "shutdown removes the descriptor"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connecting_from_a_second_editor_does_not_replace_what_the_first_one_chose() {
    let dir = temp_state_dir("lh-editors");
    let g = start(off(&dir)).await.unwrap();
    let stable = Client::connect_of(&dir, "wa", "stable").await;
    let insiders = Client::connect_of(&dir, "wb", "insiders").await;
    async fn on(w: &Client) -> bool {
        w.request("localhttp.status", json!({})).await.payload["enabled"] == true
    }
    let push = json!({"enabled": true, "onAttach": true});
    stable.request("localhttp.configure", push).await;
    let private = json!({"allowPrivateNetwork": true});
    stable.request("browser.configure", private).await;

    let push = json!({"enabled": false, "onAttach": true});
    let r = insiders.request("localhttp.configure", push).await.payload;
    assert_eq!(
        (&r["enabled"], &r["heldByAnotherEditor"]),
        (&json!(true), &json!(true)),
        "{r}"
    );
    assert!(on(&insiders).await);
    // What the owner does now applies, whichever editor it is done in.
    let r = insiders
        .request("localhttp.configure", json!({"enabled": false}))
        .await
        .payload;
    assert!(r["heldByAnotherEditor"].is_null(), "{r}");
    assert!(!on(&stable).await);

    // Private networks were allowed for the editor that is gone.
    let allowed = |v: Value| v["allowPrivateNetwork"] == true;
    let status = || insiders.request("browser.status", json!({}));
    assert!(allowed(status().await.payload));
    stable.close();
    for _ in 0..200 {
        if !allowed(status().await.payload) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!allowed(status().await.payload));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unavailable_port_leaves_no_listener_and_no_descriptor() {
    let dir = temp_state_dir("lh-busy");
    let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut c = off(&dir);
    c.mcp_port = busy.local_addr().unwrap().port();
    let g = start(c).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    let r = w
        .request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_some(), "binding a taken port must fail");
    assert!(descriptor(&dir).is_none());
    let s = w.request("localhttp.status", json!({})).await.payload;
    assert_eq!(s["enabled"], false);
    assert!(s["error"].as_str().is_some());
    drop(busy);
    let r = w
        .request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    assert!(descriptor(&dir).is_some());
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unwritable_descriptor_tears_the_listener_down_again() {
    let dir = temp_state_dir("lh-unwritable");
    let g = start(off(&dir)).await.unwrap();
    // A directory in the descriptor's place makes the atomic replace fail.
    std::fs::create_dir(dir.join("mcp-endpoint.json")).unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    let r = w
        .request("localhttp.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_some());
    assert!(g.local_http.url().is_none());
    assert!(
        !w.request("localhttp.status", json!({})).await.payload["enabled"]
            .as_bool()
            .unwrap()
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn concurrent_toggles_from_several_windows_end_consistent() {
    let dir = temp_state_dir("lh-race");
    let g = start(off(&dir)).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    for i in 0..6 {
        let (x, y) = (
            a.request("localhttp.configure", json!({"enabled": i % 2 == 0})),
            b.request("localhttp.configure", json!({"enabled": i % 2 == 1})),
        );
        let _ = tokio::join!(x, y);
        let s = a.request("localhttp.status", json!({})).await.payload;
        assert_eq!(
            s["enabled"].as_bool().unwrap(),
            descriptor(&dir).is_some(),
            "round {i}: {s}"
        );
        if let Some((url, token)) = descriptor(&dir) {
            assert_eq!(
                list_tools(&client(), &url, Some(&token), &[])
                    .await
                    .unwrap(),
                200
            );
        }
    }
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn toggling_local_http_does_not_touch_oauth_or_ipc() {
    let dir = temp_state_dir("lh-oauth");
    let g = start(off(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    let r = w
        .request(
            "oauth.configure",
            json!({"enabled": true, "devLoopback": true, "scopes": ["read"]}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let oauth_base = w.request("oauth.status", json!({})).await.payload["localOriginUrl"]
        .as_str()
        .unwrap()
        .to_owned();
    let http = client();
    let meta = format!("{oauth_base}/.well-known/oauth-protected-resource/mcp");
    for enabled in [true, false, true, false] {
        w.request("localhttp.configure", json!({"enabled": enabled}))
            .await;
        let s = w.request("oauth.status", json!({})).await.payload;
        assert_eq!(
            s["enabled"], true,
            "OAuth stays enabled while local HTTP is {enabled}: {s}"
        );
        assert_eq!(
            http.get(&meta).send().await.unwrap().status().as_u16(),
            200,
            "OAuth origin keeps answering"
        );
        assert!(
            w.request("gateway.info", json!({})).await.error.is_none(),
            "IPC keeps answering"
        );
    }
    // The OAuth origin is a different listener than the local endpoint.
    w.request("localhttp.configure", json!({"enabled": true}))
        .await;
    let (url, _) = descriptor(&dir).unwrap();
    assert_ne!(port_of(&url), port_of(&oauth_base));
    g.shutdown().await;
}
