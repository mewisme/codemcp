//! Which MCP clients are reported as holding an outdated tool list.
#![allow(missing_docs)]

use crate::common::*;
use crate::support::{Harness, window};
use codemcp_gateway::run::StartOptions;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

/// A gateway whose OpenAI tunnel dials a closed local port.
async fn start(dir: std::path::PathBuf) -> Harness {
    let mut c = cfg(&dir);
    c.openai_base_url = "http://127.0.0.1:1".into();
    let running = start_with(c, StartOptions::default())
        .await
        .expect("gateway starts");
    let allow = Arc::new(AtomicBool::new(true));
    let (responder, log) = window(allow.clone());
    let win = Client::connect(&dir, "wa", responder).await;
    win.register("/proj/a").await;
    win.activate().await;
    Harness {
        running,
        dir,
        win,
        log,
        allow,
    }
}

async fn set_mode(h: &Harness, mode: &str) {
    h.ipc("mcp.configure", json!({"mode": mode})).await;
}

async fn stale(h: &Harness) -> Vec<Value> {
    h.ipc("gateway.info", json!({})).await["mcp"]["clients"]
        .as_array()
        .unwrap()
        .clone()
}

async fn stale_principals(h: &Harness) -> Vec<String> {
    stale(h)
        .await
        .iter()
        .map(|c| c["principal"].as_str().unwrap().to_owned())
        .collect()
}

fn state_file(dir: &Path) -> std::path::PathBuf {
    dir.join("client-catalogs.json")
}

