//! Shared support of the gateway suites: a window double, hand-rolled MCP clients (legacy sessions and stateless requests),
//! a second ingress with its own principal, and a labelled local double of an OpenAI Chat Completions server for
//! subagents. Everything else (gateway, MCP dispatcher, pipeline, subagent service, model clients) is the real code.
#![allow(dead_code, missing_docs, clippy::await_holding_lock)]

use codemcp_gateway::http::Principal;
use codemcp_gateway::run::Running;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::common::{Client, Responder, cfg, eventually, start, temp_state_dir};

/// What the window double saw.
#[derive(Default)]
pub struct Log {
    /// Every `host.exec` payload.
    pub exec: Mutex<Vec<Value>>,
    /// Every `ui.approve` payload.
    pub prompts: Mutex<Vec<Value>>,
    /// Tools the window receives and never answers, and questions it leaves open (`approve <tool>`).
    pub silent: Mutex<Vec<String>>,
    /// Tools the window receives and then loses its link to the workspace host over.
    pub broken: Mutex<Vec<String>>,
    /// Tools whose question stays open until [`Log::release`]; it is allowed or denied then.
    held: Mutex<Vec<String>>,
}

impl Log {
    /// The tools that callers used. What the gateway itself asks for when a caller's work ends comes at any time.
    pub fn tools(&self) -> Vec<String> {
        self.exec
            .lock()
            .unwrap()
            .iter()
            .map(|p| p["tool"].as_str().unwrap_or("").to_owned())
            .filter(|t| t != "operations_end")
            .collect()
    }
    pub fn count(&self, tool: &str) -> usize {
        self.tools().iter().filter(|t| *t == tool).count()
    }
    /// Leaves the questions about this tool open until [`Log::release`].
    pub fn hold(&self, tool: &str) {
        self.held.lock().unwrap().push(tool.to_owned());
    }
    pub fn release(&self) {
        self.held.lock().unwrap().clear();
    }
    /// Ends one [`Log::hold`] and leaves the others.
    pub fn release_one(&self, tool: &str) {
        self.held.lock().unwrap().retain(|t| t != tool);
    }
    fn is_held(&self, tool: &str) -> bool {
        self.held.lock().unwrap().iter().any(|t| t == tool)
    }
}

/// The window double: answers approvals and `host.exec` like a workspace host would, and records both.
pub fn window(allow: Arc<AtomicBool>) -> (Responder, Arc<Log>) {
    let log = Arc::new(Log::default());
    let l = log.clone();
    let r: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            l.prompts.lock().unwrap().push(e.payload.clone());
            let about = format!("approve {}", e.payload["tool"].as_str().unwrap_or(""));
            if l.silent.lock().unwrap().contains(&about) {
                return None;
            }
            // The client runs every answer on a thread of its own, which a test that fails before the release waits for.
            let given_up = std::time::Instant::now() + Duration::from_secs(30);
            while l.is_held(e.payload["tool"].as_str().unwrap_or(""))
                && std::time::Instant::now() < given_up
            {
                std::thread::sleep(Duration::from_millis(5));
            }
            let d = if allow.load(Ordering::SeqCst) {
                "allowOnce"
            } else {
                "deny"
            };
            Some(Ok(
                json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": d}),
            ))
        }
        Some("host.exec") => {
            l.exec.lock().unwrap().push(e.payload.clone());
            let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
            if l.silent.lock().unwrap().contains(&tool) {
                return None;
            }
            if l.broken.lock().unwrap().contains(&tool) {
                return Some(Err((
                    codemcp_protocol::ErrorCode::TransportUnavailable,
                    "the workspace host does not answer".to_owned(),
                )));
            }
            // `hold("run <tool>")` keeps the call running until it is released.
            let running = format!("run {tool}");
            let given_up = std::time::Instant::now() + Duration::from_secs(30);
            while l.is_held(&running) && std::time::Instant::now() < given_up {
                std::thread::sleep(Duration::from_millis(5));
            }
            let args = &e.payload["args"];
            let structured = match tool.as_str() {
                "write_file" | "edit_file" => json!({"path": args["path"]}),
                "workspace_info" => json!({"roots": [{"scheme": "file", "path": "/proj/a"}]}),
                _ => json!({"tool": tool}),
            };
            let (text, structured) = match tool.as_str() {
                "skill_list" => (
                    "- doc-a\n- deploy".to_owned(),
                    json!({"count": 2, "skills": [
                        {"name": "doc-a", "scope": "project", "location": "a", "description": "A"},
                        {"name": "deploy", "scope": "project", "location": "b", "description": "B"}]}),
                ),
                _ => (format!("ran {tool}"), structured),
            };
            Some(Ok(
                json!({"content": [{"type": "text", "text": text}], "structuredContent": structured}),
            ))
        }
        _ => Some(Ok(json!({}))),
    });
    (r, log)
}

