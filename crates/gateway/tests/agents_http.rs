//! Agent tools and the Tasks extension through the real gateway. The window is a labelled test double that answers
//! `ui.approve` and `host.exec`; the engine itself is covered by the agents crate and the Node end-to-end suite.
#![allow(missing_docs)]
#![allow(clippy::await_holding_lock)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

struct Log {
    tools: Mutex<Vec<String>>,
    prompts: AtomicU64,
}

fn window(allow: bool) -> (Responder, Arc<Log>) {
    let log = Arc::new(Log {
        tools: Mutex::default(),
        prompts: AtomicU64::new(0),
    });
    let l = log.clone();
    let r: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            l.prompts.fetch_add(1, Relaxed);
            let d = if allow { "allowOnce" } else { "deny" };
            Some(Ok(
                json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": d}),
            ))
        }
        _ => {
            let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
            l.tools.lock().unwrap().push(tool.clone());
            let task = json!({"taskId": "agent-1", "status": "working", "createdAt": "2026-01-01T00:00:00Z", "lastUpdatedAt": "2026-01-01T00:00:00Z", "ttlMs": 1000, "pollIntervalMs": 100});
            Some(Ok(match tool.as_str() {
                "agent_spawn" => {
                    json!({"content": [{"type": "text", "text": "Started agent-1"}], "structuredContent": {"agentId": "agent-1", "state": "queued", "_task": task}})
                }
                "agent_task_get" => json!({"content": [], "structuredContent": task}),
                "agent_task_update" | "agent_task_cancel" => {
                    json!({"content": [], "structuredContent": {}})
                }
                _ => {
                    json!({"content": [{"type": "text", "text": "ok"}], "structuredContent": {"agentId": "agent-1", "state": "idle"}})
                }
            }))
        }
    });
    (r, log)
}