async fn configure_tunnel(h: &Harness) {
    h.ipc(
        "tunnel.openai.configure",
        json!({"tunnelId": "tun_1", "apiKey": "sk-test-key"}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_record_only_a_used_remote_connection_is_reported() {
    let h = start(temp_state_dir("catalog-norecord")).await;
    set_mode(&h, "direct").await;
    configure_tunnel(&h).await;
    assert!(stale(&h).await.is_empty(), "configured but never used");

    let tunnel = h.ingress_as("openai-tunnel", "openai-tunnel").await;
    let local = h.local_mcp();
    tunnel.call("workspace_info", json!({})).await;
    local.call("workspace_info", json!({})).await;
    eventually(
        || {
            h.running.hub.trace.store.as_ref().is_some_and(|s| {
                s.list(&codemcp_trace::CallFilter {
                    principal: Some("openai-tunnel".into()),
                    limit: 1,
                    ..Default::default()
                })
                .is_ok_and(|v| v["calls"].as_array().is_some_and(|c| !c.is_empty()))
            })
        },
        "the tunnel call is in the history",
    )
    .await;
    let clients = stale(&h).await;
    assert_eq!(clients.len(), 1, "{clients:?}");
    assert_eq!(clients[0]["principal"], "openai-tunnel");
    assert_eq!(clients[0]["label"], "OpenAI tunnel");

    h.ipc("tunnel.openai.clear", json!({})).await;
    assert!(stale(&h).await.is_empty(), "no tunnel, nothing to refresh");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_mode_switch_makes_a_listed_client_stale_until_it_lists_again() {
    let h = start(temp_state_dir("catalog-switch")).await;
    set_mode(&h, "direct").await;
    let modern = h.ingress_as("remote:abc", "oauth").await;
    let legacy = h.local_mcp().init().await;
    modern.request("tools/list", json!({})).await;
    legacy.request("tools/list", json!({})).await;
    assert!(stale(&h).await.is_empty());

    set_mode(&h, "code").await;
    assert_eq!(stale_principals(&h).await, ["local-token", "remote:abc"]);
    // The legacy session keeps the direct list it started with, so listing on it changes nothing.
    legacy.request("tools/list", json!({})).await;
    modern.request("tools/list", json!({})).await;
    assert_eq!(stale_principals(&h).await, ["local-token"]);
    h.local_mcp()
        .init()
        .await
        .request("tools/list", json!({}))
        .await;
    assert!(stale(&h).await.is_empty());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dismissed_client_is_reported_again_for_a_newer_catalog() {
    let dir = temp_state_dir("catalog-dismiss");
    std::fs::write(
        state_file(&dir),
        json!({"remote:abc": {"fingerprint": "old", "mode": "direct", "listedMs": 1}}).to_string(),
    )
    .unwrap();
    let h = start(dir).await;
    set_mode(&h, "code").await;
    let first = stale(&h).await.remove(0);
    let status = h
        .ipc(
            "mcp.client.dismiss",
            json!({"principal": "remote:abc", "fingerprint": first["fingerprint"]}),
        )
        .await;
    assert_eq!(status["clients"], json!([]));

    set_mode(&h, "direct").await;
    let again = stale(&h).await;
    assert_eq!(again.len(), 1);
    assert_ne!(again[0]["fingerprint"], first["fingerprint"]);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_revoked_principal_is_dropped() {
    let h = start(temp_state_dir("catalog-revoke")).await;
    set_mode(&h, "direct").await;
    h.ingress_as("remote:abc", "oauth")
        .await
        .request("tools/list", json!({}))
        .await;
    set_mode(&h, "code").await;
    assert_eq!(stale_principals(&h).await, ["remote:abc"]);

    h.running.hub.on_principal_revoked("remote:abc");
    assert!(stale(&h).await.is_empty());
    let saved = std::fs::read_to_string(state_file(&h.dir)).unwrap();
    assert!(!saved.contains("remote:abc"), "{saved}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_whose_connection_is_gone_is_not_reported() {
    let h = start(temp_state_dir("catalog-gone")).await;
    set_mode(&h, "direct").await;
    // No Cloudflare tunnel is set up and OAuth does not run.
    let gone = [
        (
            "access:alice",
            "cloudflare-named",
            "Cloudflare Access client",
        ),
        (
            "quick-tunnel",
            "cloudflare-quick",
            "Cloudflare Quick Tunnel",
        ),
        ("oauth:abc", "oauth", "OAuth client"),
    ];
    for (principal, transport, label) in gone {
        h.ingress_as(principal, transport)
            .await
            .request("tools/list", json!({}))
            .await;
        assert_eq!(contact(&h, principal).await["label"], label);
    }
    set_mode(&h, "code").await;
    assert!(stale(&h).await.is_empty());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn listing_again_does_not_write_the_file() {
    let h = start(temp_state_dir("catalog-rewrite")).await;
    set_mode(&h, "direct").await;
    let m = h.local_mcp();
    m.request("tools/list", json!({})).await;
    // Whatever is written now would replace this.
    std::fs::write(state_file(&h.dir), "untouched").unwrap();
    m.request("tools/list", json!({})).await;
    assert_eq!(
        std::fs::read_to_string(state_file(&h.dir)).unwrap(),
        "untouched"
    );
    set_mode(&h, "code").await;
    m.request("tools/list", json!({})).await;
    let saved: Value = serde_json::from_slice(&std::fs::read(state_file(&h.dir)).unwrap()).unwrap();
    assert!(saved["local-token"]["fingerprint"].is_string(), "{saved}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_corrupt_state_file_counts_as_empty_and_is_replaced() {
    let dir = temp_state_dir("catalog-corrupt");
    std::fs::write(state_file(&dir), "{not json").unwrap();
    let h = start(dir).await;
    assert!(stale(&h).await.is_empty());
    h.local_mcp().request("tools/list", json!({})).await;
    let saved: Value = serde_json::from_slice(&std::fs::read(state_file(&h.dir)).unwrap()).unwrap();
    assert!(saved["local-token"]["fingerprint"].is_string(), "{saved}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_scope_filtered_client_is_not_stale() {
    let h = start(temp_state_dir("catalog-scoped")).await;
    set_mode(&h, "direct").await;
    h.ingress_scoped("oauth:abc", "oauth", Some(vec![Category::Read]))
        .await
        .request("tools/list", json!({}))
        .await;
    assert!(stale(&h).await.is_empty());
    h.shutdown().await;
}

/// The status row of `principal`.
async fn contact(h: &Harness, principal: &str) -> Value {
    let info = h.ipc("gateway.info", json!({})).await;
    let rows = info["mcp"]["contacts"].as_array().unwrap();
    rows.iter()
        .find(|c| c["principal"] == principal)
        .cloned()
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_status_tells_a_client_that_only_connected_from_one_that_fetched_the_list() {
    let dir = temp_state_dir("catalog-contact");
    std::fs::write(
        state_file(&dir),
        json!({"remote:abc": {"fingerprint": "old", "mode": "code", "listedMs": 1}}).to_string(),
    )
    .unwrap();
    let h = start(dir).await;
    assert_eq!(
        contact(&h, "remote:abc").await,
        Value::Null,
        "not heard of yet"
    );

    // What a connector sends whose session ended with the previous gateway.
    let mut gone = h.ingress_as("remote:abc", "oauth").await;
    gone.session = Some("gone".into());
    gone.request("tools/list", json!({})).await;
    let c = contact(&h, "remote:abc").await;
    assert_eq!(
        (&c["refused"]["method"], &c["refused"]["code"]),
        (&json!("tools/list"), &json!(-32001)),
        "{c}"
    );
    assert_eq!(c["listMs"], Value::Null);

    // Connecting again and reading the instructions fetches no tools, so the client is still reported.
    let modern = h.ingress_as("remote:abc", "oauth").await;
    modern.request("server/discover", json!({})).await;
    let fresh = h.ingress_as("remote:abc", "oauth").await.init().await;
    let c = contact(&h, "remote:abc").await;
    assert!(
        c["discoverMs"].is_u64() && c["initializeMs"].is_u64(),
        "{c}"
    );
    assert_eq!(c["listMs"], Value::Null);
    assert_eq!(stale_principals(&h).await, ["remote:abc"]);

    fresh.request("tools/list", json!({})).await;
    assert!(contact(&h, "remote:abc").await["listMs"].is_u64());
    assert!(stale(&h).await.is_empty());
    h.shutdown().await;
}