/// A running gateway with an active workspace and a window double.
pub struct Harness {
    pub running: Running,
    pub dir: std::path::PathBuf,
    pub win: Client,
    pub log: Arc<Log>,
    pub allow: Arc<AtomicBool>,
}

/// A gateway with an active workspace. Subagents are off, as after a fresh install.
pub async fn harness(name: &'static str) -> Harness {
    harness_in(temp_state_dir(name)).await
}

pub async fn harness_in(dir: std::path::PathBuf) -> Harness {
    harness_with(dir, |_| {}).await
}

/// [`harness_in`] with other settings of the gateway.
pub async fn harness_with(
    dir: std::path::PathBuf,
    change: impl FnOnce(&mut codemcp_gateway::config::Config),
) -> Harness {
    let mut c = cfg(&dir);
    c.browser_headless = true;
    // A test that holds a handoff open ends it itself.
    c.transfer_deadline = Duration::from_secs(20);
    change(&mut c);
    let running = start(c).await.expect("gateway starts");
    let allow = Arc::new(AtomicBool::new(true));
    let (r, log) = window(allow.clone());
    let win = Client::connect(&dir, "wa", r).await;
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

impl Harness {
    pub fn local_mcp(&self) -> Mcp {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        Mcp::new(
            v["url"].as_str().unwrap(),
            Some(v["token"].as_str().unwrap().to_owned()),
        )
    }

    /// A second ingress that authenticates every request as `principal` (a stand-in for a tunnel or OAuth principal).
    pub async fn ingress_as(&self, principal: &str, transport: &str) -> Mcp {
        self.ingress_scoped(principal, transport, None).await
    }

    /// [`Harness::ingress_as`] whose credential may use only these tool categories (`None`: all).
    pub async fn ingress_scoped(
        &self,
        principal: &str,
        transport: &str,
        scopes: Option<Vec<codemcp_protocol::Category>>,
    ) -> Mcp {
        use axum::extract::State;
        use axum::http::HeaderMap;
        use axum::response::Response;
        use axum::routing::post;
        struct St {
            mcp: Arc<codemcp_mcp::McpServer>,
            principal: String,
            transport: String,
            scopes: Option<Vec<codemcp_protocol::Category>>,
        }
        async fn handler(
            State(st): State<Arc<St>>,
            headers: HeaderMap,
            body: axum::body::Bytes,
        ) -> Response {
            codemcp_gateway::http::dispatch(
                &st.mcp,
                &Principal {
                    id: &st.principal,
                    transport: &st.transport,
                    scopes: st.scopes.as_deref(),
                },
                &headers,
                &body,
            )
            .await
        }
        let st = Arc::new(St {
            mcp: self.running.mcp.clone(),
            principal: principal.to_owned(),
            transport: transport.to_owned(),
            scopes,
        });
        let app = axum::Router::new()
            .route("/mcp", post(handler))
            .with_state(st);
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(l, app).await;
        });
        Mcp::new(&format!("http://127.0.0.1:{port}/mcp"), None)
    }

    pub async fn ipc(&self, method: &str, payload: Value) -> Value {
        let r = self.win.request(method, payload).await;
        assert!(r.error.is_none(), "{method}: {:?}", r.error);
        r.payload
    }

    /// The owner's view of a run.
    pub async fn run(&self, id: &str) -> Value {
        self.ipc("subagent.run", json!({"runId": id})).await
    }

    pub async fn wait_state(&self, id: &str, states: &[&str]) -> Value {
        for _ in 0..1200 {
            let v = self.run(id).await;
            if states.contains(&v["state"].as_str().unwrap_or("")) {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("run {id} never reached {states:?}: {}", self.run(id).await);
    }

    /// Waits until the run ended.
    pub async fn wait_end(&self, id: &str) -> Value {
        self.wait_state(
            id,
            &["completed", "failed", "cancelled", "interrupted", "unknown"],
        )
        .await
    }

    pub async fn audit(&self) -> Vec<Value> {
        self.ipc("audit.list", json!({"limit": 500})).await["events"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    pub async fn shutdown(self) {
        self.win.close();
        self.running.shutdown().await;
    }
}

/// Hand-rolled MCP over HTTP JSON-RPC.
pub struct Mcp {
    url: String,
    bearer: Option<String>,
    pub session: Option<String>,
    /// Conversation id stamped on every modern-era request as `_meta["openai/session"]` (OpenAI tunnel only).
    pub openai_session: Option<String>,
    http: reqwest::Client,
    next: AtomicU64,
}

impl Mcp {
    pub fn new(url: &str, bearer: Option<String>) -> Self {
        Mcp {
            url: url.to_owned(),
            bearer,
            session: None,
            openai_session: None,
            http: reqwest::Client::new(),
            next: AtomicU64::new(1),
        }
    }

    /// Stamps every later modern-era request with this OpenAI conversation id (the session of the OpenAI tunnel).
    pub fn with_openai_session(mut self, id: &str) -> Self {
        self.openai_session = Some(id.to_owned());
        self
    }

    fn stamp(&self, params: &mut Value) {
        if let Some(s) = &self.openai_session {
            params["_meta"]["openai/session"] = json!(s);
        }
    }

    async fn post(&self, body: Value, session: Option<&str>, modern: bool) -> reqwest::Response {
        let method = body["method"].as_str().unwrap_or("").to_owned();
        let mut r = self
            .http
            .post(&self.url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("mcp-method", &method);
        if modern {
            r = r.header("mcp-protocol-version", "2026-07-28");
        }
        if let Some(b) = &self.bearer {
            r = r.bearer_auth(b);
        }
        if let Some(s) = session {
            r = r.header("mcp-session-id", s);
        }
        let params = &body["params"];
        if let Some(n) = params["name"].as_str().or_else(|| params["uri"].as_str()) {
            r = r.header("mcp-name", n);
        }
        r.body(body.to_string()).send().await.unwrap()
    }

    /// Legacy `initialize` handshake: the server mints the session id.
    pub async fn init(mut self) -> Self {
        let r = self
            .post(
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}}),
                None,
                false,
            )
            .await;
        let sid = r
            .headers()
            .get("mcp-session-id")
            .expect("a session id")
            .to_str()
            .unwrap()
            .to_owned();
        self.session = Some(sid.clone());
        let r = self
            .post(
                json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                Some(&sid),
                false,
            )
            .await;
        assert!(r.status().is_success());
        self
    }

    /// `tools/call` in the session of this client (or stateless when it has none).
    pub async fn call(&self, tool: &str, args: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut params = json!({"name": tool, "arguments": args});
        let modern = self.session.is_none();
        if modern {
            params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}});
            self.stamp(&mut params);
        }
        let r = self
            .post(
                json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params}),
                self.session.as_deref(),
                modern,
            )
            .await;
        r.json::<Value>().await.unwrap()
    }

    /// Any request in the session of this client (or stateless modern when it has none).
    pub async fn request(&self, method: &str, mut params: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let modern = self.session.is_none();
        if modern {
            params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}});
        }
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
            self.session.as_deref(),
            modern,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }

    /// Sends a notification in the session of this client; true when the server accepted it.
    pub async fn notify(&self, method: &str, params: Value) -> bool {
        self.post(
            json!({"jsonrpc": "2.0", "method": method, "params": params}),
            self.session.as_deref(),
            self.session.is_none(),
        )
        .await
        .status()
        .is_success()
    }

    /// The instructions of a fresh `initialize`.
    pub async fn initialize_instructions(&self) -> String {
        let v: Value = self
            .post(
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}}),
                None,
                false,
            )
            .await
            .json()
            .await
            .unwrap();
        v["result"]["instructions"].as_str().unwrap().to_owned()
    }

    /// Native `resources/read` in the session of this client.
    pub async fn read_resource(&self, uri: &str) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": "resources/read", "params": {"uri": uri}}),
            self.session.as_deref(),
            false,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }

    /// Calls a tool with another session id (a session this client did not create).
    pub async fn call_in(&self, session: &str, tool: &str, args: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": tool, "arguments": args}}),
            Some(session),
            false,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }
}

