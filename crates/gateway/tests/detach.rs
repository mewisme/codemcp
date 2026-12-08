//! A caller that disconnects after its call was dispatched must not leave the operation open or skip the audit record.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_caller_still_gets_its_audit_record_and_the_operation_finishes() {
    let dir = temp_state_dir("detach");
    let g = start(cfg(&dir)).await.unwrap();
    let r: Responder = Arc::new(|e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(
            json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
        )),
        _ => {
            std::thread::sleep(std::time::Duration::from_millis(700)); // a slow tool
            Some(Ok(
                json!({"content": [{"type": "text", "text": "done"}], "structuredContent": {}}),
            ))
        }
    });
    let w = Client::connect(&dir, "wa", r).await;
    w.register("/proj/a").await;
    w.activate().await;
    let ep: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}}}).to_string();
    let c = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(200))
        .build()
        .unwrap();
    let sent = c
        .post(ep["url"].as_str().unwrap())
        .bearer_auth(ep["token"].as_str().unwrap())
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "write_file")
        .header("mcp-protocol-version", "2026-07-28")
        .body(body)
        .send()
        .await;
    assert!(sent.is_err(), "the caller gave up before the tool finished");
    // the call keeps running to completion on its own and is audited
    let mut audited = false;
    for _ in 0..60 {
        let ev = w.request("audit.list", json!({"limit": 10})).await.payload;
        if ev["events"].as_array().is_some_and(|a| {
            a.iter().any(|e| {
                e["tool"] == "write_file" && e["outcome"] == "ok" && e["approval"] == "once"
            })
        }) {
            audited = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(audited, "an abandoned call is still audited");
    // and the coordinator no longer considers it in flight: the holder can deactivate without a blocked reconciliation
    let d = w
        .request(
            "coordinator.deactivate",
            json!({"generation": g.hub.lease().unwrap().generation}),
        )
        .await;
    assert!(d.error.is_none(), "{d:?}");
    assert_ne!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Blocked
    );
    g.shutdown().await;
}
