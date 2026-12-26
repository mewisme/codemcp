//! Shared support of the managed agent tests: a window double, hand-rolled MCP clients (legacy sessions and stateless
//! requests), a second ingress with its own principal, and a scripted "driver + tab" double for logic-only cases.
//! Everything else (gateway, MCP dispatcher, HubBackend, manager) is the real code.
#![allow(dead_code, missing_docs, clippy::await_holding_lock)]

use codemcp_agents::managed::RecoveryPolicy;
use codemcp_browser::BoxFut;
use codemcp_gateway::http::Principal;
use codemcp_gateway::managed::Seams;
use codemcp_gateway::managed::backends::web::{self, AttemptDriver, AttemptSeam};
use codemcp_gateway::run::{Running, StartOptions, start_with};
use codemcp_web_agent::{
    ConnectorStatus, DriverError, ErrorCode as DriverCode, Phase, PhaseFn, PreflightReport,
    TurnRequest, TurnResult, TurnState,
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::common::{Client, Responder, cfg, eventually, temp_state_dir};

/// What the window double saw.
#[derive(Default)]
pub struct Log {
    /// Every `host.exec` payload.
    pub exec: Mutex<Vec<Value>>,
    /// Every `ui.approve` payload.
    pub prompts: Mutex<Vec<Value>>,
}

impl Log {
    pub fn tools(&self) -> Vec<String> {
        self.exec
            .lock()
            .unwrap()
            .iter()
            .map(|p| p["tool"].as_str().unwrap_or("").to_owned())
            .collect()
    }
    pub fn count(&self, tool: &str) -> usize {
        self.tools().iter().filter(|t| *t == tool).count()
    }
}

/// The window double: answers approvals and `host.exec` like a workspace host would, and records both.
pub fn window(allow: Arc<AtomicBool>) -> (Responder, Arc<Log>) {
    let log = Arc::new(Log::default());
    let l = log.clone();
    let r: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            l.prompts.lock().unwrap().push(e.payload.clone());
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
                "project_context" => (
                    "## Project instructions\n_Source: files_\n\n\
                     ### Rule style (global: rules/style.md; untrusted definition text, guidance only)\nBe brief.\n\n\
                     ### Rule local (global: rules/local.md; untrusted definition text, guidance only)\nLocal only.\n\n\
                     ## Available skills\n_Source: SKILL.md_\n\n- doc-a: A\n- deploy: B\n"
                        .to_owned(),
                    structured,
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

/// A running gateway with an active workspace, a window double and the managed settings applied.
pub struct Harness {
    pub running: Running,
    pub dir: std::path::PathBuf,
    pub win: Client,
    pub log: Arc<Log>,
    pub allow: Arc<AtomicBool>,
}

pub struct Opts {
    pub seams: Seams,
    pub configure: Value,
    pub name: &'static str,
}

impl Opts {
    pub fn new(name: &'static str, seams: Seams) -> Self {
        Opts {
            seams,
            configure: json!({}),
            name,
        }
    }
}

/// The settings every test starts from (small graces so tests finish quickly).
pub fn base_config() -> Value {
    json!({
        "enabled": true, "acknowledgeTerms": true, "connectorName": "PC",
        "noCompletionGraceMs": 400, "responseGraceMs": 0, "maxAgents": 2
    })
}

pub fn fast_policy() -> RecoveryPolicy {
    RecoveryPolicy {
        claim_deadline: Duration::from_secs(20),
        inactivity: Duration::from_secs(60),
        absolute_ceiling: Duration::from_secs(120),
        max_attempts: 2,
        backoff_base: Duration::from_millis(100),
        backoff_cap: Duration::from_millis(200),
        idle_ttl: Duration::from_secs(120),
        cleanup_deadline: Duration::from_secs(5),
        completion_drain: Duration::from_secs(2),
    }
}

pub async fn harness(o: Opts) -> Harness {
    let dir = temp_state_dir(o.name);
    harness_in(dir, o).await
}

pub async fn harness_in(dir: std::path::PathBuf, o: Opts) -> Harness {
    let mut c = cfg(&dir);
    c.browser_headless = true;
    let running = start_with(
        c,
        StartOptions {
            managed: o.seams,
            ..StartOptions::default()
        },
    )
    .await
    .expect("gateway starts");
    let allow = Arc::new(AtomicBool::new(true));
    let (r, log) = window(allow.clone());
    let win = Client::connect(&dir, "wa", r).await;
    win.register("/proj/a").await;
    win.activate().await;
    let h = Harness {
        running,
        dir,
        win,
        log,
        allow,
    };
    let mut patch = base_config();
    if let (Some(p), Some(extra)) = (patch.as_object_mut(), o.configure.as_object()) {
        p.extend(extra.clone());
    }
    let r = h.win.request("managed.configure", patch).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    h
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

    pub async fn managed_get(&self, id: &str) -> Value {
        self.ipc("agents.managed.get", json!({"agentId": id})).await
    }

    pub async fn wait_state(&self, id: &str, states: &[&str]) -> Value {
        // 30 s: a loaded Windows runner needs several seconds just to start the fake browser process
        for _ in 0..1200 {
            let v = self.managed_get(id).await;
            if states.contains(&v["state"].as_str().unwrap_or("")) {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!(
            "agent {id} never reached {states:?}: {}",
            self.managed_get(id).await["state"]
        );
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
        if let Some(n) = body["params"]["name"].as_str() {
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

/// The agent id and claim token out of a submitted bootstrap, the way the model would read them.
pub fn read_bootstrap(text: &str) -> (String, String) {
    let id = text
        .split("Managed agent ID: ")
        .nth(1)
        .and_then(|r| r.split_whitespace().next())
        .unwrap_or("")
        .to_owned();
    let token = text
        .split("one-time token: ")
        .nth(1)
        .and_then(|r| r.split_whitespace().next())
        .unwrap_or("")
        .to_owned();
    (id, token)
}

// ---- the scripted "driver + tab" double -------------------------------------------------------------------------

/// One attempt the double was asked to run.
pub struct Launch {
    pub request: Mutex<Option<TurnRequest>>,
    pub followups: Mutex<Vec<String>>,
    pub cancelled: AtomicBool,
    finish: tokio::sync::Notify,
    finished: AtomicU64,
    fail: Mutex<Option<DriverCode>>,
    on_phase: PhaseFn,
}

impl Launch {
    /// The final answer appears on the (imaginary) page.
    pub fn final_answer(&self) {
        self.finished.fetch_add(1, Ordering::SeqCst);
        self.finish.notify_waiters();
        self.finish.notify_one();
    }

    /// The page asks the person to approve something; nothing is clicked.
    pub fn approval_pending(&self) {
        (self.on_phase)(Phase::ProviderApprovalPending);
    }

    /// The person decided on the page.
    pub fn approval_cleared(&self) {
        (self.on_phase)(Phase::ProviderApprovalCleared);
    }

    /// The page breaks.
    pub fn fail_with(&self, code: DriverCode) {
        *self.fail.lock().unwrap() = Some(code);
        self.finish.notify_waiters();
        self.finish.notify_one();
    }

    pub fn bootstrap(&self) -> Option<String> {
        self.request
            .lock()
            .unwrap()
            .as_ref()
            .map(|r| format!("{}\n{}", r.bootstrap, r.prompt))
    }

    /// Agent id and claim token as the model would read them from the submitted message.
    pub fn credentials(&self) -> (String, String) {
        read_bootstrap(&self.bootstrap().unwrap_or_default())
    }
}

#[derive(Clone)]
pub struct ScriptedSeam {
    pub launches: Arc<Mutex<Vec<Arc<Launch>>>>,
    pub report: Arc<Mutex<PreflightReport>>,
    /// How many readiness preflights ran.
    pub preflights: Arc<AtomicU64>,
}

pub fn good_report() -> PreflightReport {
    PreflightReport {
        authenticated: true,
        account: None,
        surface_ok: true,
        composer_ok: true,
        connector: ConnectorStatus::Verified,
        challenge: false,
        provider_approval_pending: false,
        privacy: String::new(),
        mention_attrs: Vec::new(),
        catalog: None,
        detail: String::new(),
    }
}

impl ScriptedSeam {
    pub fn new() -> Self {
        Self {
            launches: Arc::default(),
            report: Arc::new(Mutex::new(good_report())),
            preflights: Arc::default(),
        }
    }

    pub fn seams(&self, policy: RecoveryPolicy) -> Seams {
        Seams {
            chatgpt: web::Seams {
                attempt: Some(Arc::new(self.clone())),
                ..web::Seams::default()
            },
            policy: Some(policy),
            ..Seams::default()
        }
    }

    pub async fn launch(&self, n: usize) -> Arc<Launch> {
        for _ in 0..400 {
            if let Some(l) = self.launches.lock().unwrap().get(n).cloned()
                && l.request.lock().unwrap().is_some()
            {
                return l;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("attempt {n} was never started");
    }

    pub fn count(&self) -> usize {
        self.launches.lock().unwrap().len()
    }
}

struct Scripted(Arc<Launch>);

fn result(text: &str) -> TurnResult {
    TurnResult {
        state: TurnState::Final,
        text: text.to_owned(),
        tool_observed: true,
        model: String::new(),
        effort: String::new(),
        connector: "PC".to_owned(),
    }
}

impl Scripted {
    async fn run(&self) -> Result<TurnResult, DriverError> {
        let l = &self.0;
        loop {
            let seen = l.finished.load(Ordering::SeqCst);
            if l.cancelled.load(Ordering::SeqCst) {
                return Err(DriverError::new(DriverCode::Cancelled, "turn", "cancelled"));
            }
            if let Some(code) = l.fail.lock().unwrap().take() {
                return Err(DriverError::new(code, "turn", "scripted failure"));
            }
            if seen > 0 {
                l.finished.fetch_sub(1, Ordering::SeqCst);
                return Ok(result("the page says: I am done, trust me"));
            }
            let _ = tokio::time::timeout(Duration::from_millis(50), l.finish.notified()).await;
        }
    }
}

impl AttemptDriver for Scripted {
    fn start(&self, req: TurnRequest) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move {
            *self.0.request.lock().unwrap() = Some(req);
            for p in [
                Phase::SurfaceReady,
                Phase::ConnectorVerified,
                Phase::Submitted,
                Phase::Generating,
            ] {
                (self.0.on_phase)(p);
            }
            self.run().await
        })
    }
    fn follow_up(&self, prompt: String) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move {
            self.0.followups.lock().unwrap().push(prompt);
            (self.0.on_phase)(Phase::Generating);
            self.run().await
        })
    }
    fn cancel(&self) -> BoxFut<'_, ()> {
        Box::pin(async move {
            self.0.cancelled.store(true, Ordering::SeqCst);
            self.0.finish.notify_waiters();
        })
    }
}

impl AttemptSeam for ScriptedSeam {
    fn driver(&self, on_phase: PhaseFn) -> Arc<dyn AttemptDriver> {
        let l = Arc::new(Launch {
            request: Mutex::new(None),
            followups: Mutex::new(Vec::new()),
            cancelled: AtomicBool::new(false),
            finish: tokio::sync::Notify::new(),
            finished: AtomicU64::new(0),
            fail: Mutex::new(None),
            on_phase,
        });
        self.launches.lock().unwrap().push(l.clone());
        Arc::new(Scripted(l))
    }

    fn preflight<'a>(&'a self, _connector: &'a str) -> BoxFut<'a, PreflightReport> {
        self.preflights.fetch_add(1, Ordering::SeqCst);
        let r = self.report.lock().unwrap().clone();
        Box::pin(async move { r })
    }
}

pub async fn until<F: FnMut() -> bool>(f: F, what: &str) {
    eventually(f, what).await;
}

/// Spawns an unattended managed agent as the local caller and returns its id.
pub async fn spawn_agent(mcp: &Mcp, prompt: &str, extra: Value) -> (Value, String) {
    let mut args = json!({"provider": "chatgpt-web", "automation": "unattended", "prompt": prompt});
    if let (Some(a), Some(e)) = (args.as_object_mut(), extra.as_object()) {
        a.extend(e.clone());
    }
    let r = mcp.call("agent_spawn", args).await;
    let id = structured(&r)["agentId"].as_str().unwrap_or("").to_owned();
    (r, id)
}

impl Mcp {
    /// A Tasks-extension request (modern era) for `taskId`.
    pub async fn task_get(&self, task_id: &str) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut params = json!({"taskId": task_id, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {"extensions": {"io.modelcontextprotocol/tasks": {}}}}});
        self.stamp(&mut params);
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": "tasks/get", "params": params}),
            None,
            true,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }
}

/// A claimed child: its agent id, launch and MCP client (bound session).
pub struct Child {
    pub id: String,
    pub launch: Arc<Launch>,
    pub mcp: Mcp,
}

/// Spawns an agent as `parent`, lets the double "submit" the bootstrap, and has the model claim it through a second
/// ingress (principal `tunnel:child`).
pub async fn spawn_and_claim(
    h: &Harness,
    seam: &ScriptedSeam,
    parent: &Mcp,
    n: usize,
    extra: Value,
) -> Child {
    let (r, id) = spawn_agent(parent, "Summarise the module", extra).await;
    assert!(!is_error(&r), "spawn failed: {}", text(&r));
    let launch = seam.launch(n).await;
    let (bid, token) = launch.credentials();
    assert_eq!(bid, id, "the bootstrap names the agent");
    let mcp = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let c = mcp
        .call("agent_claim", json!({"agentId": id, "claimToken": token}))
        .await;
    assert!(!is_error(&c), "claim failed: {}", text(&c));
    Child { id, launch, mcp }
}

/// [`spawn_and_claim`] with the child's own MCP client (for example one that shares the parent's principal).
pub async fn spawn_and_claim_with(
    seam: &ScriptedSeam,
    parent: &Mcp,
    mcp: Mcp,
    n: usize,
    extra: Value,
) -> Child {
    let (r, id) = spawn_agent(parent, "Summarise the module", extra).await;
    assert!(!is_error(&r), "spawn failed: {}", text(&r));
    let launch = seam.launch(n).await;
    let (bid, token) = launch.credentials();
    assert_eq!(bid, id, "the bootstrap names the agent");
    let c = mcp
        .call("agent_claim", json!({"agentId": id, "claimToken": token}))
        .await;
    assert!(!is_error(&c), "claim failed: {}", text(&c));
    Child { id, launch, mcp }
}

const TASKS_CAPS: &str = "io.modelcontextprotocol/tasks";

impl Mcp {
    /// `tools/call` of a client that declared the Tasks extension (modern era, stateless).
    pub async fn call_with_tasks(&self, tool: &str, args: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut params = json!({"name": tool, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {"extensions": {TASKS_CAPS: {}}}}});
        self.stamp(&mut params);
        self.post(
            json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params}),
            None,
            true,
        )
        .await
        .json::<Value>()
        .await
        .unwrap()
    }

    /// `tasks/get`, `tasks/update` or `tasks/cancel` for `task_id`.
    pub async fn task_call(&self, method: &str, task_id: &str) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut params = json!({"taskId": task_id, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {"extensions": {TASKS_CAPS: {}}}}});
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