/// Text of the first content block of a tool reply.
pub fn text(reply: &Value) -> String {
    reply["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| reply["error"]["message"].as_str().unwrap_or(""))
        .to_owned()
}

pub fn is_error(reply: &Value) -> bool {
    reply["result"]["isError"] == true || reply.get("error").is_some()
}

pub fn structured(reply: &Value) -> &Value {
    &reply["result"]["structuredContent"]
}

pub async fn until<F: FnMut() -> bool>(f: F, what: &str) {
    eventually(f, what).await;
}

/// Starts a subagent and returns the reply and its run id.
pub async fn start_run(mcp: &Mcp, task: &str, extra: Value) -> (Value, String) {
    let mut args = json!({"task": task});
    if let (Some(a), Some(e)) = (args.as_object_mut(), extra.as_object()) {
        a.extend(e.clone());
    }
    let r = mcp.call("subagent_start", args).await;
    let id = structured(&r)["runId"].as_str().unwrap_or("").to_owned();
    (r, id)
}

impl Mcp {
    /// A Tasks-extension request (modern era) for `taskId`.
    pub async fn task_get(&self, task_id: &str) -> Value {
        self.with_tasks("tasks/get", json!({"taskId": task_id}))
            .await
    }

    /// A modern-era request of a client that declares the Tasks extension.
    pub async fn with_tasks(&self, method: &str, mut params: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {"extensions": {"io.modelcontextprotocol/tasks": {}}}});
        self.stamp(&mut params);
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
            None,
            true,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }
}

