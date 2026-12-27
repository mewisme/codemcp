//! A caller that disconnects after its call was dispatched must not leave the operation open or skip the audit record.
#![allow(missing_docs)]

use crate::common::*;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_caller_still_gets_its_audit_record_and_the_operation_finishes() {
    let dir = temp_state_dir("detach");
    // A slow machine must not turn the approval into a timeout or a ticket.
    let mut config = cfg(&dir);
    config.approval_timeout = std::time::Duration::from_secs(30);
    config.approval_inline = std::time::Duration::from_secs(30);
    let g = start(config).await.unwrap();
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
    let request = reqwest::Client::new()
        .post(ep["url"].as_str().unwrap())
        .bearer_auth(ep["token"].as_str().unwrap())
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "write_file")
        .header("mcp-protocol-version", "2026-07-28")
        .body(body);
    let caller = tokio::spawn(request.send());
    // Give up only once the call is dispatched: dropping the request closes its connection while the tool still runs.
    eventually(|| w.exec_seen.load(Ordering::Relaxed) > 0, "the dispatch").await;
    caller.abort();
    assert!(
        caller.await.is_err_and(|e| e.is_cancelled()),
        "the caller gave up before the tool finished"
    );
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
