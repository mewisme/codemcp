//! The owner methods of the product telemetry and the support report: what is accepted, what is refused, and that a
//! report is metadata only. A test build has no address, so nothing here can leave the machine.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use codemcp_protocol::ErrorCode;
use common::*;
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_owner_methods_refuse_what_they_do_not_know() {
    let dir = temp_state_dir("telemetry-methods");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;

    let unknown = w
        .request(
            "telemetry.configure",
            json!({"enabled": true, "path": "C:/x"}),
        )
        .await;
    assert_eq!(unknown.error.unwrap().code, ErrorCode::InvalidRequest);
    let missing = w.request("telemetry.configure", json!({})).await;
    assert_eq!(missing.error.unwrap().code, ErrorCode::InvalidRequest);
    let ok = w
        .request(
            "telemetry.configure",
            json!({"enabled": false, "channel": "stable", "mode": "local"}),
        )
        .await;
    assert!(ok.error.is_none(), "{:?}", ok.error);
    assert_eq!(ok.payload["enabled"], false);

    // The window may count its own events and nothing else.
    let own = w
        .request(
            "telemetry.record",
            json!({"name": "install.completed", "feature": "win32-x64"}),
        )
        .await;
    assert!(own.error.is_none());
    let gateways = w
        .request("telemetry.record", json!({"name": "operation.completed"}))
        .await;
    assert_eq!(gateways.error.unwrap().code, ErrorCode::InvalidRequest);
    let freetext = w
        .request(
            "telemetry.record",
            json!({"name": "background.completed", "feature": "C:\\Users\\me"}),
        )
        .await;
    assert_eq!(freetext.error.unwrap().code, ErrorCode::InvalidRequest);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_report_lists_the_calls_it_saw_without_who_made_them() {
    let dir = temp_state_dir("telemetry-report");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    w.register("/proj/a").await;
    // One call that fails because no workspace is active: it is still counted, by tool, category and code.
    let mcp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let call = reqwest::Client::new()
        .post(mcp["url"].as_str().unwrap())
        .bearer_auth(mcp["token"].as_str().unwrap())
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "list_files")
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "list_files", "arguments": {}, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}}}).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(call.status(), 200);

    let built = w
        .request("telemetry.report.build", json!({"description": "it broke"}))
        .await;
    assert!(built.error.is_none(), "{:?}", built.error);
    let p = built.payload;
    let files = p["files"].as_array().unwrap();
    let names: Vec<&str> = files.iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["manifest.json", "calls.json", "events.txt"]);
    let all: String = files.iter().map(|f| f["text"].as_str().unwrap()).collect();
    assert!(
        all.contains("list_files") && all.contains("it broke"),
        "{all}"
    );
    let events = files[2]["text"].as_str().unwrap();
    assert!(
        events.contains("operation.completed") && events.contains("not_active"),
        "{events}"
    );
    for secret in [
        mcp["token"].as_str().unwrap(),
        "operationId",
        "argsFingerprint",
        "principal",
    ] {
        assert!(!all.contains(secret), "{secret} must not be in a report");
    }
    assert_eq!(
        p["reportsAvailable"], false,
        "a test build has no reports address"
    );

    // Sending needs an address; without one it says so and sends nothing.
    let id = p["bundleId"].as_str().unwrap();
    let sent = w
        .request("telemetry.report.send", json!({"bundleId": id}))
        .await;
    assert_eq!(sent.error.unwrap().code, ErrorCode::UnsupportedCapability);
    g.shutdown().await;
}
