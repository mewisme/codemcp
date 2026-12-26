//! MCP over the real loopback HTTP listener, exercised by the official rmcp client (modern discover lifecycle and
//! legacy initialize lifecycle) plus raw HTTP for security and error behaviour. The window on the other side is a
//! labelled test double that answers `host.exec`; real tool execution is covered by the Node end-to-end suite.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use rmcp::ClientHandler;
use rmcp::ServiceExt;
use rmcp::model::{
    CallToolRequestParams, ClientConfig, ProtocolVersion, ReadResourceRequestParams,
};
use rmcp::service::{ClientLifecycleMode, ClientServiceExt};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Clone, Default)]
struct Handler;
impl ClientHandler for Handler {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::default()
    }
}

struct Mcp {
    url: String,
    token: String,
}

fn mcp_endpoint(dir: &std::path::Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    }
}

fn transport(m: &Mcp) -> StreamableHttpClientTransport<reqwest::Client> {
    StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(m.url.clone()).auth_header(m.token.clone()),
    )
}

fn echo_window() -> Responder {
    Arc::new(|e| {
        let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
        Some(Ok(json!({
            "content": [{"type": "text", "text": format!("ran {tool}")}],
            "structuredContent": {"tool": tool, "caller": e.payload["callerId"], "generation": e.payload["activationGeneration"], "args": e.payload["args"]},
        })))
    })
}

