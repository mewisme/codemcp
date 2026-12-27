//! The hub: coordinator state, authenticated window connections, and gateway→window request routing.

use crate::config::Config;
use codemcp_coordinator::{
    Admission, CoordError, Coordinator, FolderUri, Lease, OpMeta, Outcome, State, Transfer,
    WindowInfo, workspace_identity,
};
use codemcp_mcp::McpMode;
use codemcp_protocol::{Envelope, ErrorCode, ExecutionEnvelope, Kind, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

struct Conn {
    id: u64,
    tx: mpsc::Sender<String>,
}

struct Pending {
    window: String,
    tx: oneshot::Sender<Result<Value, ProtocolError>>,
}

pub(crate) struct Inner {
    pub(crate) coord: Coordinator,
    conns: HashMap<String, Conn>,
    pending: HashMap<String, Pending>,
}

/// Connected windows, oldest connection first.
impl Hub {
    fn window_order(&self) -> Vec<String> {
        let g = self.lock();
        let mut v: Vec<(&String, u64)> = g.conns.iter().map(|(w, c)| (w, c.id)).collect();
        v.sort_by_key(|(_, id)| *id);
        v.into_iter().map(|(w, _)| w.clone()).collect()
    }

    /// Ids of the connected windows.
    pub(crate) fn connected_windows(&self) -> Vec<String> {
        self.window_order()
    }

    /// Number of connected editor windows.
    pub(crate) fn telegram_window_count(&self) -> usize {
        self.lock().conns.len()
    }

    /// The window that auto-opens pairing reviews: the one holding the workspace, else the oldest connection.
    pub(crate) fn telegram_review_window(&self) -> Option<String> {
        let order = self.window_order();
        let holder = self
            .lease()
            .ok()
            .filter(|l| l.state == State::Active)
            .and_then(|l| l.window_id)
            .filter(|w| order.contains(w));
        holder.or_else(|| order.into_iter().next())
    }

    /// Sends an event to every connected window; a window that cannot take it loses its connection (it
    /// reconnects and refetches).
    pub(crate) fn broadcast_event(&self, method: &str, payload: &Value) {
        let Ok(line) = Envelope::event("e0", method, payload.clone()).encode() else {
            return;
        };
        let mut g = self.lock();
        let dead: Vec<String> = g
            .conns
            .iter()
            .filter(|(_, c)| c.tx.try_send(line.clone()).is_err())
            .map(|(w, _)| w.clone())
            .collect();
        for w in dead {
            g.conns.remove(&w);
        }
    }
}

/// Shared gateway state.
pub struct Hub {
    inner: Mutex<Inner>,
    /// Configuration in force.
    pub cfg: Config,
    /// Per-run authentication token.
    pub token: String,
    /// The database was replaced after corruption (generations re-seeded).
    pub recovered: bool,
    /// Metadata-only audit trail of tool calls.
    pub audit: crate::governance::Audit,
    /// Durable trace of tool calls (private to the trusted UI) and its live subscribers.
    pub trace: crate::trace::Tracing,
    /// Live views of browser sessions, per signed-in window.
    pub viewers: crate::viewer::Viewers,
    /// Managed browser sessions (local to the gateway's machine; closed whenever the workspace generation changes).
    pub browser: codemcp_browser::Manager,
    /// Account sign-in records and the user-led sign-in flow.
    pub accounts: crate::accounts::Accounts,
    /// Permission mode of each workspace.
    pub policy: crate::policy::PolicyStore,
    /// Managed bearer tokens and whether the system token is still accepted.
    pub tokens: Arc<crate::tokens::TokenStore>,
    /// "Allow for this session" grants (ended by a change of permission mode).
    pub grants: crate::governance::Grants,
    /// Sessions in plan mode (one main MCP session each; never a workspace-wide state).
    pub plan_sessions: crate::plan_mode::PlanSessions,
    /// Operation registry state: quiescing, stop signals, pending approvals.
    pub ops: crate::operations::Operations,
    /// File-defined capabilities: sources per window, trust, upstream servers and their published tools.
    pub(crate) capabilities: crate::capabilities::Capabilities,
    /// Calls that wait for a person outside their request.
    pub(crate) tickets: crate::pending::Tickets,
    /// Workspace switches made outside the editor.
    pub(crate) switches: crate::switch::Switches,
    /// Folder list of every registered window, as it last reported it.
    roots: Mutex<HashMap<String, codemcp_protocol::RootBinding>>,
    /// Running `execute` operations: what the calls made by their code are bound to.
    pub nested: Arc<crate::nested::LiveEvals>,
    /// Announces a waiting prompt outside the editor when its window is in the background.
    pub attention: Arc<crate::attention::Attention>,
    /// Opt-in product telemetry and the support report (owner methods `telemetry.*`).
    pub telemetry: crate::product_telemetry::ProductTelemetry,
    backend: std::sync::OnceLock<std::sync::Weak<crate::backend::HubBackend>>,
    info: std::sync::OnceLock<Value>,
    started: std::time::Instant,
    seq: AtomicU64,
    tunnels: std::sync::OnceLock<Arc<crate::tunnel::TunnelManager>>,
    cloudflare: std::sync::OnceLock<Arc<crate::cloudflare::CloudflareManager>>,
    local_http: std::sync::OnceLock<Arc<crate::local_http::LocalHttpService>>,
    mcp: std::sync::OnceLock<std::sync::Weak<codemcp_mcp::McpServer>>,
    pub(crate) oauth: std::sync::OnceLock<Arc<crate::oauth_manager::OAuthManager>>,
    pub(crate) telegram: std::sync::OnceLock<Arc<crate::telegram::TelegramManager>>,
    pub(crate) managed: std::sync::OnceLock<Arc<crate::managed::ManagedRuntime>>,
    /// Which tool list each MCP client last fetched.
    pub(crate) catalogs: crate::client_catalogs::ClientCatalogs,
    /// Runtime-only: the loopback endpoint accepts requests without a bearer token (never persisted).
    pub(crate) local_none: Arc<std::sync::atomic::AtomicBool>,
    /// Serializes every change that decides who may get in: the authentication policy and the ways in it constrains.
    pub(crate) auth_gate: tokio::sync::Mutex<()>,
    /// Version of the authentication policy; `auth.apply` must name the one its caller reviewed.
    pub(crate) auth_revision: std::sync::atomic::AtomicU64,
}

pub(crate) fn perr(e: CoordError) -> ProtocolError {
    match e {
        CoordError::Denied(d) => ProtocolError::new(d.code(), d.to_string()),
        CoordError::Storage(_) => {
            ProtocolError::new(ErrorCode::Internal, "coordination storage error")
        }
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn transfer_json(t: &Transfer) -> Value {
    match t {
        Transfer::Completed { generation } => {
            json!({"result": "completed", "generation": generation})
        }
        Transfer::AlreadyActive { generation } => {
            json!({"result": "alreadyActive", "generation": generation})
        }
        Transfer::Waiting { inflight } => json!({"result": "waiting", "inflight": inflight}),
        Transfer::Released => json!({"result": "released"}),
    }
}

impl Hub {
    /// Creates the hub around an opened coordinator.
    pub fn new(coord: Coordinator, cfg: Config, token: String, recovered: bool) -> Arc<Self> {
        let cfg_allow_private = cfg.browser_allow_private;
        let cfg_linger = cfg.browser_linger;
        let (cfg_profiles, cfg_headless) =
            (cfg.state_dir.join("browser-profiles"), cfg.browser_headless);
        crate::accounts::migrate_state_file(&cfg.state_dir);
        let trace = crate::trace::Tracing::open(&cfg.state_dir);
        let catalogs = crate::client_catalogs::ClientCatalogs::open(&cfg.state_dir);
        let switches = crate::switch::Switches::open(&cfg.state_dir);
        let account_store = cfg.state_dir.join("accounts.json");
        let policy_store = cfg.state_dir.join("permissions.json");
        let tokens = Arc::new(crate::tokens::TokenStore::open(cfg.tokens_path()));
        let plan_sessions_store = cfg.state_dir.join("plan-sessions.json");
        let capability_state = cfg.state_dir.clone();
        let account_ttl = u64::try_from(cfg.account_ttl.as_millis()).unwrap_or(u64::MAX);
        let account_origins = cfg.account_origins.clone();
        let hub = Arc::new_cyclic(|weak: &std::sync::Weak<Hub>| Self {
            inner: Mutex::new(Inner {
                coord,
                conns: HashMap::new(),
                pending: HashMap::new(),
            }),
            cfg,
            token,
            recovered,
            tokens,
            audit: crate::governance::Audit::default(),
            trace,
            viewers: crate::viewer::Viewers::default(),
            browser: {
                let mut b = codemcp_browser::Config::new(cfg_profiles);
                // Room for the person's own sessions next to up to four managed agent tabs. Every managed tab belongs
                // to one owner, so the runtime may hold one tab per agent (and one for a readiness probe) in the one
                // browser of a provider profile, while an ordinary caller keeps the default per-caller cap.
                b.max_sessions = 8;
                b.owner_caps.insert(
                    crate::managed::backends::web::MANAGED_OWNER.to_owned(),
                    crate::managed::backends::web::MAX_AGENTS_LIMIT + 2,
                );
                // The checks of both agent backends and the next agent share one start of the background browser.
                b.shared_linger = cfg_linger;
                b.settings.headless = cfg_headless;
                b.settings.allow_private_network = cfg_allow_private;
                let live = weak.clone();
                let current: codemcp_browser::CurrentGeneration =
                    Arc::new(move || u64::try_from(live.upgrade()?.held_generation()?).ok());
                codemcp_browser::Manager::new(b, current)
            },
            accounts: crate::accounts::Accounts::open(account_store, account_ttl, account_origins),
            policy: crate::policy::PolicyStore::open(policy_store),
            grants: crate::governance::Grants::default(),
            plan_sessions: crate::plan_mode::PlanSessions::open(plan_sessions_store),
            ops: crate::operations::Operations::default(),
            capabilities: crate::capabilities::Capabilities::open(&capability_state),
            tickets: crate::pending::Tickets::default(),
            switches,
            roots: Mutex::default(),
            nested: Arc::new(crate::nested::LiveEvals::default()),
            attention: Arc::new(crate::attention::Attention::default()),
            telemetry: crate::product_telemetry::ProductTelemetry::new(),
            backend: std::sync::OnceLock::new(),
            info: std::sync::OnceLock::new(),
            started: std::time::Instant::now(),
            seq: AtomicU64::new(0),
            tunnels: std::sync::OnceLock::new(),
            cloudflare: std::sync::OnceLock::new(),
            local_http: std::sync::OnceLock::new(),
            mcp: std::sync::OnceLock::new(),
            oauth: std::sync::OnceLock::new(),
            telegram: std::sync::OnceLock::new(),
            managed: std::sync::OnceLock::new(),
            catalogs,
            local_none: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            auth_gate: tokio::sync::Mutex::new(()),
            auth_revision: std::sync::atomic::AtomicU64::new(1),
        });
        hub.install_trace_listener();
        hub
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Inner> {
        // A poisoned lock means a handler panicked mid-update; the database is still transactionally consistent.
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn next_id(&self, prefix: &str) -> String {
        format!("{prefix}{}", self.seq.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// Registers the connection of an authenticated window. A window that is still connected cannot be taken over by a
    /// second connection that merely knows its id (ids are broadcast to every window): `None` means refused. A window
    /// whose previous connection is gone reconnects normally.
    pub fn attach(&self, window: &str, tx: mpsc::Sender<String>) -> Option<u64> {
        let id = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let mut g = self.lock();
        if g.conns.get(window).is_some_and(|c| !c.tx.is_closed()) {
            return None;
        }
        g.conns.insert(window.to_owned(), Conn { id, tx });
        Some(id)
    }

    /// Connection closed: the window is gone (holder released or blocked), pending requests to it fail.
    pub fn detach(self: &Arc<Self>, window: &str, conn_id: u64) {
        {
            let mut g = self.lock();
            match g.conns.get(window) {
                Some(c) if c.id == conn_id => {}
                _ => return, // superseded by a newer connection of the same window
            }
            g.conns.remove(window);
            let failed: Vec<String> = g
                .pending
                .iter()
                .filter(|(_, p)| p.window == window)
                .map(|(k, _)| k.clone())
                .collect();
            for k in failed {
                if let Some(p) = g.pending.remove(&k) {
                    let _ = p.tx.send(Err(ProtocolError::new(
                        ErrorCode::RemoteDisconnected,
                        "window disconnected",
                    )));
                }
            }
            let _ = g.coord.window_gone(window);
        }
        self.capabilities.forget_window(self, window);
        self.trace_forget(window);
        self.viewer_forget(window);
        self.attention.forget(window);
        self.broadcast();
    }

    /// Queues one line for a window without waiting. A window that cannot take it (full queue or gone) loses its
    /// connection, as in [`Hub::broadcast`]: it reconnects and resumes from its cursor. Returns whether it was queued.
    pub(crate) fn send_to_window(&self, window: &str, line: String) -> bool {
        let mut g = self.lock();
        let ok = g
            .conns
            .get(window)
            .is_some_and(|c| c.tx.try_send(line).is_ok());
        if !ok {
            g.conns.remove(window);
        }
        ok
    }

    /// Sends the current snapshot to every connected window.
    pub fn broadcast(&self) {
        let mut g = self.lock();
        let Ok(snap) = g.coord.snapshot() else { return };
        let snap = serde_json::to_value(&snap).unwrap_or(Value::Null);
        let mut dead = Vec::new();
        for (w, c) in &g.conns {
            let ev = Envelope::event("e0", "state.changed", json!({"snapshot": snap, "you": w}));
            let line = ev.encode().unwrap_or_default();
            if c.tx.try_send(line).is_err() {
                dead.push(w.clone()); // slow consumer: drop the connection rather than buffer without bound
            }
        }
        for w in dead {
            g.conns.remove(&w);
        }
        drop(g);
        // Every lease change is broadcast: upstream connections and tools of the previous activation end here.
        self.capabilities.lease_moved(self);
    }

    fn snapshot_json(&self) -> Value {
        let mut g = self.lock();
        g.coord
            .snapshot()
            .ok()
            .and_then(|s| serde_json::to_value(s).ok())
            .unwrap_or(Value::Null)
    }

    /// Payload of a successful `auth`.
    pub fn auth_payload(&self) -> Value {
        json!({
            "gatewayVersion": crate::VERSION,
            "protocolVersion": codemcp_protocol::PROTOCOL_VERSION,
            "pid": std::process::id(),
            "recoveredFromCorruption": self.recovered,
            "snapshot": self.snapshot_json(),
        })
    }

    /// Handles one authenticated request from `window`.
    pub async fn handle(self: &Arc<Self>, window: &str, req: &Envelope) -> Envelope {
        let id = self.next_id("g");
        let method = req.method.as_deref().unwrap_or("");
        let out = match method {
            "workspace.update" => {
                let r = self.workspace_update(window, &req.payload);
                self.viewer_recheck(window);
                r
            }
            "workspace.hostState" => self.host_state(window, &req.payload),
            "coordinator.getState" => Ok(self.snapshot_json()),
            "coordinator.activate" => self.activate(window),
            "coordinator.deactivate" => self.deactivate_checked(window, &req.payload).await,
            "coordinator.reconcile" => self.reconcile(&req.payload).await,
            "operations.list" => self.operations_list(&req.payload).await,
            "operations.get" => self.operations_get(&req.payload).await,
            "operations.blockers" => self.operations_blockers().await,
            "operations.stop" => self.operations_stop(window, &req.payload).await,
            "operations.stopEligible" => self.operations_stop_eligible(window).await,
            "eval.toolCall" | "eval.toolCancel" | "eval.toolList" => {
                self.eval_bridge(window, method, &req.payload).await
            }
            "approvals.pending" => Ok(self.ops.pending_json()),
            "policy.get" => self.policy_get(),
            "plansession.list" => Ok(self.plan_sessions.list()),
            "plansession.end" | "plansession.enroll" => self.plan_session_act(method, &req.payload),
            "policy.set" => self.policy_set(&req.payload),
            "internal.workspaceInfo" => self.workspace_info().await,
            "audit.list" => Ok(self.audit.list(
                req.payload
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map_or(100, |l| usize::try_from(l).unwrap_or(100).min(1000)),
            )),
            m if m.starts_with("trace.") => self.trace_call(window, m, &req.payload).await,
            "gateway.info" => Ok(self.gateway_info()),
            "browser.closeAll" => {
                self.browser.shutdown().await;
                Ok(json!({}))
            }
            "browser.configure" => self.browser_configure(&req.payload),
            "attention.set" => self.attention_set(window, &req.payload),
            "telemetry.configure" => self.telemetry.configure(&req.payload),
            "telemetry.record" => self.telemetry.record_from_window(&req.payload),
            "telemetry.report.build" => self.telemetry.build_report(
                &req.payload,
                &self.audit.list(200),
                &self.audit.metrics(),
            ),
            "telemetry.report.send" => self.telemetry.send_report(&req.payload).await,
            "browser.status" => Ok(self.browser_status()),
            "browser.test" => self.browser_test().await,
            m if m.starts_with("accounts.") => self.accounts_call(window, m, &req.payload).await,
            "browser.sessions" => Ok(self.browser_sessions()),
            "browser.session.close" => self.browser_session_close(window, &req.payload).await,
            m if m.starts_with("profiles.") => self.profiles_call(window, m, &req.payload).await,
            m if m.starts_with("viewer.") => self.viewer_call(window, m, &req.payload).await,
            "tunnel.openai.configure" => {
                let _gate = self.auth_gate.lock().await;
                self.tunnel_configure(&req.payload)
            }
            "tunnel.openai.clear" => self.tunnels().map(|t| t.clear()),
            "tunnel.openai.status" => self.tunnels().map(|t| t.status()),
            "mcp.configure" => self.mcp_configure(&req.payload),
            "mcp.client.dismiss" => self.mcp_client_dismiss(&req.payload),
            "localhttp.configure" => self.local_http_configure(&req.payload).await,
            "localhttp.status" => self.local_http().map(|l| l.status()),
            m if m.starts_with("tunnel.cloudflare.") => self.cloudflare_call(m, &req.payload).await,
            m if m.starts_with("oauth.") => self.oauth_call(m, &req.payload).await,
            m if m.starts_with("auth.") => self.auth_call(window, m, &req.payload).await,
            m if m.starts_with("tokens.") => self.tokens_call(window, m, &req.payload).await,
            m if m.starts_with("telegram.") => self.telegram_call(window, m, &req.payload).await,
            m if m.starts_with("capabilities.") => {
                self.capabilities_call(window, m, &req.payload).await
            }
            "ingress.setLocalAuth" => self.set_local_auth(&req.payload).await,
            m if m.starts_with("managed.") || m.starts_with("agents.managed.") => {
                self.managed_call(window, m, &req.payload).await
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        };
        match out {
            Ok(p) => Envelope::ok_response(req, &id, p),
            Err(e) => Envelope::error_response(Some(&req.id), &id, e),
        }
    }

    /// Installs the backend that runs the calls of eval cells through the one tool pipeline (once, at startup).
    pub fn set_backend(&self, b: std::sync::Weak<crate::backend::HubBackend>) {
        let _ = self.backend.set(b);
    }

    /// The backend every call goes through.
    pub(crate) fn backend(&self) -> Option<Arc<crate::backend::HubBackend>> {
        self.backend.get()?.upgrade()
    }

    /// `eval.toolCall`, `eval.toolCancel` and `eval.toolList`: the capability bridge of the eval cells of this window.
    async fn eval_bridge(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let backend = self
            .backend
            .get()
            .and_then(std::sync::Weak::upgrade)
            .ok_or_else(|| {
                ProtocolError::new(ErrorCode::TransportUnavailable, "the gateway is starting")
            })?;
        match method {
            "eval.toolCall" => backend.nested_call(window, p).await,
            "eval.toolCancel" => backend.nested_cancel(window, p),
            _ => backend.nested_list(window, p),
        }
    }

    /// `attention.set`: the window's focus and the owner's switch for system notifications. Both are optional
    /// booleans; anything else is refused.
    fn attention_set(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let flag = |key: &str| match p.get(key) {
            None => Ok(None),
            Some(Value::Bool(b)) => Ok(Some(*b)),
            Some(_) => Err(bad(&format!("{key} must be true or false"))),
        };
        if let Some(obj) = p.as_object()
            && let Some(k) = obj
                .keys()
                .find(|k| !matches!(k.as_str(), "enabled" | "focused"))
        {
            return Err(bad(&format!("unknown attention setting `{k}`")));
        }
        let (enabled, focused) = (flag("enabled")?, flag("focused")?);
        if let Some(on) = enabled {
            self.attention.set_enabled(on);
        }
        if let Some(f) = focused {
            self.attention.set_focused(window, f);
        }
        Ok(json!({}))
    }

    /// Applies the owner's browser settings. Only `camoufoxExecutable`, `privateHeadless`, `agentHeadless` and
    /// `allowPrivateNetwork` exist;
    /// any other key is refused. New sessions use them.
    fn browser_configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        if let Some(obj) = p.as_object()
            && let Some(k) = obj.keys().find(|k| {
                !matches!(
                    k.as_str(),
                    "camoufoxExecutable"
                        | "privateHeadless"
                        | "agentHeadless"
                        | "allowPrivateNetwork"
                )
            })
        {
            return Err(bad(&format!("unknown browser setting `{k}`")));
        }
        let cur = self.browser.settings();
        let camoufox_executable = match p.get("camoufoxExecutable") {
            None => cur.camoufox_executable.clone(),
            Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() && s.len() < 4096 && !s.contains('\0') => {
                Some(std::path::PathBuf::from(s))
            }
            Some(_) => return Err(bad("camoufoxExecutable must be a path or null")),
        };
        // Owner-only (this is an owner IPC method, never an MCP tool): off unless the owner says so, and it must be a boolean.
        let allow_private_network = match p.get("allowPrivateNetwork") {
            None => cur.allow_private_network,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err(bad("allowPrivateNetwork must be true or false")),
        };
        let private_headless = match p.get("privateHeadless") {
            None => cur.private_headless,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err(bad("privateHeadless must be true or false")),
        };
        let agent_headless = match p.get("agentHeadless") {
            None => cur.agent_headless,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err(bad("agentHeadless must be true or false")),
        };
        self.browser.configure(codemcp_browser::Settings {
            allow_private_network,
            camoufox_executable,
            private_headless,
            agent_headless,
            headless: cur.headless,
        });
        Ok(json!({}))
    }

    /// The person's provider sign-in operations (an editor user action, never an MCP tool).
    async fn accounts_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        use crate::accounts::AccountError;
        let id = p.get("provider").and_then(Value::as_str).unwrap_or("");
        let fail = |e: AccountError| match e {
            AccountError::Unknown => {
                ProtocolError::new(ErrorCode::InvalidRequest, "unknown account")
            }
            AccountError::NeedsUser(m) => ProtocolError::new(ErrorCode::UnsupportedCapability, m),
            AccountError::Browser(b) => ProtocolError::new(
                match b {
                    codemcp_browser::BrowserError::Unavailable(_) => {
                        ErrorCode::UnsupportedCapability
                    }
                    codemcp_browser::BrowserError::Capacity(_) => ErrorCode::RateLimited,
                    _ => ErrorCode::Internal,
                },
                b.to_string(),
            ),
            AccountError::Store => {
                ProtocolError::new(ErrorCode::Internal, "the sign-in record could not be saved")
            }
        };
        match method {
            "accounts.list" => Ok(self.accounts.list(&self.browser).await),
            "accounts.login" => self.accounts.login(&self.browser, id).await.map_err(fail),
            "accounts.verify" => self.accounts.verify(&self.browser, id).await.map_err(fail),
            "accounts.finish" => self.accounts.finish(&self.browser, id).await.map_err(fail),
            // Sign in without the person (credentials fetched from this window for this use only).
            "accounts.autoLogin" => {
                let broker = crate::accounts::WindowBroker::new(Arc::clone(self), window);
                self.accounts
                    .auto_login(&self.browser, &broker, id)
                    .await
                    .map_err(fail)
            }
            "accounts.disconnect" => self
                .accounts
                .disconnect(&self.browser, id)
                .await
                .map_err(fail),
            "accounts.forget" => self.accounts.forget(&self.browser, id).await.map_err(fail),
            // Moves the sign-ins of the old per-account profiles into the shared one (see `accounts::migrate`).
            "accounts.migrate" => self.accounts.migrate(&self.browser).await.map_err(fail),
            "accounts.migrateResolve" => self
                .accounts
                .migrate_resolve(
                    &self.browser,
                    p.get("action").and_then(Value::as_str).unwrap_or(""),
                )
                .await
                .map_err(fail),
            m if m.starts_with("accounts.chat.") => {
                self.chat_call(window, m, p).await.map_err(fail)
            }
            "accounts.configure" => {
                if let Some(on) = p.get("verifyInContext").and_then(Value::as_bool) {
                    self.accounts.set_verify_in_context(on);
                }
                Ok(json!({}))
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    /// Chat tabs of tasks: opened for the person (never by an MCP tool), bound to the lease of the window that asks.
    async fn chat_call(
        &self,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, crate::accounts::AccountError> {
        use crate::accounts::{AccountError, ChatSpec};
        let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("");
        let attempt = p.get("attempt").and_then(Value::as_i64).unwrap_or(1);
        match method {
            "accounts.chat.open" => {
                let lease = self.lease().map_err(|_| {
                    AccountError::NeedsUser("coordination is unavailable".to_owned())
                })?;
                let (State::Active, Some(w), Some(ws)) = (
                    lease.state,
                    lease.window_id.as_deref(),
                    lease.workspace_identity.as_deref(),
                ) else {
                    return Err(AccountError::NeedsUser("no workspace is active".to_owned()));
                };
                if w != window {
                    return Err(AccountError::NeedsUser(
                        "only the window that holds the active workspace can open a task chat"
                            .to_owned(),
                    ));
                }
                self.accounts
                    .chat_open(
                        &self.browser,
                        ChatSpec {
                            account: s("provider"),
                            agent_id: s("agentId"),
                            attempt,
                            workspace: ws,
                            generation: u64::try_from(lease.generation).unwrap_or(0),
                            allow_regular: p.get("allowRegular").and_then(Value::as_bool)
                                == Some(true),
                        },
                    )
                    .await
            }
            "accounts.chat.recheck" => {
                self.accounts
                    .chat_recheck(
                        &self.browser,
                        s("agentId"),
                        attempt,
                        p.get("allowRegular").and_then(Value::as_bool) == Some(true),
                    )
                    .await
            }
            "accounts.chat.close" => Ok(self
                .accounts
                .chat_close(&self.browser, s("agentId"), attempt)
                .await),
            "accounts.chat.closeTask" => {
                self.accounts
                    .chat_close_task(&self.browser, s("agentId"))
                    .await;
                Ok(json!({}))
            }
            "accounts.chat.list" => Ok(self.accounts.chat_list(&self.browser).await),
            _ => Err(AccountError::NeedsUser("unknown chat operation".to_owned())),
        }
    }

    /// The user's "Test" action: opens and closes one throw-away Camoufox session.
    pub(crate) async fn browser_test(&self) -> Result<Value, ProtocolError> {
        Ok(match self.browser.probe_browser().await {
            Ok(()) => json!({"ok": true}),
            Err(e) => json!({"ok": false, "kind": e.kind(), "message": e.to_string()}),
        })
    }

    /// The browser's state, the settings in force and the registry (for the editor user; contains no page content).
    pub(crate) fn browser_status(&self) -> Value {
        let status = self.browser.status();
        let s = self.browser.settings();
        json!({
            "privateHeadless": s.private_headless,
            "agentHeadless": s.agent_headless,
            "allowPrivateNetwork": s.allow_private_network,
            "adapters": [status.to_json()],
            "sessions": self.browser.summaries().iter().map(|x| json!({
                "id": x.id, "provider": x.provider, "taskId": x.task_id,
                "workspace": x.workspace, "generation": x.generation, "tabId": x.tab_id,
                "createdMs": x.created_ms, "lastUsedMs": x.last_used_ms, "status": x.status,
            })).collect::<Vec<_>>(),
        })
    }

    /// Records what the MCP endpoint offers (once, at startup): versions, transports, bind address and tool count.
    pub fn set_info(&self, v: Value) {
        let _ = self.info.set(v);
    }

    /// Installs the MCP dispatcher (once, at startup). Weak: the dispatcher's backend owns the hub.
    pub fn set_mcp(&self, mcp: &Arc<codemcp_mcp::McpServer>) {
        let _ = self.mcp.set(Arc::downgrade(mcp));
    }

    /// The effective public MCP mode.
    pub fn mcp_mode(&self) -> McpMode {
        self.mcp
            .get()
            .and_then(std::sync::Weak::upgrade)
            .map_or_else(McpMode::default, |m| m.mode())
    }

    pub(crate) fn mcp_status(&self) -> Option<Value> {
        let mcp = self.mcp.get()?.upgrade()?;
        Some(json!({
            "mode": mcp.mode().as_str(),
            "toolCount": mcp.registry().tools().count(),
            "publicToolCount": mcp.public_tool_count(),
            "staleSessions": mcp.stale_sessions(),
            "clients": self.stale_clients(&mcp),
        }))
    }

    pub(crate) fn mcp_server(&self) -> Result<Arc<codemcp_mcp::McpServer>, ProtocolError> {
        self.mcp
            .get()
            .and_then(std::sync::Weak::upgrade)
            .ok_or_else(|| ProtocolError::new(ErrorCode::Internal, "the MCP server is not ready"))
    }

    /// `mcp.configure {mode}`: the owner's choice of public tool surface. It changes what clients are shown and may
    /// name, never what they may do, so nothing running is interrupted and no policy state is touched. Kept in the
    /// state directory so that every window and a restart agree.
    fn mcp_configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        let mode = p
            .get("mode")
            .and_then(Value::as_str)
            .and_then(McpMode::parse)
            .ok_or_else(|| {
                ProtocolError::new(ErrorCode::InvalidRequest, "mode must be code or direct")
            })?;
        let mcp = self.mcp_server()?;
        std::fs::write(self.cfg.mcp_mode_path(), mode.as_str()).map_err(|_| {
            ProtocolError::new(ErrorCode::Internal, "the MCP mode could not be saved")
        })?;
        mcp.set_mode(mode);
        Ok(self.mcp_status().unwrap_or_default())
    }

    /// Health facts for the editor's management UI. Contains no tokens, credentials or arguments.
    fn gateway_info(&self) -> Value {
        let mut v = self.info.get().cloned().unwrap_or_else(|| json!({}));
        v["version"] = json!(crate::VERSION);
        v["protocolVersion"] = json!(codemcp_protocol::PROTOCOL_VERSION);
        v["uptimeMs"] =
            json!(u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX));
        v["metrics"] = self.audit.metrics();
        if let Some(mcp) = self.mcp_status() {
            v["mcp"] = mcp;
        }
        v["localAuth"] = json!(self.local_auth_mode());
        let local = self.local_http.get();
        v["localHttp"] = local.map_or_else(|| json!({"enabled": false}), |l| l.status());
        v["bindAddress"] = local
            .and_then(|l| l.bind_address())
            .map_or(Value::Null, Value::String);
        v["transports"] = json!(if local.is_some_and(|l| l.is_enabled()) {
            vec!["streamable-http (loopback)"]
        } else {
            Vec::<&str>::new()
        });
        v["browser"] =
            json!({"camoufox": self.browser.status().to_json(), "sessions": self.browser.count()});
        v
    }

    /// Installs the tunnel manager (once, at startup).
    pub fn set_tunnels(&self, t: Arc<crate::tunnel::TunnelManager>) {
        let _ = self.tunnels.set(t);
    }

    /// Installs the local HTTP service (once, at startup).
    pub fn set_local_http(&self, l: Arc<crate::local_http::LocalHttpService>) {
        let _ = self.local_http.set(l);
    }

    /// The local HTTP service, when installed.
    pub fn local_http_service(&self) -> Option<&Arc<crate::local_http::LocalHttpService>> {
        self.local_http.get()
    }

    fn local_http(&self) -> Result<&Arc<crate::local_http::LocalHttpService>, ProtocolError> {
        self.local_http.get().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "the local HTTP endpoint is not available",
            )
        })
    }

    async fn local_http_configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        let enabled = p
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "enabled is required"))?;
        let status = self.local_http()?.set_enabled(enabled).await?;
        if !enabled {
            // Disabling revokes the local token.
            self.catalogs.forget("local-");
        }
        Ok(status)
    }

    /// Installs the Cloudflare manager (once, at startup).
    pub fn set_cloudflare(&self, c: Arc<crate::cloudflare::CloudflareManager>) {
        let _ = self.cloudflare.set(c);
    }

    async fn cloudflare_call(&self, method: &str, p: &Value) -> Result<Value, ProtocolError> {
        let _gate = if matches!(
            method,
            "tunnel.cloudflare.configure" | "tunnel.cloudflare.quick.start"
        ) {
            let gate = self.auth_gate.lock().await;
            self.refuse_while_local_none("Cloudflare tunnels")?;
            Some(gate)
        } else {
            None
        };
        let cf = self.cloudflare()?;
        match method {
            "tunnel.cloudflare.configure" => {
                let r = cf.configure_named(p).await;
                // OAuth follows the Named Tunnel: it moves onto (or off) it as soon as it is set up or changed.
                if let Some(o) = self.oauth_manager() {
                    o.refresh_ingress().await;
                }
                r
            }
            "tunnel.cloudflare.quick.start" => cf.start_quick(p).await,
            "tunnel.cloudflare.stop" => {
                let r = cf
                    .stop(p.get("mode").and_then(Value::as_str).unwrap_or(""))
                    .await;
                if let Some(o) = self.oauth_manager() {
                    o.refresh_ingress().await;
                }
                r
            }
            "tunnel.cloudflare.status" => Ok(cf.status().await),
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    /// The Cloudflare manager, when installed.
    pub fn cloudflare_manager(&self) -> Option<&Arc<crate::cloudflare::CloudflareManager>> {
        self.cloudflare.get()
    }

    fn cloudflare(&self) -> Result<&Arc<crate::cloudflare::CloudflareManager>, ProtocolError> {
        self.cloudflare.get().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "Cloudflare tunnels are not available",
            )
        })
    }

    /// The tunnel manager, when installed.
    pub fn tunnel_manager(&self) -> Option<&Arc<crate::tunnel::TunnelManager>> {
        self.tunnels.get()
    }

    fn tunnels(&self) -> Result<&Arc<crate::tunnel::TunnelManager>, ProtocolError> {
        self.tunnels.get().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "tunnels are not available",
            )
        })
    }

    fn tunnel_configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        self.refuse_while_local_none("the OpenAI tunnel")?;
        let s = |k: &str| {
            p.get(k)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty() && v.len() <= 4096)
        };
        let (Some(id), Some(key)) = (s("tunnelId"), s("apiKey")) else {
            return Err(ProtocolError::new(
                ErrorCode::InvalidRequest,
                "tunnelId and apiKey are required",
            ));
        };
        let tunnels = self.tunnels()?;
        if p.get("onlyIfChanged").and_then(Value::as_bool) == Some(true) {
            tunnels.configure_if_changed(id, key)
        } else {
            tunnels.configure(id, key)
        }
    }

    fn workspace_update(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let s = |k: &str| {
            p.get(k)
                .and_then(Value::as_str)
                .filter(|v| v.len() <= 256)
                .map(str::to_owned)
        };
        let label = s("label").ok_or_else(|| bad("label required"))?;
        let environment = s("environment").ok_or_else(|| bad("environment required"))?;
        let editor = s("editor").unwrap_or_default();
        let folders: Vec<FolderUri> =
            serde_json::from_value(p.get("folders").cloned().unwrap_or(json!([])))
                .map_err(|_| bad("invalid folders"))?;
        if folders.len() > 64
            || folders
                .iter()
                .any(|f| f.path.len() > 4096 || f.authority.len() > 256 || f.scheme.len() > 32)
        {
            return Err(bad("too many or oversized folders"));
        }
        let identity = if folders.is_empty() {
            None
        } else {
            Some(
                workspace_identity(&environment, &folders)
                    .map_err(|_| bad("invalid workspace folder"))?,
            )
        };
        let binding = crate::roots::binding(&environment, &folders)
            .map_err(|_| bad("invalid workspace folder"))?;
        let info = WindowInfo {
            window_id: window.to_owned(),
            label,
            editor,
            environment,
            workspace_identity: identity.clone(),
        };
        let reg = self.lock().coord.register_window(info).map_err(perr)?;
        {
            let mut roots = self.roots.lock().unwrap_or_else(PoisonError::into_inner);
            match binding.clone() {
                Some(b) => roots.insert(window.to_owned(), b),
                None => roots.remove(window),
            };
        }
        self.broadcast();
        Ok(
            json!({"workspaceIdentity": identity, "resumedHolder": reg.resumed_holder, "roots": binding}),
        )
    }

    fn host_state(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let connected = p
            .get("connected")
            .and_then(Value::as_bool)
            .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "connected required"))?;
        self.lock()
            .coord
            .set_host_connected(window, connected)
            .map_err(perr)?;
        self.broadcast();
        Ok(json!({}))
    }

    fn activate(self: &Arc<Self>, window: &str) -> Result<Value, ProtocolError> {
        let t = self.lock().coord.activate(window).map_err(perr)?;
        if let Transfer::Waiting { .. } = t {
            self.schedule_deadline();
        }
        self.broadcast();
        Ok(transfer_json(&t))
    }

    /// Bounds the handoff that is pending now, if any. The timer ends that handoff only, never a later one.
    pub(crate) fn schedule_deadline(self: &Arc<Self>) {
        let Ok(Some(handoff)) = self.lock().coord.pending_handoff() else {
            return;
        };
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(hub.cfg.transfer_deadline).await;
            {
                let mut g = hub.lock();
                if !matches!(g.coord.pending_handoff(), Ok(Some(now)) if now == handoff) {
                    return;
                }
                let _ = g.coord.settle_transfer(true);
            }
            hub.broadcast();
        });
    }

    pub(crate) fn deactivate(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let generation = p
            .get("generation")
            .and_then(Value::as_i64)
            .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "generation required"))?;
        self.lock()
            .coord
            .deactivate(window, generation)
            .map_err(perr)?;
        self.broadcast();
        Ok(json!({}))
    }

    /// `coordinator.reconcile`: forgets operations of unknown outcome and frees a blocked workspace. It is only done on
    /// the person's explicit say-so, after they checked for themselves what those operations did.
    async fn reconcile(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        if p.get("acknowledged").and_then(Value::as_bool) != Some(true) {
            return Err(ProtocolError::new(
                ErrorCode::InvalidRequest,
                "reconciling needs acknowledged:true after the outcome of the unknown operations was checked independently",
            ));
        }
        // What the workspace host could not prove gone is dropped from its list on the same say-so (it is never reported as
        // stopped). Best effort: with no active workspace there is no host list to drop from.
        let host_dropped = self.reconcile_host().await;
        let did = self.lock().coord.reconcile().map_err(perr)?;
        self.broadcast();
        Ok(json!({"reconciled": did, "hostReconciled": host_dropped}))
    }

    pub(crate) fn policy_workspace(&self) -> Option<String> {
        self.lease()
            .ok()
            .filter(|l| l.state == State::Active)
            .and_then(|l| l.workspace_identity)
    }

    /// `plansession.end` and `plansession.enroll`: owner actions on one plan mode session, named by its masked handle.
    fn plan_session_act(&self, method: &str, p: &Value) -> Result<Value, ProtocolError> {
        let handle = p
            .get("handle")
            .and_then(Value::as_str)
            .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "handle is required"))?;
        let done = if method == "plansession.end" {
            self.plan_sessions.end(handle)
        } else {
            self.plan_sessions.enroll(handle)
        };
        Ok(json!({ "done": done }))
    }

    /// `policy.get`
    fn policy_get(&self) -> Result<Value, ProtocolError> {
        Ok(self.policy.describe(self.policy_workspace().as_deref()))
    }

    /// `policy.set`: changes the mode of the active workspace. Full Control needs `confirmed:true`. Grants made under the
    /// old mode end; prompts already on screen keep asking (a change never approves a request retroactively).
    fn policy_set(&self, p: &Value) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let mode = p
            .get("mode")
            .and_then(Value::as_str)
            .and_then(crate::policy::Mode::parse)
            .ok_or_else(|| bad("unknown permission mode"))?;
        if mode == crate::policy::Mode::FullControl
            && p.get("confirmed").and_then(Value::as_bool) != Some(true)
        {
            return Err(bad("Full Control must be confirmed"));
        }
        let ws = self
            .policy_workspace()
            .ok_or_else(|| ProtocolError::new(ErrorCode::NotActive, "no workspace is active"))?;
        // Saved first, published and grants ended in one step; a failed save leaves the old mode in force.
        let changed = self
            .policy
            .set(&ws, mode, || self.grants.clear())
            .map_err(|_| {
                ProtocolError::new(
                    ErrorCode::Internal,
                    "the permission mode could not be saved; the previous mode is still in force",
                )
            })?;
        let _ = changed;
        self.broadcast();
        Ok(self.policy.describe(Some(&ws)))
    }

    /// The folders `window` last reported; none for an unknown window or one without folders.
    pub(crate) fn root_binding(&self, window: &str) -> Option<codemcp_protocol::RootBinding> {
        self.roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(window)
            .cloned()
    }

    /// Runs one internal tool of the workspace host on behalf of the local UI (never an MCP caller). It is journalled
    /// and fenced like any other call.
    pub async fn internal_call(
        self: &Arc<Self>,
        tool: &str,
        category: codemcp_protocol::Category,
        args: Value,
        deadline_ms: u64,
    ) -> Result<Value, ProtocolError> {
        let lease = self.lock().coord.lease().map_err(perr)?;
        let (Some(window), Some(ws), State::Active) = (
            lease.window_id.clone(),
            lease.workspace_identity.clone(),
            lease.state,
        ) else {
            return Err(ProtocolError::new(
                ErrorCode::NotActive,
                "no workspace is active",
            ));
        };
        let roots = self.root_binding(&window);
        let env = ExecutionEnvelope {
            request_id: self.next_id("req-"),
            operation_id: self.next_id(&format!("op-{}-", now_ms())),
            caller_id: crate::operations::UI_CALLER.into(),
            window_instance_id: window,
            workspace_identity: ws,
            activation_generation: u64::try_from(lease.generation).unwrap_or(0),
            task_id: None,
            tool: tool.to_owned(),
            category,
            args,
            deadline_unix_ms: now_ms() + deadline_ms,
            cancellation_id: None,
            agent_id: None,
            attempt_generation: None,
            execution_workspace_id: None,
            source_revision: None,
            intent: None,
            idempotency_key: None,
            parent_operation_id: None,
            path_policy: None,
            context_filter: None,
            roots,
        };
        let payload = self.execute(env).await?;
        Ok(payload
            .get("structuredContent")
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// After operations finish, a pending handoff may be able to complete.
    fn maybe_settle(&self) {
        let mut g = self.lock();
        if g.coord
            .lease()
            .is_ok_and(|l: Lease| l.state == State::Transferring)
        {
            let _ = g.coord.settle_transfer(false);
        }
    }

    /// Sends a request to a window and awaits its answer (bounded by `timeout`).
    pub async fn request_window(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value, ProtocolError> {
        let id = self.next_id("h");
        let (tx, rx) = oneshot::channel();
        {
            let mut g = self.lock();
            let conn_tx = g.conns.get(window).map(|c| c.tx.clone()).ok_or_else(|| {
                ProtocolError::new(ErrorCode::RemoteDisconnected, "window is not connected")
            })?;
            let line = Envelope::request(&id, method, payload)
                .encode()
                .map_err(|e| ProtocolError::new(e.code, "request too large"))?;
            g.pending.insert(
                id.clone(),
                Pending {
                    window: window.to_owned(),
                    tx,
                },
            );
            if conn_tx.try_send(line).is_err() {
                g.pending.remove(&id);
                return Err(ProtocolError::new(
                    ErrorCode::TransportUnavailable,
                    "window connection is saturated",
                ));
            }
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(ProtocolError::new(
                ErrorCode::TransportUnavailable,
                "request dropped",
            )),
            Err(_) => {
                self.lock().pending.remove(&id);
                Err(ProtocolError::new(
                    ErrorCode::DeadlineExceeded,
                    "window did not answer in time",
                ))
            }
        }
    }

    /// Routes a response from `window` to the request waiting for it. A window can only answer its own requests.
    pub fn on_response(&self, window: &str, env: &Envelope) {
        let Some(corr) = env.correlation_id.as_deref() else {
            return;
        };
        let mut g = self.lock();
        match g.pending.get(corr) {
            Some(p) if p.window == window => {}
            _ => return,
        }
        let Some(p) = g.pending.remove(corr) else {
            return;
        };
        let r = match &env.error {
            Some(e) => Err(ProtocolError::new(e.code, e.message.clone())),
            None => Ok(env.payload.clone()),
        };
        let _ = p.tx.send(r);
    }

    /// Executes a tool call on the window it was authorized for. The call is admitted against the lease (window,
    /// workspace identity, generation), recorded as an operation, dispatched, and its outcome recorded. A stale
    /// call fails; it is never re-routed to whatever workspace is active now.
    pub async fn execute(self: &Arc<Self>, env: ExecutionEnvelope) -> Result<Value, ProtocolError> {
        let remaining = self.admit(&env)?;
        let payload = serde_json::to_value(&env)
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "encode"));
        let result = match payload {
            Ok(payload) => {
                self.request_window(
                    &env.window_instance_id,
                    "host.exec",
                    payload,
                    Duration::from_millis(remaining),
                )
                .await
            }
            Err(e) => Err(e),
        };
        self.settle(&env, &result, false);
        result
    }

    /// Runs an operation that executes in the gateway itself (browser tools) under the SAME admission as a workspace
    /// operation: it is journalled against the live lease before it starts and finished afterwards, whatever happens
    /// to the caller. A deadline abandons the work and settles the journal; an effect of unknown fate is reported to
    /// the caller as such but does not block the workspace (the effect is in a browser, not in the project).
    pub async fn execute_local<F, Fut>(
        self: &Arc<Self>,
        env: ExecutionEnvelope,
        run: F,
    ) -> Result<Value, ProtocolError>
    where
        F: FnOnce(ExecutionEnvelope) -> Fut,
        Fut: std::future::Future<Output = Result<Value, ProtocolError>>,
    {
        let remaining = self.admit(&env)?;
        let keep = env.clone();
        let stop = self.ops.register_cancel(&keep.operation_id);
        let result = tokio::select! {
            r = tokio::time::timeout(Duration::from_millis(remaining), run(env)) => match r {
                Ok(r) => r,
                Err(_) => Err(ProtocolError::new(
                    ErrorCode::DeadlineExceeded,
                    "the operation did not finish in time and was abandoned",
                )),
            },
            () = stop.notified() => Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "stopped at the person's request",
            )),
        };
        self.ops.unregister_cancel(&keep.operation_id);
        self.settle(&keep, &result, true);
        result
    }

    /// Runs a call of an upstream server under the same admission and journal as any operation. At the deadline or on
    /// the person's stop the token is cancelled and the call reports what is known. An effect of unknown fate is
    /// recorded as such without blocking the workspace (it happened, if at all, at the server).
    pub(crate) async fn execute_upstream<F, Fut>(
        self: &Arc<Self>,
        env: ExecutionEnvelope,
        run: F,
    ) -> Result<Value, ProtocolError>
    where
        F: FnOnce(ExecutionEnvelope, codemcp_upstream::CancellationToken) -> Fut,
        Fut: Future<Output = Result<Value, crate::capabilities::Failure>>,
    {
        let remaining = self.admit(&env)?;
        let (operation, effectful) = (env.operation_id.clone(), env.category.is_effectful());
        let stop = self.ops.register_cancel(&operation);
        let cancel = codemcp_upstream::CancellationToken::new();
        let call = run(env, cancel.clone());
        tokio::pin!(call);
        let finished = tokio::select! {
            r = &mut call => Some(r),
            () = tokio::time::sleep(Duration::from_millis(remaining)) => None,
            () = stop.notified() => None,
        };
        let result = match finished {
            Some(r) => r,
            None => {
                cancel.cancel();
                call.await
            }
        };
        self.ops.unregister_cancel(&operation);
        let outcome = match &result {
            Ok(_) => Outcome::Completed,
            Err(f) if f.unknown && effectful => Outcome::Uncertain,
            Err(f) if f.error.code == ErrorCode::Cancelled => Outcome::Cancelled,
            Err(_) => Outcome::Failed,
        };
        let _ = self.lock().coord.finish_operation(&operation, outcome);
        self.maybe_settle();
        self.broadcast();
        result.map_err(|f| f.error)
    }

    /// Journals the start of an operation against the current lease (refused when the lease moved).
    fn admit(&self, env: &ExecutionEnvelope) -> Result<u64, ProtocolError> {
        let remaining = env.deadline_unix_ms.saturating_sub(now_ms());
        if remaining == 0 {
            return Err(ProtocolError::new(
                ErrorCode::DeadlineExceeded,
                "deadline passed before dispatch",
            ));
        }
        let generation = i64::try_from(env.activation_generation).map_err(|_| {
            ProtocolError::new(ErrorCode::InvalidRequest, "generation out of range")
        })?;
        let adm = Admission {
            window_id: &env.window_instance_id,
            workspace_identity: &env.workspace_identity,
            generation,
        };
        let note = self.ops.take_note(&env.operation_id);
        self.lock()
            .coord
            .begin_operation_as(
                &adm,
                &env.operation_id,
                env.category,
                &env.tool,
                &OpMeta {
                    caller: &env.caller_id,
                    idempotency_key: env.idempotency_key.as_deref(),
                    intent: env.intent.as_deref(),
                    agent_id: env.agent_id.as_deref(),
                    attempt: env.attempt_generation,
                    source_revision: env.source_revision.as_deref(),
                    execution_workspace: env.execution_workspace_id.as_deref(),
                    ingress: note.as_ref().map(|n| n.0.as_str()),
                    summary: note.as_ref().map(|n| n.1.as_str()),
                    parent_operation: env.parent_operation_id.as_deref(),
                },
            )
            .map_err(perr)?;
        Ok(remaining)
    }

    /// Finishes the journal entry of an admitted operation. `local` operations never block the workspace.
    fn settle(&self, env: &ExecutionEnvelope, result: &Result<Value, ProtocolError>, local: bool) {
        let outcome = match result {
            Ok(_) => Outcome::Completed,
            Err(e) if e.code == ErrorCode::Cancelled => Outcome::Cancelled,
            Err(e)
                if !local
                    && matches!(
                        e.code,
                        ErrorCode::TransportUnavailable
                            | ErrorCode::DeadlineExceeded
                            | ErrorCode::RemoteDisconnected
                    ) =>
            {
                if env.category.is_effectful() {
                    Outcome::Unknown
                } else {
                    Outcome::Cancelled
                }
            }
            Err(_) => Outcome::Failed,
        };
        let _ = self
            .lock()
            .coord
            .finish_operation(&env.operation_id, outcome);
        self.maybe_settle();
        self.broadcast();
    }

    async fn workspace_info(self: &Arc<Self>) -> Result<Value, ProtocolError> {
        let lease = self.lock().coord.lease().map_err(perr)?;
        let (Some(window), Some(ws), State::Active) = (
            lease.window_id.clone(),
            lease.workspace_identity.clone(),
            lease.state,
        ) else {
            return Err(ProtocolError::new(
                ErrorCode::NotActive,
                "no workspace is active",
            ));
        };
        let roots = self.root_binding(&window);
        let env = ExecutionEnvelope {
            request_id: self.next_id("req-"),
            operation_id: self.next_id(&format!("op-{}-", now_ms())),
            caller_id: "gateway-internal".into(),
            window_instance_id: window,
            workspace_identity: ws,
            activation_generation: u64::try_from(lease.generation).unwrap_or(0),
            task_id: None,
            tool: "workspace_info".into(),
            category: codemcp_protocol::Category::Read,
            args: json!({}),
            deadline_unix_ms: now_ms() + 10_000,
            cancellation_id: None,
            agent_id: None,
            attempt_generation: None,
            execution_workspace_id: None,
            source_revision: None,
            intent: None,
            idempotency_key: None,
            parent_operation_id: None,
            path_policy: None,
            context_filter: None,
            roots,
        };
        let payload = self.execute(env).await?;
        Ok(payload
            .get("structuredContent")
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// After a restart a previous holder gets a grace period to reconnect; otherwise it is treated as gone.
    pub fn start_holder_grace(self: &Arc<Self>) {
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(hub.cfg.holder_grace).await;
            let holder = {
                let mut g = hub.lock();
                let Ok(snap) = g.coord.snapshot() else { return };
                let l = snap.lease;
                l.window_id.filter(|w| {
                    l.state.is_held() && !snap.windows.iter().any(|x| x.info.window_id == *w)
                })
            };
            if let Some(w) = holder {
                let _ = hub.lock().coord.window_gone(&w);
                hub.broadcast();
            }
        });
    }

    /// Verifies the persisted lease history (diagnostics and tests). Returns the number of grants.
    pub fn audit(&self) -> Result<usize, String> {
        self.lock().coord.audit().map_err(|e| e.to_string())?
    }

    /// Current lease (diagnostics and tests).
    pub fn lease(&self) -> Result<Lease, String> {
        self.lock().coord.lease().map_err(|e| e.to_string())
    }

    /// The lease whose work stays alive: until it really leaves, so also while a handoff waits and after one reached its
    /// deadline. Whether NEW work may start is a different question, which only an `active` lease answers with yes.
    pub(crate) fn running_lease(&self) -> Option<Lease> {
        self.lock().coord.running_lease().ok().flatten()
    }

    /// The generation of the lease whose work stays alive.
    pub fn held_generation(&self) -> Option<i64> {
        self.running_lease().map(|l| l.generation)
    }

    /// Effectful operations still open for a generation (diagnostics and tests).
    pub fn open_effectful(&self, generation: i64) -> usize {
        self.lock()
            .coord
            .open_effectful(generation)
            .unwrap_or(usize::MAX)
    }

    /// Request kind check helper for connection loops.
    pub fn is_request(env: &Envelope) -> bool {
        env.kind == Kind::Request
    }
}
