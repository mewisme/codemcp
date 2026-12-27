//! The `model-api` backend end to end: the real gateway, the real MCP pipeline and manager, and a labelled local test
//! double of an OpenAI Chat Completions server that replays scripted streams (text, tool calls, errors, a stream that
//! never ends) and records what it was asked. Nothing leaves the machine.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use codemcp_gateway::managed::Seams;
use codemcp_protocol::ErrorCode;
use common::eventually;
use managed_support::*;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const KEY_A: &str = "sk-test-secret-alpha";
const KEY_B: &str = "sk-test-secret-beta";
const HEADER_VALUE: &str = "org-test-secret-header";

// ---- TEST DOUBLE: an OpenAI Chat Completions server ------------------------------------------------------------------

#[derive(Clone)]
enum Reply {
    /// 200 SSE, one chunked body.
    Sse(String),
    /// A status with a JSON body and headers.
    Status(u16, Vec<(&'static str, &'static str)>, &'static str),
    /// 200 SSE with one delta, then silence until the client hangs up.
    Hang,
}

#[derive(Clone, Debug)]
struct Seen {
    path: String,
    authorization: Option<String>,
    org: Option<String>,
    body: Value,
}

struct Double {
    base: String,
    script: Arc<Mutex<VecDeque<Reply>>>,
    seen: Arc<Mutex<Vec<Seen>>>,
    gone: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Double {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Double {
    async fn start(replies: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let script = Arc::new(Mutex::new(VecDeque::from(replies)));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let gone = Arc::new(AtomicBool::new(false));
        let (s, n, g) = (script.clone(), seen.clone(), gone.clone());
        let task = tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else {
                    return;
                };
                let (s, n, g) = (s.clone(), n.clone(), g.clone());
                tokio::spawn(async move {
                    let _ = serve(sock, s, n, g).await;
                });
            }
        });
        Self {
            base,
            script,
            seen,
            gone,
            task,
        }
    }

    fn chats(&self) -> Vec<Seen> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.path.ends_with("/chat/completions"))
            .cloned()
            .collect()
    }

    fn remaining(&self) -> usize {
        self.script.lock().unwrap().len()
    }
}

fn chunk(text: &str) -> Vec<u8> {
    format!("{:x}\r\n{text}\r\n", text.len()).into_bytes()
}