async fn activated(name: &str) -> (codemcp_gateway::run::Running, std::path::PathBuf, Client) {
    let dir = temp_state_dir(name);
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", echo_window()).await;
    w.register("/proj/a").await;
    w.activate().await;
    (g, dir, w)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rmcp_modern_discover_lifecycle_lists_and_calls_the_real_tools() {
    let (g, dir, _w) = activated("rmcp-modern").await;
    let m = mcp_endpoint(&dir);
    let client = Handler
        .serve_with_lifecycle(
            transport(&m),
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
        )
        .await
        .expect("modern lifecycle");
    let info = client.peer_info().expect("server info");
    assert_eq!(
        info.server_info.as_ref().map(|i| i.name.as_str()),
        Some("codemcp")
    );
    let tools = client.list_all_tools().await.unwrap();
    let names: Vec<_> = tools.iter().map(|t| t.name.to_string()).collect();
    let catalogue: Vec<String> = codemcp_gateway::tools::tools()
        .iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(
        names, catalogue,
        "the endpoint serves exactly the catalogue"
    );
    let res = client
        .call_tool(
            CallToolRequestParams::new("read_file")
                .with_arguments(json!({"path": "src/a.txt"}).as_object().unwrap().clone()),
        )
        .await
        .unwrap();
    assert_eq!(res.is_error, Some(false));
    let sc = res.structured_content.unwrap();
    assert_eq!(sc["tool"], "read_file");
    assert_eq!(
        sc["caller"], "local-token",
        "principal comes from the authenticated ingress"
    );
    assert_eq!(sc["args"]["path"], "src/a.txt");
    let r = client
        .read_resource(ReadResourceRequestParams::new("codemcp://workspace/info"))
        .await
        .unwrap();
    assert_eq!(r.contents.len(), 1);
    client.cancel().await.ok();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rmcp_legacy_initialize_lifecycle_negotiates_and_works() {
    let (g, dir, _w) = activated("rmcp-legacy").await;
    let m = mcp_endpoint(&dir);
    let client = Handler
        .serve(transport(&m))
        .await
        .expect("legacy lifecycle");
    assert_eq!(
        client
            .peer_info()
            .unwrap()
            .server_info
            .as_ref()
            .map(|i| i.name.as_str()),
        Some("codemcp")
    );
    let tools = client.list_all_tools().await.unwrap();
    assert_eq!(tools.len(), codemcp_gateway::tools::tools().len());
    let res = client
        .call_tool(CallToolRequestParams::new("workspace_info"))
        .await
        .unwrap();
    assert_eq!(res.is_error, Some(false));
    assert_eq!(res.structured_content.unwrap()["tool"], "workspace_info");
    client.cancel().await.ok();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rmcp_auto_lifecycle_prefers_modern() {
    let (g, dir, _w) = activated("rmcp-auto").await;
    let m = mcp_endpoint(&dir);
    let client = Handler
        .serve_with_lifecycle(
            transport(&m),
            ClientLifecycleMode::Auto {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
                legacy_version: Some(ProtocolVersion::V_2025_11_25),
            },
        )
        .await
        .expect("auto lifecycle");
    assert_eq!(
        client.list_all_tools().await.unwrap().len(),
        codemcp_gateway::tools::tools().len()
    );
    client.cancel().await.ok();
    g.shutdown().await;
}

fn raw(m: &Mcp) -> reqwest::Client {
    let _ = m;
    reqwest::Client::new()
}

async fn post(m: &Mcp, headers: &[(&str, &str)], body: &str) -> reqwest::Response {
    let mut r = raw(m)
        .post(&m.url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    r.body(body.to_owned()).send().await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authentication_origin_and_framing_are_enforced_before_any_dispatch() {
    let (g, dir, w) = activated("http-sec").await;
    let m = mcp_endpoint(&dir);
    let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#;
    let bearer = format!("Bearer {}", m.token);
    let ok = [("authorization", bearer.as_str()), ("mcp-method", "ping")];

    assert_eq!(
        post(&m, &[("mcp-method", "ping")], ping).await.status(),
        401,
        "no token"
    );
    assert_eq!(
        post(
            &m,
            &[("authorization", "Bearer nope"), ("mcp-method", "ping")],
            ping
        )
        .await
        .status(),
        401,
        "wrong token"
    );
    assert_eq!(
        post(
            &m,
            &[
                ("authorization", &format!("bearer {}", m.token)),
                ("mcp-method", "ping")
            ],
            ping
        )
        .await
        .status(),
        401,
        "scheme is case-sensitive here"
    );
    assert_eq!(post(&m, &ok, ping).await.status(), 200);

    // DNS rebinding: a hostile page resolving to 127.0.0.1 sends a foreign Origin / Host
    let mut evil_origin = ok.to_vec();
    evil_origin.push(("origin", "https://evil.example"));
    assert_eq!(post(&m, &evil_origin, ping).await.status(), 403);
    let mut local_origin = ok.to_vec();
    local_origin.push(("origin", "http://localhost:5173"));
    assert_eq!(
        post(&m, &local_origin, ping).await.status(),
        200,
        "loopback origins are fine"
    );
    let mut evil_host = ok.to_vec();
    evil_host.push(("host", "evil.example"));
    let r = raw(&m)
        .post(&m.url)
        .header("content-type", "application/json")
        .header("authorization", &bearer)
        .header("mcp-method", "ping")
        .header("host", "evil.example")
        .body(ping)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 403);

    // framing
    let r = raw(&m)
        .post(&m.url)
        .header("authorization", &bearer)
        .header("content-type", "text/plain")
        .body(ping)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 415);
    let r = raw(&m)
        .get(&m.url)
        .header("authorization", &bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 405, "no GET stream endpoint");
    let big = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"ping","params":{{"x":"{}"}}}}"#,
        "a".repeat(1_100_000)
    );
    let r = raw(&m)
        .post(&m.url)
        .header("authorization", &bearer)
        .header("content-type", "application/json")
        .body(big)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 413);
    // unauthenticated requests never reach the window
    assert_eq!(w.exec_seen.load(std::sync::atomic::Ordering::Relaxed), 0);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_errors_map_to_the_documented_http_statuses() {
    let (g, dir, _w) = activated("http-proto").await;
    let m = mcp_endpoint(&dir);
    let bearer = format!("Bearer {}", m.token);
    let a = [("authorization", bearer.as_str())];
    let meta = |v: &str| format!(r#""_meta":{{"io.modelcontextprotocol/protocolVersion":"{v}"}}"#);

    let r = post(
        &m,
        &[a[0], ("mcp-method", "tools/list")],
        &format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{{}}}}}"#,
            meta("2031-01-01")
        ),
    )
    .await;
    assert_eq!(r.status(), 400);
    assert_eq!(r.json::<Value>().await.unwrap()["error"]["code"], -32022);

    let r = post(
        &m,
        &[
            a[0],
            ("mcp-method", "tools/list"),
            ("mcp-protocol-version", "2025-11-25"),
        ],
        &format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{{}}}}}"#,
            meta("2026-07-28")
        ),
    )
    .await;
    assert_eq!(
        (
            r.status().as_u16(),
            r.json::<Value>().await.unwrap()["error"]["code"].as_i64()
        ),
        (400, Some(-32020))
    );

    let r = post(
        &m,
        &[a[0], ("mcp-method", "tasks/get")],
        &format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{{"taskId":"x",{}}}}}"#,
            meta("2026-07-28")
        ),
    )
    .await;
    assert_eq!(
        (
            r.status().as_u16(),
            r.json::<Value>().await.unwrap()["error"]["code"].as_i64()
        ),
        (400, Some(-32021)),
        "a client that did not declare the Tasks extension cannot use task methods"
    );

    let r = post(
        &m,
        &[a[0]],
        r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#,
    )
    .await;
    assert_eq!(r.status(), 400, "legacy request without a session");
    let r = post(
        &m,
        &[a[0], ("mcp-session-id", "bogus")],
        r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#,
    )
    .await;
    assert_eq!(r.status(), 404);
    let r = post(
        &m,
        &[a[0]],
        r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{}}"#,
    )
    .await;
    assert_eq!(r.status(), 202);
    assert!(r.bytes().await.unwrap().is_empty());
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tools_reject_when_nothing_is_active_and_after_a_handoff_never_run_in_the_new_workspace() {
    let dir = temp_state_dir("http-active");
    let g = start(cfg(&dir)).await.unwrap();
    let m = mcp_endpoint(&dir);
    let a = Client::connect(&dir, "wa", echo_window()).await;
    let b = Client::connect(&dir, "wb", echo_window()).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    let client = Handler
        .serve_with_lifecycle(
            transport(&m),
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
        )
        .await
        .unwrap();

    let res = client
        .call_tool(CallToolRequestParams::new("workspace_info"))
        .await
        .unwrap();
    assert_eq!(res.is_error, Some(true));
    assert_eq!(
        res.structured_content.unwrap()["error"]["code"],
        "NotActive",
        "no workspace active: rejected clearly"
    );
    assert_eq!(
        a.exec_seen.load(std::sync::atomic::Ordering::Relaxed)
            + b.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    a.activate().await;
    let first = client
        .call_tool(CallToolRequestParams::new("workspace_info"))
        .await
        .unwrap();
    assert_eq!(first.is_error, Some(false));
    assert_eq!(
        (
            a.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
            b.exec_seen.load(std::sync::atomic::Ordering::Relaxed)
        ),
        (1, 0)
    );
    let gen_a = first.structured_content.unwrap()["generation"]
        .as_u64()
        .unwrap();

    b.activate().await;
    let second = client
        .call_tool(CallToolRequestParams::new("workspace_info"))
        .await
        .unwrap();
    let sc = second.structured_content.unwrap();
    assert!(
        sc["generation"].as_u64().unwrap() > gen_a,
        "the new call is bound to the new generation"
    );
    assert_eq!(
        (
            a.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
            b.exec_seen.load(std::sync::atomic::Ordering::Relaxed)
        ),
        (1, 1),
        "each call ran only in the workspace active when it was admitted"
    );
    client.cancel().await.ok();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invalid_tool_arguments_never_reach_the_window() {
    let (g, dir, w) = activated("http-args").await;
    let m = mcp_endpoint(&dir);
    let client = Handler
        .serve_with_lifecycle(
            transport(&m),
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
        )
        .await
        .unwrap();
    for args in [
        json!({}),
        json!({"path": 5}),
        json!({"path": ""}),
        json!({"path": "a", "extra": 1}),
        json!({"path": "a", "maxBytes": 99_999_999}),
        json!({"path": "a", "root": -1}),
    ] {
        let r = client
            .call_tool(
                CallToolRequestParams::new("read_file")
                    .with_arguments(args.as_object().unwrap().clone()),
            )
            .await;
        assert!(r.is_err(), "{args} must be a protocol error");
    }
    assert!(
        client
            .call_tool(CallToolRequestParams::new("no_such_tool"))
            .await
            .is_err(),
        "unknown tools do not exist"
    );
    assert_eq!(w.exec_seen.load(std::sync::atomic::Ordering::Relaxed), 0);
    client.cancel().await.ok();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_listener_is_loopback_only() {
    let dir = temp_state_dir("http-bind");
    let g = start(cfg(&dir)).await.unwrap();
    assert!(
        g.local_http
            .bind_address()
            .unwrap()
            .starts_with("127.0.0.1:")
    );
    assert!(mcp_endpoint(&dir).url.starts_with("http://127.0.0.1:"));
    g.shutdown().await;
    assert!(
        !dir.join("mcp-endpoint.json").exists(),
        "the token file is removed on shutdown"
    );
}