pub const KEY_A: &str = "sk-test-secret-alpha";
pub const KEY_B: &str = "sk-test-secret-beta";
pub const HEADER_VALUE: &str = "org-test-secret-header";

// ---- TEST DOUBLE: an OpenAI Chat Completions server ------------------------------------------------------------------

#[derive(Clone)]
pub enum Reply {
    /// 200 SSE, one chunked body.
    Sse(String),
    /// A status with a JSON body and headers.
    Status(u16, Vec<(&'static str, &'static str)>, &'static str),
    /// 200 SSE with one delta, then silence until the client hangs up.
    Hang,
}

#[derive(Clone, Debug)]
pub struct Seen {
    pub path: String,
    pub authorization: Option<String>,
    pub org: Option<String>,
    pub body: Value,
}

pub struct Double {
    pub base: String,
    script: Arc<Mutex<VecDeque<Reply>>>,
    pub seen: Arc<Mutex<Vec<Seen>>>,
    pub gone: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Double {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Double {
    pub async fn start(replies: Vec<Reply>) -> Self {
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

    pub fn chats(&self) -> Vec<Seen> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.path.ends_with("/chat/completions"))
            .cloned()
            .collect()
    }

    pub fn remaining(&self) -> usize {
        self.script.lock().unwrap().len()
    }
}

pub fn chunk(text: &str) -> Vec<u8> {
    format!("{:x}\r\n{text}\r\n", text.len()).into_bytes()
}

pub async fn serve(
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

/// The names of the tools a request to the model offered.
pub fn offered(seen: &Seen) -> Vec<String> {
    seen.body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

pub fn data(events: &[Value]) -> String {
    events.iter().map(|e| format!("data: {e}\n\n")).collect()
}

/// A model turn that calls one tool (after an optional sentence).
pub fn tool_turn(call_id: &str, name: &str, args: &Value, text: Option<&str>) -> Reply {
    let mut events = vec![
        json!({"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":text.unwrap_or("")},"finish_reason":null}]}),
    ];
    events.push(json!({"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":call_id,"type":"function","function":{"name":name,"arguments":args.to_string()}}]},"finish_reason":null}]}));
    events.push(json!({"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}));
    events.push(json!({"id":"c1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}));
    Reply::Sse(data(&events) + "data: [DONE]\n\n")
}

/// The turn that reports the result and ends the run.
pub fn result_turn(result: &str) -> Reply {
    tool_turn(
        "call_done",
        "report_result",
        &json!({"result": result}),
        None,
    )
}

pub fn rate_limited() -> Reply {
    Reply::Status(
        429,
        vec![("retry-after", "1")],
        r#"{"error":{"message":"slow down","type":"rate_limit_error"}}"#,
    )
}

pub fn endpoint(id: &str, base: &str) -> Value {
    json!({
        "id": id, "label": id.to_uppercase(), "family": "openai-chat", "baseUrl": base,
        "headers": [{"name": "OpenAI-Organization"}],
        "accounts": [{"label": "k1", "maxConcurrent": 1}],
        "models": [{"id": "test-model", "capabilities": {"tools": true}}],
    })
}

/// One owner request that must succeed.
async fn owner(win: &Client, method: &str, payload: Value) -> Value {
    let r = win.request(method, payload).await;
    assert!(r.error.is_none(), "{method}: {:?}", r.error);
    r.payload
}

pub async fn add_endpoint(h: &Harness, id: &str, double: &Double, key: &str) {
    add_endpoint_from(&h.win, id, double, key).await;
}

async fn add_endpoint_from(win: &Client, id: &str, double: &Double, key: &str) {
    owner(
        win,
        "model.endpoint.upsert",
        json!({"endpoint": endpoint(id, &double.base), "create": true}),
    )
    .await;
    owner(
        win,
        "model.endpoint.setCredential",
        json!({"endpoint": id, "account": "k1", "secret": key, "family": "openai-chat", "baseUrl": double.base}),
    )
    .await;
    owner(
        win,
        "model.endpoint.setHeader",
        json!({
            "endpoint": id, "name": "openai-organization", "value": HEADER_VALUE,
            "family": "openai-chat", "baseUrl": double.base,
        }),
    )
    .await;
}

/// Turns subagents on with this scope ceiling and routes coding work to the doubles in the order given.
pub async fn enable_subagents(h: &Harness, doubles: &[(&str, &Double, &str)], ceiling: &[&str]) {
    enable_subagents_from(&h.win, doubles, ceiling).await;
}

/// [`enable_subagents`] for a suite with a window double of its own.
pub async fn enable_subagents_from(
    win: &Client,
    doubles: &[(&str, &Double, &str)],
    ceiling: &[&str],
) {
    owner(
        win,
        "subagent.configure",
        json!({"patch": {"enabled": true, "scopeCeiling": ceiling}}),
    )
    .await;
    for (id, d, key) in doubles {
        add_endpoint_from(win, id, d, key).await;
    }
    let refs: Vec<Value> = doubles
        .iter()
        .map(|(id, _, _)| json!({"endpoint": id, "model": "test-model"}))
        .collect();
    owner(
        win,
        "model.routing.set",
        json!({"workloads": {"coding": refs}}),
    )
    .await;
}