async fn serve(
    mut sock: TcpStream,
    script: Arc<Mutex<VecDeque<Reply>>>,
    seen: Arc<Mutex<Vec<Seen>>>,
    gone: Arc<AtomicBool>,
) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let head_end = loop {
        let mut tmp = [0u8; 4096];
        let n = sock.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("");
    let path = first.split_whitespace().nth(1).unwrap_or("").to_owned();
    let header = |name: &str| {
        head.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_owned())
        })
    };
    let len: usize = header("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < head_end + len {
        let mut tmp = [0u8; 4096];
        let n = sock.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body: Value = serde_json::from_slice(&buf[head_end..]).unwrap_or(Value::Null);
    seen.lock().unwrap().push(Seen {
        path: path.clone(),
        authorization: header("authorization"),
        org: header("openai-organization"),
        body,
    });
    if path.ends_with("/models") {
        let body = r#"{"object":"list","data":[{"id":"test-model","object":"model"}]}"#;
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        return sock.write_all(head.as_bytes()).await;
    }
    let reply = script.lock().unwrap().pop_front();
    match reply {
        None => {
            sock.write_all(b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await
        }
        Some(Reply::Status(code, headers, body)) => {
            let mut head = format!("HTTP/1.1 {code} Test\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            head.push_str(body);
            sock.write_all(head.as_bytes()).await
        }
        Some(Reply::Sse(text)) => {
            sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n").await?;
            sock.write_all(&chunk(&text)).await?;
            sock.write_all(b"0\r\n\r\n").await
        }
        Some(Reply::Hang) => {
            sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n").await?;
            sock.write_all(&chunk(&data(&[json!({"id":"c","choices":[{"index":0,"delta":{"role":"assistant","content":"thinking"},"finish_reason":null}]})]))).await?;
            loop {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if sock.write_all(&chunk(": keepalive\n\n")).await.is_err() {
                    gone.store(true, Ordering::SeqCst);
                    return Ok(());
                }
            }
        }
    }
}

fn data(events: &[Value]) -> String {
    events.iter().map(|e| format!("data: {e}\n\n")).collect()
}

/// A model turn that calls one tool (after an optional sentence).
fn tool_turn(call_id: &str, name: &str, args: &Value, text: Option<&str>) -> Reply {
    let mut events = vec![
        json!({"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":text.unwrap_or("")},"finish_reason":null}]}),
    ];
    events.push(json!({"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":call_id,"type":"function","function":{"name":name,"arguments":args.to_string()}}]},"finish_reason":null}]}));
    events.push(json!({"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}));
    events.push(json!({"id":"c1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}));
    Reply::Sse(data(&events) + "data: [DONE]\n\n")
}

fn complete_turn() -> Reply {
    tool_turn(
        "call_done",
        "agent_complete",
        &json!({"status": "completed", "summary": "read a.txt", "resultMarkdown": "all fine"}),
        None,
    )
}

fn rate_limited() -> Reply {
    Reply::Status(
        429,
        vec![("retry-after", "1")],
        r#"{"error":{"message":"slow down","type":"rate_limit_error"}}"#,
    )
}

// ---- setup -------------------------------------------------------------------------------------------------------------

/// Replaces an endpoint the way an editor does: with the revision it read.
async fn replace_endpoint(h: &Harness, def: Value) {
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    let seen = list["endpoints"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == def["id"])
        .unwrap()["revision"]
        .clone();
    h.ipc(
        "managed.endpoint.upsert",
        json!({"endpoint": def, "expectedRevision": seen}),
    )
    .await;
}

#[tokio::test]
async fn a_change_needs_the_revision_it_was_made_from() {
    let api = Double::start(vec![]).await;
    let h = harness(Opts::new("n-revision", Seams::default())).await;
    let def = endpoint("alpha", &api.base);
    let made = h
        .ipc(
            "managed.endpoint.upsert",
            json!({"endpoint": def, "create": true}),
        )
        .await;
    let seen = made["endpoints"][0]["revision"].clone();
    assert!(made["templates"][0]["revision"].is_string(), "{made}");

    let blind = h
        .win
        .request("managed.endpoint.upsert", json!({"endpoint": def}))
        .await;
    assert_eq!(blind.error.unwrap().code, ErrorCode::InvalidRequest);
    let mut renamed = def.clone();
    renamed["label"] = json!("Changed");
    let changed = h
        .ipc(
            "managed.endpoint.upsert",
            json!({"endpoint": renamed, "expectedRevision": seen}),
        )
        .await;
    assert_ne!(changed["endpoints"][0]["revision"], seen);
    for (method, params) in [
        (
            "managed.endpoint.upsert",
            json!({"endpoint": def, "expectedRevision": seen}),
        ),
        (
            "managed.endpoint.remove",
            json!({"id": "alpha", "expectedRevision": seen}),
        ),
    ] {
        let r = h.win.request(method, params).await;
        assert_eq!(r.error.unwrap().code, ErrorCode::Conflict, "{method}");
    }
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    assert_eq!(list["endpoints"][0]["label"], "Changed");

    h.ipc(
        "managed.endpoint.remove",
        json!({"id": "alpha", "expectedRevision": list["endpoints"][0]["revision"]}),
    )
    .await;
    let r = h
        .win
        .request(
            "managed.endpoint.upsert",
            json!({"endpoint": def, "expectedRevision": seen}),
        )
        .await;
    assert!(r.error.is_some(), "a deleted endpoint is not recreated");
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    assert_eq!(list["endpoints"], json!([]));
}

#[tokio::test]
async fn a_secret_typed_for_another_destination_is_a_conflict() {
    let api = Double::start(vec![]).await;
    let h = harness(Opts::new("n-moved", Seams::default())).await;
    h.ipc(
        "managed.endpoint.upsert",
        json!({"endpoint": endpoint("alpha", &api.base), "create": true}),
    )
    .await;
    for (method, mut params) in [
        (
            "managed.endpoint.setCredential",
            json!({"account": "k1", "secret": KEY_A}),
        ),
        (
            "managed.endpoint.setHeader",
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

fn endpoint(id: &str, base: &str) -> Value {
    json!({
        "id": id, "label": id.to_uppercase(), "family": "openai-chat", "baseUrl": base,
        "headers": [{"name": "OpenAI-Organization"}],
        "accounts": [{"label": "k1", "maxConcurrent": 1}],
        "models": [{"id": "test-model", "capabilities": {"tools": true}}],
    })
}

async fn add_endpoint(h: &Harness, id: &str, double: &Double, key: &str) {
    h.ipc(
        "managed.endpoint.upsert",
        json!({"endpoint": endpoint(id, &double.base), "create": true}),
    )
    .await;
    h.ipc(
        "managed.endpoint.setCredential",
        json!({"endpoint": id, "account": "k1", "secret": key, "family": "openai-chat", "baseUrl": double.base}),
    )
    .await;
    h.ipc(
        "managed.endpoint.setHeader",
        json!({
            "endpoint": id, "name": "openai-organization", "value": HEADER_VALUE,
            "family": "openai-chat", "baseUrl": double.base,
        }),
    )
    .await;
}

/// A gateway with the model-API backend on, one endpoint per double (in the order given) routed for coding.
async fn setup(name: &'static str, doubles: &[(&str, &Double, &str)], ceiling: &[&str]) -> Harness {
    setup_with(name, doubles, ceiling, Seams::default()).await
}

async fn setup_with(
    name: &'static str,
    doubles: &[(&str, &Double, &str)],
    ceiling: &[&str],
    seams: Seams,
) -> Harness {
    let h = harness(Opts::new(name, seams)).await;
    h.ipc(
        "managed.configure",
        json!({"backend": "model-api", "patch": {"enabled": true, "scopeCeiling": ceiling}}),
    )
    .await;
    for (id, d, key) in doubles {
        add_endpoint(&h, id, d, key).await;
    }
    let refs: Vec<Value> = doubles
        .iter()
        .map(|(id, _, _)| json!({"endpoint": id, "model": "test-model"}))
        .collect();
    h.ipc(
        "managed.routing.set",
        json!({"workloads": {"coding": refs}}),
    )
    .await;
    h
}

async fn spawn(mcp: &Mcp, extra: Value) -> (String, Value) {
    let mut args = json!({"provider": "model-api", "prompt": "Read a.txt and report what it says.", "automation": "unattended", "scopes": ["read"]});
    for (k, v) in extra.as_object().unwrap() {
        args[k] = v.clone();
    }
    let r = mcp.call("agent_spawn", args).await;
    assert!(!is_error(&r), "{}", text(&r));
    (structured(&r)["agentId"].as_str().unwrap().to_owned(), r)
}

async fn audit(h: &Harness) -> Vec<Value> {
    h.ipc("audit.list", json!({"limit": 500})).await["events"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

/// Every place a secret could leak to: the owner's views, the audit, the agent as the parent sees it.
async fn assert_no_secret(h: &Harness, mcp: &Mcp, id: &str) {
    let mut all = vec![
        h.ipc("managed.status", json!({})).await,
        h.ipc("managed.endpoint.list", json!({})).await,
        h.ipc("agents.managed.get", json!({"agentId": id})).await,
        h.ipc("agents.managed.list", json!({})).await,
        json!({"audit": audit(h).await}),
        mcp.call("agent_get", json!({"agentId": id})).await,
    ];
    all.push(json!({"prompts": h.log.prompts.lock().unwrap().clone()}));
    let text = serde_json::to_string(&all).unwrap();
    for secret in [KEY_A, KEY_B, HEADER_VALUE, "test-secret"] {
        assert!(!text.contains(secret), "{secret} leaked into a view");
    }
}

// ---- tests ---------------------------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_reads_a_file_through_the_pipeline_and_completes() {
    let api = Double::start(vec![
        tool_turn(
            "call_1",
            "read_file",
            &json!({"path": "a.txt"}),
            Some("Looking at a.txt"),
        ),
        complete_turn(),
    ])
    .await;
    let h = setup("n-happy", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, spawned) = spawn(&mcp, json!({})).await;
    assert!(text(&spawned).contains("model API"), "{}", text(&spawned));

    // What the owner was asked: the host the task goes to, the model, the budget, and that file contents leave.
    let prompt = h.log.prompts.lock().unwrap()[0].clone();
    let shown = prompt["summary"].to_string();
    let host = api
        .base
        .trim_start_matches("http://")
        .trim_end_matches("/v1");
    assert!(shown.contains(host), "{shown}");
    assert!(
        shown.contains("test-model") && shown.contains("Budget"),
        "{shown}"
    );
    assert!(shown.contains("leave this machine"), "{shown}");

    let v = h.wait_state(&id, &["completed", "failed", "idle"]).await;
    assert_ne!(v["state"], "failed", "{v}");
    assert_eq!(
        h.log.count("read_file"),
        1,
        "the call reached the host through the pipeline"
    );

    // Route and usage are on the attempt; the provider got the key and the header, once per request.
    let attempt = &v["attempts"][0];
    assert_eq!(attempt["backend"], "model-api");
    assert_eq!(attempt["route"]["endpoint"], "alpha");
    assert_eq!(attempt["route"]["model"], "test-model");
    assert_eq!(attempt["route"]["account"], "k1");
    assert_eq!(attempt["usage"]["requests"], 2, "{attempt}");
    assert!(attempt["usage"]["inputTokens"].as_u64().unwrap() > 0);
    let chats = api.chats();
    assert_eq!(chats.len(), 2);
    assert_eq!(
        chats[0].authorization.as_deref(),
        Some(&format!("Bearer {KEY_A}")[..])
    );
    assert_eq!(chats[0].org.as_deref(), Some(HEADER_VALUE));
    assert_eq!(chats[0].body["model"], "test-model");
    // The task and the system prompt reached the model; the file result came back as a tool message.
    let sent = chats[1].body["messages"].to_string();
    assert!(
        sent.contains("Read a.txt") && sent.contains("ran read_file"),
        "{sent}"
    );
    assert!(
        sent.contains("managed agent of CodeMCP"),
        "the system prompt is the guide's"
    );
    let tools: Vec<&str> = chats[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect();
    for offered in [
        "read_file",
        "agent_complete",
        "agent_reasoning",
        "agent_checkpoint",
    ] {
        assert!(tools.contains(&offered), "{offered} is offered");
    }
    for refused in [
        "write_file",
        "run_command",
        "agent_spawn",
        "agent_get",
        "agent_claim",
        "browser_open",
    ] {
        assert!(
            !tools.contains(&refused),
            "{refused} must not be offered to a read-scoped agent"
        );
    }

    // The progress line and the completion are the manager's records.
    let done = mcp.call("agent_get", json!({"agentId": id})).await;
    assert_eq!(
        structured(&done)["summary"],
        "read a.txt",
        "{}",
        text(&done)
    );
    assert!(
        v["progress"]["reasoning"]
            .to_string()
            .contains("Looking at a.txt")
    );

    // The trail: every call carries the agent and the synthetic principal.
    let events = audit(&h).await;
    let mine: Vec<&Value> = events
        .iter()
        .filter(|e| e["agentId"] == id.as_str())
        .collect();
    assert!(mine.iter().any(|e| e["tool"] == "read_file"), "{events:?}");
    assert!(mine.iter().any(|e| e["tool"] == "agent_complete"));
    for e in &mine {
        assert_eq!(e["principal"], format!("model-api:{id}"), "{e}");
    }
    assert_no_secret(&h, &mcp, &id).await;
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rate_limited_endpoint_fails_over_to_the_next_one_of_the_routing() {
    let first = Double::start(vec![rate_limited()]).await;
    let second = Double::start(vec![complete_turn()]).await;
    let h = setup(
        "n-failover",
        &[("alpha", &first, KEY_A), ("beta", &second, KEY_B)],
        &["read"],
    )
    .await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({})).await;
    let v = h.wait_state(&id, &["completed", "failed", "idle"]).await;
    assert_ne!(v["state"], "failed", "{v}");
    assert_eq!(first.chats().len(), 1, "the first endpoint was tried once");
    assert_eq!(
        second.chats().len(),
        1,
        "and the next one finished the work"
    );
    assert_eq!(
        second.chats()[0].authorization.as_deref(),
        Some(&format!("Bearer {KEY_B}")[..])
    );
    let last = v["attempts"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["route"]["endpoint"], "beta", "{v}");
    // The cooldown of the limited account shows in the owner's list.
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    let alpha = &list["endpoints"][0]["accounts"][0]["health"];
    assert_eq!(alpha["state"], "cooling", "{list}");
    assert_no_secret(&h, &mcp, &id).await;
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_policy_and_the_scopes_decide_which_tools_the_model_can_even_name() {
    let api = Double::start(vec![
        // The model tries tools it was not offered; each comes back as an error and nothing runs.
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "x.txt", "content": "x"}),
            None,
        ),
        tool_turn(
            "c2",
            "agent_spawn",
            &json!({"prompt": "more", "automation": "unattended"}),
            None,
        ),
        tool_turn("c3", "run_command", &json!({"command": "ls"}), None),
        tool_turn("c4", "read_file", &json!({"path": "src/a.ts"}), None),
        complete_turn(),
    ])
    .await;
    let h = setup("n-policy", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(
        &mcp,
        json!({"scopes": ["read", "write"], "policy": {"tools": {"allow": ["read_file", "workspace_info"]}, "paths": {"read": ["src/**"]}}}),
    )
    .await;
    h.wait_state(&id, &["completed", "failed", "idle"]).await;
    assert_eq!(h.log.count("write_file"), 0);
    assert_eq!(h.log.count("run_command"), 0);
    assert!(
        h.log
            .prompts
            .lock()
            .unwrap()
            .iter()
            .all(|p| p["tool"] == "agent_spawn"),
        "nobody was asked about the tools it could not use"
    );
    let list = h.ipc("agents.managed.list", json!({})).await;
    assert_eq!(list["total"], 1, "the model started no agent");
    let chats = api.chats();
    let offered: Vec<&str> = chats[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect();
    assert!(
        offered.contains(&"read_file")
            && !offered.contains(&"write_file")
            && !offered.contains(&"run_command")
    );
    assert!(
        chats[1].body["messages"]
            .to_string()
            .contains("unknown tool")
    );
    // The path policy travels with the call; the host enforces it at the file boundary.
    let exec = h.log.exec.lock().unwrap().clone();
    let read = exec
        .iter()
        .find(|p| p["tool"] == "read_file")
        .expect("the allowed read ran");
    assert!(read["pathPolicy"]["layers"].is_array(), "{read}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_effectful_call_asks_the_owner_with_the_agent_and_its_principal() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "out.txt", "content": "hello"}),
            None,
        ),
        complete_turn(),
    ])
    .await;
    let h = setup("n-approval", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({"scopes": ["read", "write"]})).await;
    h.wait_state(&id, &["completed", "failed", "idle"]).await;
    let prompts = h.log.prompts.lock().unwrap().clone();
    let write = prompts
        .iter()
        .find(|p| p["tool"] == "write_file")
        .unwrap_or_else(|| panic!("the owner was asked: {prompts:?}"));
    assert_eq!(write["agentId"], id.as_str());
    assert_eq!(write["principal"], format!("model-api:{id}"));
    assert_eq!(write["transport"], "model-api");
    assert_eq!(h.log.count("write_file"), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_write_is_an_error_for_the_model_and_nothing_runs() {
    let api = Double::start(vec![
        tool_turn(
            "c1",
            "write_file",
            &json!({"path": "out.txt", "content": "hello"}),
            None,
        ),
        complete_turn(),
    ])
    .await;
    let h = setup("n-denied", &[("alpha", &api, KEY_A)], &["read", "write"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({"scopes": ["read", "write"]})).await;
    // Spawn is approved; from here the owner denies everything.
    h.allow.store(false, Ordering::SeqCst);
    h.wait_state(&id, &["completed", "failed", "idle"]).await;
    assert_eq!(h.log.count("write_file"), 0);
    let second = api.chats()[1].body["messages"].to_string();
    assert!(second.contains("ApprovalDenied"), "{second}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_mid_stream_ends_the_agent_cancelled_and_hangs_up() {
    let api = Double::start(vec![Reply::Hang]).await;
    let h = setup("n-cancel", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({})).await;
    eventually(|| !api.chats().is_empty(), "the model was asked").await;
    let out = h.ipc("agents.managed.cancel", json!({"agentId": id})).await;
    assert_eq!(out["state"], "cancelled", "{out}");
    for _ in 0..200 {
        if api.gone.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        api.gone.load(Ordering::SeqCst),
        "the connection to the endpoint was closed"
    );
    assert_eq!(h.managed_get(&id).await["state"], "cancelled");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_provider_auth_error_is_final_and_disables_the_account() {
    let api = Double::start(vec![Reply::Status(
        401,
        vec![],
        r#"{"error":{"message":"bad key","type":"invalid_request_error"}}"#,
    )])
    .await;
    let h = setup("n-auth", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({})).await;
    let v = h.wait_state(&id, &["failed"]).await;
    assert_eq!(
        api.chats().len(),
        1,
        "an authentication failure is not retried"
    );
    assert!(
        v["statusReason"].to_string().contains("provider_auth"),
        "{v}"
    );
    // The account is disabled, which the list shows; the key is still never shown.
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    assert_eq!(
        list["endpoints"][0]["accounts"][0]["health"]["state"], "disabled",
        "{list}"
    );
    assert_no_secret(&h, &mcp, &id).await;
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_backend_is_optional_not_ready_without_a_credential_and_refused_when_unroutable() {
    let api = Double::start(vec![]).await;
    let h = harness(Opts::new("n-ready", Seams::default())).await;
    let status = h.ipc("managed.status", json!({})).await;
    let b = status["backends"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == "model-api")
        .unwrap()
        .clone();
    assert_eq!(
        (b["enabled"].clone(), b["ready"].clone(), b["kind"].clone()),
        (json!(false), json!(false), json!("native"))
    );
    assert_eq!(b["terms"]["needsAcknowledge"], false);
    assert_eq!(b["scopeCeiling"], json!(["read"]));

    // Enabling needs nothing but the setting, and ceiling never takes control.
    let bad = h
        .win
        .request(
            "managed.configure",
            json!({"backend": "model-api", "patch": {"scopeCeiling": ["control"]}}),
        )
        .await;
    assert!(bad.error.is_some());
    h.ipc(
        "managed.configure",
        json!({"backend": "model-api", "patch": {"enabled": true}}),
    )
    .await;
    let mcp = h.local_mcp().init().await;
    let refused = |r: &Value| is_error(r) && text(r).contains("model-api");
    let r = mcp
        .call(
            "agent_spawn",
            json!({"provider": "model-api", "prompt": "x", "automation": "unattended"}),
        )
        .await;
    assert!(refused(&r), "{}", text(&r));
    assert!(
        text(&r).contains("no endpoint with a credential"),
        "{}",
        text(&r)
    );

    // With an endpoint and a key but no routing, and no model the gateway can vouch for itself (nothing entered by
    // hand, and the list does not say the model takes tools), the spawn cannot be described to the owner.
    add_endpoint(&h, "alpha", &api, KEY_A).await;
    let mut bare = endpoint("alpha", &api.base);
    bare["models"] = json!([]);
    replace_endpoint(&h, bare).await;
    let r = mcp
        .call(
            "agent_spawn",
            json!({"provider": "model-api", "prompt": "x", "automation": "unattended"}),
        )
        .await;
    assert!(refused(&r), "{}", text(&r));
    assert!(
        text(&r).contains("no models configured for workload coding"),
        "{}",
        text(&r)
    );
    assert!(
        h.log.prompts.lock().unwrap().is_empty(),
        "nobody was asked about a spawn that cannot run"
    );

    replace_endpoint(&h, endpoint("alpha", &api.base)).await;

    // The endpoint's own test lists models with the key and never echoes it; discovery fills the model cache.
    let t = h
        .ipc("managed.endpoint.test", json!({"endpoint": "alpha"}))
        .await;
    assert_eq!(
        (t["ok"].clone(), t["modelCount"].clone()),
        (json!(true), json!(1)),
        "{t}"
    );
    let d = h
        .ipc("managed.endpoint.discover", json!({"endpoint": "alpha"}))
        .await;
    let models = d["models"].as_array().unwrap();
    assert!(
        models
            .iter()
            .any(|m| m["id"] == "test-model" && m["source"] == "override"),
        "{d}"
    );
    assert!(!t.to_string().contains(KEY_A) && !d.to_string().contains(KEY_A));
    let seen = api.seen.lock().unwrap().clone();
    assert!(
        seen.iter()
            .all(|s| s.authorization.as_deref() == Some(&format!("Bearer {KEY_A}")[..]))
    );

    // A bad request never half-applies.
    let r = h.win.request("managed.endpoint.upsert", json!({"create": true, "endpoint": {"id": "Bad Id", "label": "x", "family": "openai-chat", "baseUrl": "https://h/v1", "accounts": [{"label": "a"}]}})).await;
    assert!(r.error.is_some());
    let r = h.win.request("managed.endpoint.upsert", json!({"create": true, "endpoint": {"id": "web", "label": "x", "family": "openai-chat", "baseUrl": "http://example.com/v1", "accounts": [{"label": "a"}]}})).await;
    assert!(r.error.is_some(), "plain http is only for loopback");
    let r = h
        .win
        .request(
            "managed.routing.set",
            json!({"workloads": {"coding": [{"endpoint": "nowhere", "model": "m"}]}}),
        )
        .await;
    assert!(r.error.is_some());
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    assert_eq!(list["endpoints"].as_array().unwrap().len(), 1);

    // Templates and the removal preview are owner requests of their own; a save that did not see the current
    // routing is a conflict.
    let lab = json!({"id": "lab", "label": "Lab", "family": "openai-chat", "baseUrl": "https://lab.example/v1"});
    let v = h
        .ipc(
            "managed.template.upsert",
            json!({"template": lab, "create": true}),
        )
        .await;
    assert!(
        v["templates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "lab" && t["builtIn"] == false),
        "{v}"
    );
    h.ipc("managed.template.remove", json!({"id": "lab"})).await;
    let p = h
        .ipc("managed.endpoint.removePreview", json!({"id": "alpha"}))
        .await;
    assert_eq!(
        p["accounts"],
        json!([{"label": "k1", "hasKey": true}]),
        "{p}"
    );
    let r = h
        .win
        .request(
            "managed.routing.set",
            json!({"workloads": {}, "revision": v["routing"]["revision"].as_u64().unwrap() + 1}),
        )
        .await;
    assert_eq!(
        r.error.map(|e| e.code.to_string()).as_deref(),
        Some("Conflict")
    );
    assert_eq!(api.remaining(), 0);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn credentials_are_forgotten_by_a_restart_and_endpoints_are_not() {
    let api = Double::start(vec![]).await;
    let dir = common::temp_state_dir("n-restart");
    {
        let h = harness_in(dir.clone(), Opts::new("n-restart", Seams::default())).await;
        h.ipc(
            "managed.configure",
            json!({"backend": "model-api", "patch": {"enabled": true}}),
        )
        .await;
        add_endpoint(&h, "alpha", &api, KEY_A).await;
        let list = h.ipc("managed.endpoint.list", json!({})).await;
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
    let h = harness_in(dir, Opts::new("n-restart", Seams::default())).await;
    let list = h.ipc("managed.endpoint.list", json!({})).await;
    assert_eq!(list["enabled"], true);
    assert_eq!(list["endpoints"][0]["id"], "alpha");
    assert_eq!(list["endpoints"][0]["accounts"][0]["hasKey"], false);
    assert_eq!(list["endpoints"][0]["headers"][0]["hasSecret"], false);
    h.shutdown().await;
}

fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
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

// ---- the pipeline's own refusals, reached with the identity of the in-process child ------------------------------------

use codemcp_gateway::managed::backends::native::{ChildHandle, Seams as NativeSeams};

type Slot = Arc<Mutex<Option<ChildHandle>>>;

fn tapped() -> (Seams, Slot) {
    let slot: Slot = Arc::default();
    let sink = slot.clone();
    let seams = Seams {
        native: NativeSeams {
            tap: Some(Arc::new(move |c| *sink.lock().unwrap() = Some(c))),
        },
        ..Seams::default()
    };
    (seams, slot)
}

/// Calls a tool through the gateway's pipeline as the child does, bypassing what the model is offered.
async fn as_child(slot: &Slot, tool: &str, args: Value) -> Result<(), String> {
    let (ctx, backend, registry) = {
        let g = slot.lock().unwrap();
        let c = g.as_ref().expect("the attempt claimed its agent");
        (c.ctx.clone(), c.backend.clone(), c.registry.load())
    };
    let def = registry.tool(tool).expect("a known tool");
    backend
        .call_tool(&ctx, def, args)
        .await
        .map(|_| ())
        .map_err(|f| format!("{}: {}", f.code, f.message))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_pipeline_refuses_what_the_child_may_not_call_and_everything_once_it_is_fenced() {
    let api = Double::start(vec![Reply::Hang]).await;
    let (seams, slot) = tapped();
    let h = setup_with(
        "n-pipeline",
        &[("alpha", &api, KEY_A)],
        &["read", "write"],
        seams,
    )
    .await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(
        &mcp,
        json!({"scopes": ["read", "write"], "policy": {"tools": {"allow": ["read_file", "workspace_info"]}}}),
    )
    .await;
    eventually(|| slot.lock().unwrap().is_some(), "the attempt claimed").await;
    let (execs, asked) = (
        h.log.exec.lock().unwrap().len(),
        h.log.prompts.lock().unwrap().len(),
    );

    // Undelegated, management, outside the allow list and outside the scope: refused before anything is dispatched.
    for (tool, args) in [
        (
            "agent_spawn",
            json!({"provider": "model-api", "prompt": "more", "automation": "unattended"}),
        ),
        ("agent_get", json!({"agentId": id})),
        ("memory_save", json!({"text": "remember"})),
        ("browser_open", json!({})),
        ("search_text", json!({"query": "x"})),
        ("write_file", json!({"path": "x.txt", "content": "x"})),
        ("run_command", json!({"command": "ls"})),
    ] {
        let r = as_child(&slot, tool, args).await;
        assert!(r.is_err(), "{tool} must be refused through the pipeline");
    }
    assert_eq!(
        h.log.exec.lock().unwrap().len(),
        execs,
        "nothing was dispatched"
    );
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        asked,
        "nobody was asked"
    );
    assert_eq!(h.ipc("agents.managed.list", json!({})).await["total"], 1);
    // The refusals are in the audit under the agent and its principal.
    let events = audit(&h).await;
    let spawn_refusal = events
        .iter()
        .find(|e| e["tool"] == "agent_spawn" && e["agentId"] == id.as_str())
        .unwrap_or_else(|| panic!("the refusal is audited: {events:?}"));
    assert_eq!(spawn_refusal["principal"], format!("model-api:{id}"));
    assert_eq!(spawn_refusal["outcome"], "InvalidRequest");

    // What it is allowed still works through the same pipeline.
    as_child(&slot, "read_file", json!({"path": "a.txt"}))
        .await
        .expect("an allowed read");
    assert_eq!(h.log.count("read_file"), 1);

    // Once the agent is cancelled its identity is fenced: it can call nothing, not even a read or its lifecycle tools.
    let out = h.ipc("agents.managed.cancel", json!({"agentId": id})).await;
    assert_eq!(out["state"], "cancelled", "{out}");
    let execs = h.log.exec.lock().unwrap().len();
    for (tool, args) in [
        ("read_file", json!({"path": "a.txt"})),
        ("workspace_info", json!({})),
        ("agent_reasoning", json!({"text": "still here"})),
        (
            "agent_complete",
            json!({"status": "completed", "summary": "done"}),
        ),
    ] {
        let r = as_child(&slot, tool, args).await;
        assert!(r.is_err(), "{tool} must be refused after the agent ended");
    }
    assert_eq!(h.log.exec.lock().unwrap().len(), execs);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_key_or_header_value_reaches_the_trace_the_audit_or_the_disk_after_a_full_run() {
    let api = Double::start(vec![
        tool_turn(
            "call_1",
            "read_file",
            &json!({"path": "a.txt"}),
            Some("Looking"),
        ),
        complete_turn(),
    ])
    .await;
    let h = setup("n-trace", &[("alpha", &api, KEY_A)], &["read"]).await;
    let mcp = h.local_mcp().init().await;
    let (id, _) = spawn(&mcp, json!({})).await;
    h.wait_state(&id, &["completed", "failed", "idle"]).await;
    // The endpoint's own test also went through the client with the key.
    h.ipc("managed.endpoint.test", json!({"endpoint": "alpha"}))
        .await;
    let list = h.win.request("trace.list", json!({})).await;
    let export = h
        .win
        .request("trace.export", json!({"payloads": true}))
        .await;
    assert!(
        format!("{:?}", list.payload).contains("read_file"),
        "the trace store recorded the child's call: {:?} {:?}",
        list.payload,
        list.error
    );
    let seen = [
        format!("{:?} {:?}", list.payload, list.error),
        format!("{:?} {:?}", export.payload, export.error),
        json!({"audit": audit(&h).await}).to_string(),
    ]
    .join("\n");
    assert!(
        seen.contains("read_file"),
        "the trace or audit recorded the child's calls: {seen}"
    );
    for secret in [KEY_A, HEADER_VALUE] {
        assert!(
            !seen.contains(secret),
            "{secret} leaked into the trace or the audit"
        );
    }
    let dir = h.dir.clone();
    h.shutdown().await;
    for file in walk(&dir) {
        let bytes = std::fs::read(&file).unwrap_or_default();
        for secret in [KEY_A, HEADER_VALUE] {
            let needle = secret.as_bytes();
            assert!(
                !bytes.windows(needle.len()).any(|w| w == needle),
                "{secret} was written to {}",
                file.display()
            );
        }
    }
}
