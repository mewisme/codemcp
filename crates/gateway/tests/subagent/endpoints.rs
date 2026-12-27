//! The owner's requests about model endpoints through a real gateway.

use crate::common;
use crate::support::*;
use codemcp_protocol::ErrorCode;
use serde_json::{Value, json};

/// Replaces an endpoint the way an editor does: with the revision it read.
pub async fn replace_endpoint(h: &Harness, def: Value) {
    let list = h.ipc("model.endpoint.list", json!({})).await;
    let seen = list["endpoints"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == def["id"])
        .unwrap()["revision"]
        .clone();
    h.ipc(
        "model.endpoint.upsert",
        json!({"endpoint": def, "expectedRevision": seen}),
    )
    .await;
}

#[tokio::test]
async fn a_change_needs_the_revision_it_was_made_from() {
    let api = Double::start(vec![]).await;
    let h = harness("n-revision").await;
    let def = endpoint("alpha", &api.base);
    let made = h
        .ipc(
            "model.endpoint.upsert",
            json!({"endpoint": def, "create": true}),
        )
        .await;
    let seen = made["endpoints"][0]["revision"].clone();
    assert!(made["templates"][0]["revision"].is_string(), "{made}");

    let blind = h
        .win
        .request("model.endpoint.upsert", json!({"endpoint": def}))
        .await;
    assert_eq!(blind.error.unwrap().code, ErrorCode::InvalidRequest);
    let mut renamed = def.clone();
    renamed["label"] = json!("Changed");
    let changed = h
        .ipc(
            "model.endpoint.upsert",
            json!({"endpoint": renamed, "expectedRevision": seen}),
        )
        .await;
    assert_ne!(changed["endpoints"][0]["revision"], seen);
    for (method, params) in [
        (
            "model.endpoint.upsert",
            json!({"endpoint": def, "expectedRevision": seen}),
        ),
        (
            "model.endpoint.remove",
            json!({"id": "alpha", "expectedRevision": seen}),
        ),
    ] {
        let r = h.win.request(method, params).await;
        assert_eq!(r.error.unwrap().code, ErrorCode::Conflict, "{method}");
    }
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(list["endpoints"][0]["label"], "Changed");

    h.ipc(
        "model.endpoint.remove",
        json!({"id": "alpha", "expectedRevision": list["endpoints"][0]["revision"]}),
    )
    .await;
    let r = h
        .win
        .request(
            "model.endpoint.upsert",
            json!({"endpoint": def, "expectedRevision": seen}),
        )
        .await;
    assert!(r.error.is_some(), "a deleted endpoint is not recreated");
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(list["endpoints"], json!([]));
}

#[tokio::test]
async fn a_secret_typed_for_another_destination_is_a_conflict() {
    let api = Double::start(vec![]).await;
    let h = harness("n-moved").await;
    h.ipc(
        "model.endpoint.upsert",
        json!({"endpoint": endpoint("alpha", &api.base), "create": true}),
    )
    .await;
    for (method, mut params) in [
        (
            "model.endpoint.setCredential",
            json!({"account": "k1", "secret": KEY_A}),
        ),
        (
            "model.endpoint.setHeader",
            json!({"name": "openai-organization", "value": HEADER_VALUE}),
        ),
    ] {
        params["endpoint"] = json!("alpha");
        params["family"] = json!("openai-chat");
        params["baseUrl"] = json!("https://elsewhere.example/v1");
        let r = h.win.request(method, params).await;
        assert_eq!(
            r.error.map(|e| e.code),
            Some(codemcp_protocol::ErrorCode::Conflict),
            "{method}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn credentials_are_forgotten_by_a_restart_and_endpoints_are_not() {
    let api = Double::start(vec![]).await;
    let dir = common::temp_state_dir("n-restart");
    {
        let h = harness_in(dir.clone()).await;
        h.ipc("subagent.configure", json!({"patch": {"enabled": true}}))
            .await;
        add_endpoint(&h, "alpha", &api, KEY_A).await;
        let list = h.ipc("model.endpoint.list", json!({})).await;
        assert_eq!(list["endpoints"][0]["accounts"][0]["hasKey"], true);
        h.shutdown().await;
    }
    // Nothing secret is on disk.
    for entry in walk(&dir) {
        let bytes = std::fs::read(&entry).unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
        for secret in [KEY_A, HEADER_VALUE] {
            assert!(
                !text.contains(secret),
                "{secret} was written to {}",
                entry.display()
            );
        }
    }
    let h = harness_in(dir).await;
    let list = h.ipc("model.endpoint.list", json!({})).await;
    assert_eq!(h.ipc("subagent.status", json!({})).await["enabled"], true);
    assert_eq!(list["endpoints"][0]["id"], "alpha");
    assert_eq!(list["endpoints"][0]["accounts"][0]["hasKey"], false);
    assert_eq!(list["endpoints"][0]["headers"][0]["hasSecret"], false);
    h.shutdown().await;
}

pub fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(walk(&p));
        } else {
            out.push(p);
        }
    }
    out
}
