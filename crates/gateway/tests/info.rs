//! Health facts the editor shows: they must be real, and must never carry secrets.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_info_reports_real_facts_and_no_secrets() {
    let dir = temp_state_dir("info");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", ok_responder()).await;
    let r = w.request("gateway.info", json!({})).await;
    let p = r.payload;
    assert_eq!(p["version"], codemcp_gateway::VERSION);
    assert!(p["toolCount"].as_u64().unwrap() >= 20, "{p}");
    assert!(
        p["mcpVersions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "2026-07-28")
    );
    let bind = p["bindAddress"].as_str().unwrap();
    assert!(bind.starts_with("127.0.0.1:"), "loopback only: {bind}");
    assert_eq!(p["metrics"]["total"], 0);
    assert_eq!(p["browser"]["sessions"], 0);
    let mcp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let token = mcp["token"].as_str().unwrap();
    assert!(
        !p.to_string().contains(token),
        "the MCP token never appears in diagnostics"
    );
    // a failed call is counted as an error
    w.register("/proj/a").await;
    let m = reqwest::Client::new()
        .post(mcp["url"].as_str().unwrap())
        .bearer_auth(token)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "list_files")
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "list_files", "arguments": {}, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}}}).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(m.status(), 200);
    let p2 = w.request("gateway.info", json!({})).await.payload;
    assert_eq!(p2["metrics"]["errors"], 1, "{p2}");
    assert_eq!(p2["metrics"]["byOutcome"]["NotActive"], 1);
    g.shutdown().await;
}