struct Mcp {
    url: String,
    token: String,
}
fn mcp(dir: &std::path::Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    }
}
async fn rpc(m: &Mcp, method: &str, name: Option<&str>, params: Value, tasks: bool) -> Value {
    let caps = if tasks {
        json!({"extensions": {"io.modelcontextprotocol/tasks": {}}})
    } else {
        json!({})
    };
    let mut params = params;
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": caps});
    let mut r = reqwest::Client::new()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", method)
        .header("mcp-protocol-version", "2026-07-28");
    if let Some(n) = name {
        r = r.header("mcp-name", n);
    }
    r.body(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()
}
async fn tool(m: &Mcp, name: &str, args: Value, tasks: bool) -> Value {
    rpc(
        m,
        "tools/call",
        Some(name),
        json!({"name": name, "arguments": args}),
        tasks,
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn task_handles_go_only_to_declaring_clients_and_tasks_are_bound_to_the_active_workspace() {
    let dir = temp_state_dir("agents-http");
    let g = start(cfg(&dir)).await.unwrap();
    let (r, log) = window(true);
    let w = Client::connect(&dir, "wa", r).await;
    w.register("/proj/a").await;
    w.activate().await;
    let m = mcp(&dir);

    let discover = rpc(&m, "server/discover", None, json!({}), false).await;
    assert!(
        discover["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/tasks"]
            .is_object()
    );

    let with = tool(
        &m,
        "agent_spawn",
        json!({"provider": "chatgpt-web", "prompt": "analyse"}),
        true,
    )
    .await;
    assert_eq!(with["result"]["resultType"], "task");
    assert_eq!(with["result"]["taskId"], "agent-1");
    let without = tool(
        &m,
        "agent_spawn",
        json!({"provider": "chatgpt-web", "prompt": "analyse"}),
        false,
    )
    .await;
    assert_eq!(without["result"]["resultType"], "complete");
    assert_eq!(without["result"]["structuredContent"]["agentId"], "agent-1");
    assert!(
        without["result"].get("taskId").is_none()
            && without["result"]["structuredContent"]
                .get("_task")
                .is_none(),
        "the internal handle never leaks into a plain result"
    );
    assert_eq!(
        log.prompts.load(Relaxed),
        2,
        "spawning needs approval each time"
    );

    let got = rpc(
        &m,
        "tasks/get",
        Some("agent-1"),
        json!({"taskId": "agent-1"}),
        true,
    )
    .await;
    assert_eq!(
        (
            got["result"]["resultType"].as_str(),
            got["result"]["status"].as_str()
        ),
        (Some("complete"), Some("working"))
    );
    assert_eq!(
        rpc(
            &m,
            "tasks/get",
            Some("agent-1"),
            json!({"taskId": "agent-1"}),
            false
        )
        .await["error"]["code"],
        -32021,
        "no extension, no tasks"
    );
    for method in ["tasks/update", "tasks/cancel"] {
        let ack = rpc(
            &m,
            method,
            Some("agent-1"),
            json!({"taskId": "agent-1", "inputResponses": {}}),
            true,
        )
        .await;
        assert_eq!(ack["result"], json!({"resultType": "complete"}), "{method}");
    }
    assert_eq!(
        log.prompts.load(Relaxed),
        2,
        "task reads and cancellation never prompt"
    );
    // cancelling through the legacy tool needs no approval either; messaging does
    tool(&m, "agent_cancel", json!({"agentId": "agent-1"}), false).await;
    assert_eq!(log.prompts.load(Relaxed), 2);
    tool(
        &m,
        "agent_send",
        json!({"agentId": "agent-1", "message": "more"}),
        false,
    )
    .await;
    assert_eq!(log.prompts.load(Relaxed), 3);
    tool(
        &m,
        "agent_poll",
        json!({"agentIds": ["agent-1"], "timeoutMs": 1000}),
        false,
    )
    .await;
    assert!(
        log.tools
            .lock()
            .unwrap()
            .iter()
            .filter(|t| t.starts_with("agent_task_"))
            .count()
            >= 3
    );

    // the only window goes away: tasks are unreachable, not guessed
    w.close();
    eventually_error(&m).await;
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_spawn_never_reaches_the_host_and_tasks_follow_the_active_window_only() {
    let dir = temp_state_dir("agents-http2");
    let g = start(cfg(&dir)).await.unwrap();
    let (ra, la) = window(false);
    let (rb, lb) = window(true);
    let a = Client::connect(&dir, "wa", ra).await;
    let b = Client::connect(&dir, "wb", rb).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    let m = mcp(&dir);
    let denied = tool(
        &m,
        "agent_spawn",
        json!({"provider": "chatgpt-web", "prompt": "x"}),
        true,
    )
    .await;
    assert_eq!(denied["result"]["isError"], true);
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "ApprovalDenied"
    );
    assert!(
        denied["result"].get("taskId").is_none(),
        "a refused spawn is not a task"
    );
    assert!(la.tools.lock().unwrap().is_empty());
    // tasks/get is routed to whichever window is active NOW (a task of the other workspace is simply unknown there)
    rpc(
        &m,
        "tasks/get",
        Some("agent-1"),
        json!({"taskId": "agent-1"}),
        true,
    )
    .await;
    assert_eq!(la.tools.lock().unwrap().as_slice(), ["agent_task_get"]);
    b.activate().await;
    rpc(
        &m,
        "tasks/get",
        Some("agent-1"),
        json!({"taskId": "agent-1"}),
        true,
    )
    .await;
    assert_eq!(lb.tools.lock().unwrap().as_slice(), ["agent_task_get"]);
    assert_eq!(
        la.tools.lock().unwrap().len(),
        1,
        "the old window never saw the new routing"
    );
    g.shutdown().await;
}

async fn eventually_error(m: &Mcp) {
    for _ in 0..100 {
        let r = rpc(
            m,
            "tasks/get",
            Some("agent-1"),
            json!({"taskId": "agent-1"}),
            true,
        )
        .await;
        if r["error"].is_object() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("tasks stayed reachable without a workspace");
}
