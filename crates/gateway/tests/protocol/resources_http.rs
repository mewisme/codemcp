//! Native `resources/*` over the real loopback endpoint. The window is a labelled test double: it answers
//! `resource_read` the way the workspace host does (a page, its checksum and mime type) and records every call it gets,
//! which proves what reaches the workspace and what does not.
#![allow(missing_docs)]

use crate::common::*;
use codemcp_protocol::ErrorCode;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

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

async fn post(m: &Mcp, headers: &[(&str, &str)], body: &Value) -> Value {
    let mut r = reqwest::Client::new()
        .post(&m.url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {}", m.token));
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    r.body(body.to_string())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

fn modern_body(method: &str, params: Value) -> Value {
    let mut p = json!({"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": {"name": "t", "version": "1"}, "io.modelcontextprotocol/clientCapabilities": {}}});
    p.as_object_mut()
        .unwrap()
        .extend(params.as_object().unwrap().clone());
    json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": p})
}

async fn modern(m: &Mcp, method: &str, params: Value) -> Value {
    post(m, &[("mcp-method", method)], &modern_body(method, params)).await
}

async fn read(m: &Mcp, uri: &str) -> Value {
    post(
        m,
        &[("mcp-method", "resources/read"), ("mcp-name", uri)],
        &modern_body("resources/read", json!({"uri": uri})),
    )
    .await
}

type Seen = Arc<Mutex<Vec<Value>>>;

/// A host double: `codemcp://processes/p-big/output` is a two-page resource; `.../mine` is readable; anything else under
/// processes is "not found" exactly as the host reports an unknown or foreign process.
fn window(seen: Seen) -> Responder {
    Arc::new(move |e| {
        seen.lock().unwrap().push(e.payload.clone());
        let tool = e.payload["tool"].as_str().unwrap_or("");
        assert_eq!(
            tool, "resource_read",
            "a resource read reaches the host only as resource_read"
        );
        let uri = e.payload["args"]["uri"].as_str().unwrap_or("").to_owned();
        if uri.ends_with("/foreign") {
            return Some(Err((
                ErrorCode::InvalidRequest,
                "no such process (it may belong to another caller)".into(),
            )));
        }
        if uri.ends_with("/boom") {
            return Some(Err((ErrorCode::Internal, "store failed".into())));
        }
        let (text, sc) = if uri.ends_with("/p-big/output") {
            (
                "first page\n\n[more: offset=10 of 25 bytes]".to_owned(),
                json!({"mimeType": "text/plain", "checksum": "sha256:aa", "totalBytes": 25, "offset": 0, "nextOffset": 10, "complete": false, "sourceComplete": false, "droppedChars": 7, "sourceTruncated": true}),
            )
        } else if uri == "codemcp://git/diff" {
            (
                "diff --git a b\n".to_owned(),
                json!({"mimeType": "text/x-diff", "checksum": "sha256:bb", "totalBytes": 15, "offset": 0, "nextOffset": null, "complete": true}),
            )
        } else {
            (
                "{}".to_owned(),
                json!({"mimeType": "application/json", "checksum": "sha256:cc", "totalBytes": 2, "offset": 0, "nextOffset": null, "complete": true}),
            )
        };
        Some(Ok(
            json!({"content": [{"type": "text", "text": text}], "structuredContent": sc}),
        ))
    })
}

async fn activated(name: &str) -> (codemcp_gateway::run::Running, Mcp, Client, Seen) {
    let dir = temp_state_dir(name);
    let g = start(cfg(&dir)).await.unwrap();
    let seen: Seen = Arc::default();
    let w = Client::connect(&dir, "wa", window(seen.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    (g, mcp_endpoint(&dir), w, seen)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discovery_lists_fixed_resources_and_templates_without_any_object_ids() {
    let (g, m, w, seen) = activated("res-list").await;
    let list = modern(&m, "resources/list", json!({})).await;
    let uris: Vec<&str> = list["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    for want in [
        "codemcp://",
        "codemcp://workspace/info",
        "codemcp://git/diff",
        "codemcp://git/status",
        "codemcp://processes",
        "codemcp://changes",
        "codemcp://problems",
        "codemcp://capabilities",
        "codemcp://help/index",
    ] {
        assert!(uris.contains(&want), "{want} is not listed");
    }
    assert!(
        uris.iter().all(|u| !u.contains('{')),
        "templates are not resources"
    );
    let tpl = modern(&m, "resources/templates/list", json!({})).await;
    let names: Vec<&str> = tpl["result"]["resourceTemplates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uriTemplate"].as_str().unwrap())
        .collect();
    for want in [
        "codemcp://processes/{processId}/output",
        "codemcp://git/commits/{sha}",
        "codemcp://artifacts/{artifactId}",
        "codemcp://skills/{name}/{+path}",
        "codemcp://problems/{problemId}",
    ] {
        assert!(names.contains(&want), "{want} is not a template");
    }
    assert!(
        !uris
            .iter()
            .chain(&names)
            .any(|u| u.starts_with("codemcp://agents")),
        "subagent runs are read with their tools only"
    );
    assert!(tpl["result"]["resourceTemplates"][0]["mimeType"].is_string());
    assert_eq!(
        seen.lock().unwrap().len(),
        0,
        "discovery never touches the workspace"
    );
    drop(w);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_native_read_is_the_resource_read_tool_call_with_the_same_bytes_and_revision() {
    let (g, m, _w, seen) = activated("res-read").await;
    let native = read(&m, "codemcp://git/diff").await;
    let c = &native["result"]["contents"][0];
    assert_eq!(c["mimeType"], "text/x-diff");
    assert_eq!(c["text"], "diff --git a b\n");
    assert_eq!(c["_meta"]["codemcp/checksum"], "sha256:bb");
    assert!(c["_meta"].get("codemcp/partial").is_none());
    {
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["args"]["uri"], "codemcp://git/diff");
        assert_eq!(
            calls[0]["category"], "read",
            "the call is admitted as a Read call"
        );
    }
    let tool = post(
        &m,
        &[("mcp-method", "tools/call"), ("mcp-name", "resource_read")],
        &modern_body(
            "tools/call",
            json!({"name": "resource_read", "arguments": {"uri": "codemcp://git/diff"}}),
        ),
    )
    .await;
    assert_eq!(tool["result"]["content"][0]["text"], c["text"]);
    assert_eq!(
        tool["result"]["structuredContent"]["checksum"],
        c["_meta"]["codemcp/checksum"]
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resource_larger_than_one_page_is_marked_partial_and_never_presented_as_whole() {
    let (g, m, _w, _seen) = activated("res-partial").await;
    let r = read(&m, "codemcp://processes/p-big/output").await;
    let c = &r["result"]["contents"][0];
    assert_eq!(
        c["text"], "first page",
        "the display footer is not part of the bytes"
    );
    assert_eq!(c["_meta"]["codemcp/partial"], true);
    assert_eq!(c["_meta"]["codemcp/nextOffset"], 10);
    assert_eq!(c["_meta"]["codemcp/totalBytes"], 25);
    assert_eq!(c["_meta"]["codemcp/checksum"], "sha256:aa");
    assert_eq!(c["_meta"]["codemcp/continueWith"], "resource_read");
    assert_eq!(c["_meta"]["codemcp/droppedChars"], 7);
    assert_eq!(c["_meta"]["codemcp/sourceComplete"], false);
    assert_eq!(c["_meta"]["codemcp/sourceTruncated"], true);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn foreign_unknown_and_unregistered_references_answer_alike_and_bad_ones_never_reach_the_window()
 {
    let (g, m, w, seen) = activated("res-denied").await;
    let foreign = read(&m, "codemcp://processes/foreign").await;
    assert_eq!(foreign["error"]["code"], -32602);
    assert_eq!(foreign["error"]["message"], "resource not found");
    let reached = w.exec_seen.load(Ordering::Relaxed);
    assert_eq!(reached, 1);
    for bad in [
        "codemcp://processes/%66oreign",
        "codemcp://processes/p/stdin",
        "codemcp://git/diff?x=1",
        "codemcp://processes/../x",
        "codemcp://processes/p1/kill",
        "file:///etc/passwd",
    ] {
        let r = read(&m, bad).await;
        assert_eq!(r["error"]["code"], -32602, "{bad}");
        assert_eq!(r["error"]["message"], "resource not found", "{bad}");
    }
    assert_eq!(
        w.exec_seen.load(Ordering::Relaxed),
        reached,
        "no refused reference reached the workspace"
    );
    let boom = read(&m, "codemcp://processes/boom").await;
    assert!(
        boom["error"]["message"]
            .as_str()
            .unwrap()
            .contains("store failed"),
        "{boom}"
    );
    assert_eq!(seen.lock().unwrap().len(), 2);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_an_active_workspace_a_native_read_fails_and_the_static_catalogue_still_answers() {
    let dir = temp_state_dir("res-inactive");
    let g = start(cfg(&dir)).await.unwrap();
    let m = mcp_endpoint(&dir);
    let r = read(&m, "codemcp://git/diff").await;
    assert!(
        r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("NotActive"),
        "{r}"
    );
    let list = modern(&m, "resources/list", json!({})).await;
    assert!(list["result"]["resources"].as_array().unwrap().len() > 5);
    // the tool catalogue is the gateway's own: it needs no workspace and reaches no window
    let tools = read(&m, "codemcp://tools/resource_read").await;
    let doc: Value =
        serde_json::from_str(tools["result"]["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(doc["name"], "resource_read");
    assert_eq!(
        tools["result"]["contents"][0]["mimeType"],
        "application/json"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn completion_offers_guide_ids_only_and_subscriptions_stay_off() {
    let (g, m, _w, seen) = activated("res-complete").await;
    let d = modern(&m, "server/discover", json!({})).await;
    assert!(d["result"]["capabilities"]["completions"].is_object());
    assert_eq!(
        d["result"]["capabilities"]["resources"],
        json!({"subscribe": false, "listChanged": false})
    );
    let c = modern(&m, "completion/complete", json!({"ref": {"type": "ref/resource", "uri": "codemcp://help/{+topic}"}, "argument": {"name": "topic", "value": "git/"}})).await;
    let values: Vec<&str> = c["result"]["completion"]["values"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(values.contains(&"git/draft"), "{values:?}");
    assert!(values.iter().all(|v| v.starts_with("git/")));
    let p = modern(&m, "completion/complete", json!({"ref": {"type": "ref/resource", "uri": "codemcp://processes/{processId}"}, "argument": {"name": "processId", "value": ""}})).await;
    assert_eq!(
        p["result"]["completion"]["values"],
        json!([]),
        "caller-owned ids are never suggested"
    );
    for method in ["subscriptions/listen", "resources/subscribe"] {
        let s = post(
            &m,
            &[("mcp-method", method)],
            &modern_body(method, json!({"uri": "codemcp://git/diff"})),
        )
        .await;
        assert_eq!(s["error"]["code"], -32601, "{method}");
    }
    assert_eq!(seen.lock().unwrap().len(), 0);
    g.shutdown().await;
}
