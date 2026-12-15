//! Managed ChatGPT Web subagents: the gateway runtime that joins the sans-IO manager (`codemcp_agents::managed`) with
//! the ChatGPT Temporary Chat driver (`codemcp_browser::chatgpt`).
//!
//! The runtime executes the manager's effects (start an attempt, follow up in the same chat, kill an attempt), maps what
//! the driver observed to the manager's reports and keeps the lease table of attempt -> browser tab. It holds no
//! authority of its own: the claim, the authority of a bound session and the one canonical completion all live in the
//! manager, and a final answer read from the page completes nothing.

use crate::hub::Hub;
use crate::managed_config::ManagedConfig;
use codemcp_agents::managed::FanoutMode;
use codemcp_agents::managed::{
    AttemptPhase, BackendInfo, BackendKind, Clock, Effect, ExitInfo, Limits, ListFilter, Manager,
    RecoveryPolicy, Store, StoreError, SystemClock, redact_secrets,
};
use codemcp_browser::chatgpt::{
    BootstrapInput, BootstrapTools, ConnectorStatus, Driver, DriverError, DriverOptions,
    ErrorCode as DriverCode, Phase, PhaseFn, PreflightOptions, PreflightReport, SessionTab,
    TurnRequest, TurnResult, build_bootstrap, preflight_with,
};
use codemcp_browser::{AdapterId, BoxFut, ManagedBrowser, OpenSpec, SessionInfo};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, Weak};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

/// The system owner of every managed browser tab (a caller id can never contain `~`... the runtime is not a caller).
pub const MANAGED_OWNER: &str = "managed-agents";
/// Provider id of the only managed backend.
pub const BACKEND_ID: &str = "chatgpt-web";
/// How long a successful readiness check is reused.
const READY_TTL: Duration = Duration::from_secs(60);
/// How long a failed readiness check is reused (so a burst of spawns does not open a browser tab each).
const READY_FAIL_TTL: Duration = Duration::from_secs(5);
/// Longest `lastVisibleReply` kept, in characters.
const VISIBLE_CHARS: usize = 2000;
/// Bound of shutdown's wait for tabs to close.
const SHUTDOWN_BOUND: Duration = Duration::from_secs(10);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now_ms() -> i64 {
    SystemClock.now_ms()
}

/// The driver as the runtime uses it: one Temporary Chat in one tab.
pub trait AttemptDriver: Send + Sync {
    /// Opens the chat and runs the first turn to its final answer.
    fn start(&self, req: TurnRequest) -> BoxFut<'_, Result<TurnResult, DriverError>>;
    /// Sends a follow-up in the same chat and runs the turn to its final answer.
    fn follow_up(&self, prompt: String) -> BoxFut<'_, Result<TurnResult, DriverError>>;
    /// Stops generation and closes the tab.
    fn cancel(&self) -> BoxFut<'_, ()>;
}

/// TEST DOUBLE hook: stands for "driver + tab" in logic-only tests. Production wiring never installs one; it always
/// uses the real [`Driver`] over a real browser session.
pub trait AttemptSeam: Send + Sync {
    /// A driver whose phases are reported through `on_phase`.
    fn driver(&self, on_phase: PhaseFn) -> Arc<dyn AttemptDriver>;
    /// What the non-sending readiness preflight finds.
    fn preflight<'a>(&'a self, connector: &'a str) -> BoxFut<'a, PreflightReport>;
}

/// Hooks for tests. Empty (and unreachable from configuration or the environment) in production.
#[doc(hidden)]
#[derive(Clone, Default)]
pub struct Seams {
    /// Point the real driver and preflight at a local fixture origin (`http://127.0.0.1:port`).
    pub driver_origin: Option<String>,
    /// Driver settings for the fixture (timeouts); `on_phase` is always set by the runtime.
    pub driver_options: Option<DriverOptions>,
    /// Replace driver and tab by a double.
    pub attempt: Option<Arc<dyn AttemptSeam>>,
    /// Timers of the manager.
    pub policy: Option<RecoveryPolicy>,
}

struct RealDriver(Arc<Driver>);

impl AttemptDriver for RealDriver {
    fn start(&self, req: TurnRequest) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move { self.0.start(req).await })
    }
    fn follow_up(&self, prompt: String) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move { self.0.follow_up(&prompt).await })
    }
    fn cancel(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.0.cancel().await })
    }
}

/// One live attempt: its driver, its tab, and whether its end was reported.
struct Attempt {
    agent_id: String,
    attempt: i64,
    driver: Arc<dyn AttemptDriver>,
    session: Option<String>,
    exited: AtomicBool,
    killed: AtomicBool,
}

/// What `SpawnAttempt` carries; the claim secret exists only here and in the bootstrap text.
struct Spawn {
    agent_id: String,
    attempt: i64,
    turn: i64,
    task_prompt: String,
    claim_secret: String,
    workspace_identity: String,
    parent_id: Option<String>,
}

struct Ready {
    at: Instant,
    at_ms: i64,
    ok: bool,
    items: Vec<Value>,
    diagnostics: Value,
}

/// State of the managed agent database.
#[derive(Default)]
struct Storage {
    error: Option<String>,
    reset: Option<String>,
}

/// The runtime.
pub struct ManagedRuntime {
    hub: Weak<Hub>,
    dir: PathBuf,
    cfg: RwLock<ManagedConfig>,
    manager: Option<Arc<Manager>>,
    storage: Storage,
    seams: Seams,
    attempts: Mutex<HashMap<(String, i64), Arc<Attempt>>>,
    ready: Mutex<Option<Ready>>,
    visible: Mutex<HashMap<String, (i64, String)>>,
    deadlines: Mutex<HashMap<String, i64>>,
    principals: Mutex<HashMap<String, String>>,
    fanout_overrides: Mutex<HashMap<(String, String), FanoutMode>>,
    shutting: AtomicBool,
}

fn open_store(dir: &Path, storage: &mut Storage) -> Option<Store> {
    let path = dir.join("managed-agents.db");
    match Store::open(&path) {
        Ok(s) => Some(s),
        Err(StoreError::Corrupt) => {
            let stamp = now_ms() / 1000;
            let moved = dir.join(format!("managed-agents.db.corrupt-{stamp}"));
            if std::fs::rename(&path, &moved).is_err() {
                storage.error = Some(
                    "the managed agent database is damaged and could not be moved aside".to_owned(),
                );
                return None;
            }
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(dir.join(format!("managed-agents.db{ext}")));
            }
            match Store::open(&path) {
                Ok(s) => {
                    storage.reset = Some("the managed agent database was damaged; it was moved aside and a new one started (earlier managed agents are gone)".to_owned());
                    Some(s)
                }
                Err(_) => {
                    storage.error =
                        Some("the managed agent database could not be recreated".to_owned());
                    None
                }
            }
        }
        Err(StoreError::Newer(v)) => {
            storage.error = Some(format!(
                "the managed agent database was written by a newer CodeMCP (schema {v}); managed agents are off until CodeMCP is updated"
            ));
            None
        }
        Err(StoreError::Storage) => {
            storage.error = Some("the managed agent database could not be opened".to_owned());
            None
        }
    }
}

impl ManagedRuntime {
    /// Opens the configuration and the database and recovers: every agent that was running when the gateway stopped is
    /// `interrupted` (never resumed) before anything else runs.
    pub fn open(hub: Weak<Hub>, state_dir: &Path, seams: Seams) -> Arc<Self> {
        let dir = state_dir.join("managed");
        let _ = std::fs::create_dir_all(&dir);
        let cfg = ManagedConfig::load(&dir.join("config.json"));
        let mut storage = Storage::default();
        let store = open_store(state_dir, &mut storage);
        let manager = store.and_then(|s| {
            let policy = seams.policy.clone().unwrap_or_default();
            let limits = Limits::default();
            match Manager::new(s, Arc::new(SystemClock), policy, limits) {
                Ok(m) => {
                    let _ = m.recover();
                    Some(Arc::new(m))
                }
                Err(_) => {
                    storage.error = Some("the managed agent manager could not start".to_owned());
                    None
                }
            }
        });
        Arc::new(Self {
            hub,
            dir,
            cfg: RwLock::new(cfg),
            manager,
            storage,
            seams,
            attempts: Mutex::default(),
            ready: Mutex::default(),
            visible: Mutex::default(),
            deadlines: Mutex::default(),
            principals: Mutex::default(),
            fanout_overrides: Mutex::default(),
            shutting: AtomicBool::new(false),
        })
    }

    /// Starts the watchdog: the manager's timers run every second.
    pub fn start(self: &Arc<Self>) -> JoinHandle<()> {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if me.shutting.load(Ordering::SeqCst) {
                    return;
                }
                me.tick();
            }
        })
    }

    fn tick(self: &Arc<Self>) {
        let Some(m) = &self.manager else { return };
        if let Ok(effects) = m.tick() {
            self.execute(effects);
        }
        // A per-agent deadline (`timeoutMs` of agent_spawn) cancels the agent like its owner would.
        let now = now_ms();
        let due: Vec<String> = lock(&self.deadlines)
            .iter()
            .filter(|(_, at)| **at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            lock(&self.deadlines).remove(&id);
            if let Some(v) = m.owner_get(&id)
                && let Some(c) = v["controller"].as_str()
                && let Ok(out) = m.cancel(c, &id)
            {
                self.execute(out.effects);
            }
        }
    }

    /// The manager, when the database could be opened.
    pub fn manager(&self) -> Option<&Arc<Manager>> {
        self.manager.as_ref()
    }

    /// The manager or a message naming why managed agents are unavailable.
    pub fn manager_or_err(&self) -> Result<&Arc<Manager>, ProtocolError> {
        self.manager.as_ref().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                self.storage
                    .error
                    .clone()
                    .unwrap_or_else(|| "managed agent storage is unavailable".to_owned()),
            )
        })
    }

    /// A copy of the configuration.
    pub fn config(&self) -> ManagedConfig {
        self.cfg
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn hub(&self) -> Option<Arc<Hub>> {
        self.hub.upgrade()
    }

    // ---- effects -------------------------------------------------------------------------------------------------

    /// Executes what the manager asked for. Each effect runs on its own task.
    pub fn execute(self: &Arc<Self>, effects: Vec<Effect>) -> Vec<JoinHandle<()>> {
        let mut handles = Vec::new();
        for effect in effects {
            let me = Arc::clone(self);
            match effect {
                Effect::SpawnAttempt {
                    agent_id,
                    attempt,
                    turn,
                    task_prompt,
                    claim_secret,
                    workspace_identity,
                    parent_id,
                    ..
                } => {
                    let spawn = Spawn {
                        agent_id,
                        attempt,
                        turn,
                        task_prompt,
                        claim_secret,
                        workspace_identity,
                        parent_id,
                    };
                    handles.push(tokio::spawn(async move { me.run_attempt(spawn).await }));
                }
                Effect::FollowUp {
                    agent_id,
                    attempt,
                    message,
                    ..
                } => handles.push(tokio::spawn(async move {
                    me.run_follow_up(agent_id, attempt, message).await;
                })),
                Effect::KillAttempt {
                    agent_id,
                    attempt,
                    resource,
                    reason,
                } => handles.push(tokio::spawn(async move {
                    me.kill(agent_id, attempt, resource, reason).await;
                })),
            }
        }
        handles
    }

    fn report_progress(&self, agent_id: &str, attempt: i64, phase: AttemptPhase) {
        if let Some(m) = &self.manager {
            let _ = m.attempt_progress(agent_id, attempt, phase);
        }
    }

    fn phase_fn(&self, agent_id: &str, attempt: i64) -> PhaseFn {
        let mgr = self.manager.clone();
        let agent = agent_id.to_owned();
        Arc::new(move |p: Phase| {
            let phase = match p {
                Phase::SurfaceReady => AttemptPhase::SurfaceReady,
                Phase::ConnectorVerified => AttemptPhase::ConnectorVerified,
                Phase::Submitted => AttemptPhase::Submitted,
                Phase::Generating => AttemptPhase::Generating,
                Phase::ToolActive => AttemptPhase::ToolActive,
                Phase::FinalObserved => AttemptPhase::FinalObserved,
            };
            if let Some(m) = &mgr {
                let _ = m.attempt_progress(&agent, attempt, phase);
            }
        })
    }

    async fn run_attempt(self: Arc<Self>, s: Spawn) {
        let Some(m) = self.manager.clone() else {
            return;
        };
        self.report_progress(&s.agent_id, s.attempt, AttemptPhase::Acquiring);
        let cfg = self.config();
        let Some(view) = m.owner_get(&s.agent_id) else {
            return;
        };
        let generation = view["generation"].as_u64();
        let (driver, session) = match self.acquire(&s, &cfg, generation).await {
            Ok(x) => x,
            Err(detail) => {
                let _ = self.finish_attempt_raw(
                    &s.agent_id,
                    s.attempt,
                    ExitInfo {
                        retryable: false,
                        detail: Some(detail),
                        reason: Some("browser_unavailable".to_owned()),
                        ..ExitInfo::default()
                    },
                );
                return;
            }
        };
        let att = Arc::new(Attempt {
            agent_id: s.agent_id.clone(),
            attempt: s.attempt,
            driver,
            session: session.clone(),
            exited: AtomicBool::new(false),
            killed: AtomicBool::new(false),
        });
        lock(&self.attempts).insert((s.agent_id.clone(), s.attempt), att.clone());
        let resource = json!({"kind": BACKEND_ID, "session": session});
        if m.attempt_started(&s.agent_id, s.attempt, resource).is_err() {
            // The attempt was fenced while the tab opened: nothing may run in it.
            att.killed.store(true, Ordering::SeqCst);
            att.driver.cancel().await;
            lock(&self.attempts).remove(&(s.agent_id.clone(), s.attempt));
            return;
        }
        self.report_progress(&s.agent_id, s.attempt, AttemptPhase::SurfaceReady);
        let tools = BootstrapTools::default();
        let recovery = (s.attempt > 1).then_some(
            "An earlier attempt of this task ended before it reported completion. Whether it changed files before it stopped is unknown.",
        );
        let bootstrap = build_bootstrap(&BootstrapInput {
            agent_id: &s.agent_id,
            workspace_identity: &s.workspace_identity,
            claim_token: &s.claim_secret,
            parent_id: s.parent_id.as_deref(),
            attempt: u32::try_from(s.attempt).unwrap_or(1),
            recovery,
            tool_names: &tools,
        });
        let req = TurnRequest {
            bootstrap,
            prompt: s.task_prompt.clone(),
            workspace_id: s.workspace_identity.clone(),
            connector_name: cfg.connector_name.clone(),
            connector_app_id: cfg.connector_app_id.clone(),
            require_connector: true,
            ..TurnRequest::default()
        };
        let result = att.driver.start(req).await;
        self.after_turn(&att, s.turn, result).await;
    }

    async fn run_follow_up(self: Arc<Self>, agent_id: String, attempt: i64, message: String) {
        let att = lock(&self.attempts)
            .get(&(agent_id.clone(), attempt))
            .cloned();
        let Some(att) = att else {
            // The chat is gone (for example a restart): report it so the manager starts a replacement.
            let _ = self.finish_attempt_raw(
                &agent_id,
                attempt,
                ExitInfo {
                    detail: Some("the chat of this agent is gone".to_owned()),
                    reason: Some("followup_unavailable".to_owned()),
                    ..ExitInfo::default()
                },
            );
            return;
        };
        let turn = self
            .manager
            .as_ref()
            .and_then(|m| m.owner_get(&agent_id))
            .and_then(|v| v["turn"].as_i64())
            .unwrap_or(0);
        let result = att.driver.follow_up(message).await;
        self.after_turn(&att, turn, result).await;
    }

    /// The driver finished a turn (a final answer on the page) or failed.
    async fn after_turn(
        self: &Arc<Self>,
        att: &Arc<Attempt>,
        turn: i64,
        result: Result<TurnResult, DriverError>,
    ) {
        match result {
            Ok(res) => {
                let text = redact_secrets(&res.text);
                let clipped: String = text.chars().take(VISIBLE_CHARS).collect();
                lock(&self.visible).insert(att.agent_id.clone(), (now_ms(), clipped));
                self.await_completion(att, turn).await;
            }
            Err(e) => self.driver_failed(att, e).await,
        }
    }

    /// A final answer was observed. Only an accepted `agent_complete` completes the turn: wait the grace for an
    /// in-flight or late one, then end the attempt as "no completion".
    async fn await_completion(self: &Arc<Self>, att: &Arc<Attempt>, turn: i64) {
        let Some(m) = self.manager.clone() else {
            return;
        };
        let grace = Duration::from_millis(self.config().no_completion_grace_ms);
        let deadline = Instant::now() + grace;
        let notify = m.subscribe();
        loop {
            if att.killed.load(Ordering::SeqCst) || att.exited.load(Ordering::SeqCst) {
                return;
            }
            let Some(v) = m.owner_get(&att.agent_id) else {
                return;
            };
            let state = v["state"].as_str().unwrap_or("");
            if v["attempt"].as_i64() != Some(att.attempt)
                || !matches!(state, "working" | "starting")
            {
                return;
            }
            let _ = turn;
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            tokio::select! {
                () = notify.notified() => {}
                () = tokio::time::sleep(left.min(Duration::from_millis(250))) => {}
            }
        }
        self.end_attempt(
            att,
            ExitInfo {
                detail: Some(
                    "a final answer was seen on the page but the agent never reported a completion"
                        .to_owned(),
                ),
                reason: Some("no_completion".to_owned()),
                ..ExitInfo::default()
            },
        )
        .await;
    }

    async fn driver_failed(self: &Arc<Self>, att: &Arc<Attempt>, e: DriverError) {
        if att.killed.load(Ordering::SeqCst) {
            return;
        }
        let retryable_code = matches!(
            e.code,
            DriverCode::Upstream | DriverCode::CompletionAmbiguous
        );
        // A turn that already has its accepted completion is not failed by what the page did afterwards.
        if retryable_code
            && let Some(v) = self
                .manager
                .as_ref()
                .and_then(|m| m.owner_get(&att.agent_id))
            && v["attempt"].as_i64() == Some(att.attempt)
            && matches!(v["state"].as_str(), Some("completion_pending" | "idle"))
        {
            return;
        }
        let detail: String = e.message.chars().take(200).collect();
        let info = match e.code {
            DriverCode::SubmissionAmbiguous => ExitInfo {
                retryable: false,
                ambiguous_submission: true,
                reason: Some("submission_ambiguous".to_owned()),
                detail: Some(detail),
                ..ExitInfo::default()
            },
            DriverCode::Upstream | DriverCode::CompletionAmbiguous => ExitInfo {
                retryable: true,
                reason: Some(e.code.as_str().to_owned()),
                detail: Some(detail),
                ..ExitInfo::default()
            },
            _ => ExitInfo {
                retryable: false,
                reason: Some(e.code.as_str().to_owned()),
                detail: Some(detail),
                ..ExitInfo::default()
            },
        };
        self.end_attempt(att, info).await;
    }

    /// Physically ends the attempt (stop generation, close the tab), then reports the exit. A tab that cannot be
    /// confirmed closed is not reported: the manager's cleanup deadline then makes the agent `unknown`.
    async fn end_attempt(self: &Arc<Self>, att: &Arc<Attempt>, mut info: ExitInfo) {
        att.killed.store(true, Ordering::SeqCst);
        att.driver.cancel().await;
        if let (Some(hub), Some(session)) = (self.hub(), &att.session) {
            hub.browser.close(MANAGED_OWNER, session).await;
            if hub.browser.is_alive(session) {
                return;
            }
        }
        info.killed = info.killed || info.reason.as_deref() == Some("killed");
        if let Some(effects) = self.finish_attempt(att, info) {
            self.execute(effects);
        }
    }

    fn finish_attempt(&self, att: &Attempt, info: ExitInfo) -> Option<Vec<Effect>> {
        if att.exited.swap(true, Ordering::SeqCst) {
            return None;
        }
        lock(&self.attempts).remove(&(att.agent_id.clone(), att.attempt));
        self.manager
            .as_ref()?
            .attempt_exited(&att.agent_id, att.attempt, info)
            .ok()
    }

    fn finish_attempt_raw(
        self: &Arc<Self>,
        agent_id: &str,
        attempt: i64,
        info: ExitInfo,
    ) -> Option<()> {
        lock(&self.attempts).remove(&(agent_id.to_owned(), attempt));
        let effects = self
            .manager
            .as_ref()?
            .attempt_exited(agent_id, attempt, info)
            .ok()?;
        self.execute(effects);
        Some(())
    }

    async fn kill(
        self: Arc<Self>,
        agent_id: String,
        attempt: i64,
        resource: Option<Value>,
        reason: String,
    ) {
        let att = lock(&self.attempts)
            .get(&(agent_id.clone(), attempt))
            .cloned();
        // Let the model's last message finish rendering before the tab goes, when the turn simply ended.
        if matches!(reason.as_str(), "turn_complete" | "idle_ttl")
            && !self.shutting.load(Ordering::SeqCst)
        {
            let grace = self.config().response_grace_ms;
            tokio::time::sleep(Duration::from_millis(grace)).await;
        }
        let info = ExitInfo {
            killed: true,
            detail: Some(format!("ended by the runtime: {reason}")),
            reason: Some("killed".to_owned()),
            ..ExitInfo::default()
        };
        match att {
            Some(att) => self.end_attempt(&att, info).await,
            None => {
                // No live driver here (it never started, or the gateway restarted): close a tab it may have left.
                if let (Some(hub), Some(session)) = (
                    self.hub(),
                    resource.as_ref().and_then(|r| r["session"].as_str()),
                ) {
                    hub.browser.close(MANAGED_OWNER, session).await;
                    if hub.browser.is_alive(session) {
                        return;
                    }
                }
                lock(&self.attempts).remove(&(agent_id.clone(), attempt));
                if let Some(m) = &self.manager
                    && let Ok(effects) = m.attempt_exited(&agent_id, attempt, info)
                {
                    self.execute(effects);
                }
            }
        }
    }

    // ---- acquiring a tab -----------------------------------------------------------------------------------------

    fn browser_choice(&self, hub: &Hub, cfg: &ManagedConfig) -> (AdapterId, ManagedBrowser) {
        let adapter = if cfg.adapter == "installed" {
            AdapterId::External
        } else {
            AdapterId::Integrated
        };
        (
            adapter,
            ManagedBrowser {
                exe: cfg.chrome_path.as_ref().map(PathBuf::from),
                user_data_dir: cfg.user_data_dir.as_ref().map(PathBuf::from),
                headless: hub.cfg.browser_headless && cfg.user_data_dir.is_none(),
            },
        )
    }

    fn window(hub: &Hub, given: Option<&str>) -> String {
        given
            .map(str::to_owned)
            .or_else(|| hub.lease().ok().and_then(|l| l.window_id))
            .unwrap_or_default()
    }

    async fn open_tab(
        &self,
        hub: &Arc<Hub>,
        cfg: &ManagedConfig,
        window: &str,
        workspace: &str,
        generation: Option<u64>,
        task: Option<&str>,
    ) -> Result<SessionInfo, String> {
        let (adapter, choice) = self.browser_choice(hub, cfg);
        let spec = OpenSpec {
            owner: MANAGED_OWNER,
            workspace,
            generation,
            window_id: window,
            adapter,
            provider: Some(BACKEND_ID),
            auth_profile: None,
            task_id: task,
            allowed_origins: None,
            url: None,
        };
        let r = if adapter == AdapterId::External {
            hub.browser.open_managed(spec, &choice).await
        } else {
            hub.browser.open(spec).await
        };
        r.map_err(|e| e.to_string())
    }

    fn options(&self, on_phase: PhaseFn) -> DriverOptions {
        let mut o = match (&self.seams.driver_options, &self.seams.driver_origin) {
            (Some(o), _) => o.clone(),
            (None, Some(origin)) => DriverOptions::for_test_origin(origin),
            (None, None) => DriverOptions::default(),
        };
        o.on_phase = Some(on_phase);
        o
    }

    async fn acquire(
        &self,
        s: &Spawn,
        cfg: &ManagedConfig,
        generation: Option<u64>,
    ) -> Result<(Arc<dyn AttemptDriver>, Option<String>), String> {
        let on_phase = self.phase_fn(&s.agent_id, s.attempt);
        if let Some(seam) = &self.seams.attempt {
            return Ok((seam.driver(on_phase), None));
        }
        if lock(&self.attempts).len() >= crate::managed_config::MAX_AGENTS_LIMIT * 2 {
            return Err("too many managed browser tabs are open".to_owned());
        }
        let hub = self.hub().ok_or("the gateway is shutting down")?;
        let window = Self::window(&hub, None);
        let info = self
            .open_tab(
                &hub,
                cfg,
                &window,
                &s.workspace_identity,
                generation,
                Some(&s.agent_id),
            )
            .await?;
        let tab = SessionTab::new(
            hub.browser.clone(),
            MANAGED_OWNER,
            generation,
            info.id.clone(),
        );
        match Driver::new(Arc::new(tab), self.options(on_phase)) {
            Ok(d) => Ok((Arc::new(RealDriver(Arc::new(d))), Some(info.id))),
            Err(e) => {
                hub.browser.close(MANAGED_OWNER, &info.id).await;
                Err(e.to_string())
            }
        }
    }

    // ---- readiness -----------------------------------------------------------------------------------------------

    fn item(id: &str, ok: bool, detail: impl Into<String>) -> Value {
        json!({"id": id, "ok": ok, "detail": detail.into()})
    }

    fn base_items(&self, cfg: &ManagedConfig) -> Vec<Value> {
        let storage = match &self.storage.error {
            Some(e) => Self::item("storage", false, e.clone()),
            None => Self::item(
                "storage",
                true,
                self.storage
                    .reset
                    .clone()
                    .unwrap_or_else(|| "the managed agent database is open".to_owned()),
            ),
        };
        let enabled = if cfg.enabled {
            Self::item("enabled", true, "managed ChatGPT Web agents are on")
        } else {
            Self::item(
                "enabled",
                false,
                "managed ChatGPT Web agents are off: enable them in CodeMCP Settings > Managed agents (they automate chatgpt.com, which OpenAI's terms do not permit; your decision)",
            )
        };
        vec![enabled, storage]
    }

    /// Runs (or reuses) the readiness check. `force` ignores the cache.
    pub async fn readiness(
        &self,
        force: bool,
        window: Option<&str>,
    ) -> (bool, Vec<Value>, Value, i64) {
        if !force
            && let Some(r) = &*lock(&self.ready)
            && r.at.elapsed() < if r.ok { READY_TTL } else { READY_FAIL_TTL }
        {
            return (r.ok, r.items.clone(), r.diagnostics.clone(), r.at_ms);
        }
        let cfg = self.config();
        let mut items = self.base_items(&cfg);
        let mut diagnostics = json!({});
        let mut ok = items.iter().all(|i| i["ok"] == true);
        if ok {
            let (browser, rest, diag) = self.check_browser_side(&cfg, window).await;
            items.push(browser);
            items.extend(rest);
            diagnostics = diag;
            ok = items.iter().all(|i| i["ok"] == true);
        }
        let at_ms = now_ms();
        *lock(&self.ready) = Some(Ready {
            at: Instant::now(),
            at_ms,
            ok,
            items: items.clone(),
            diagnostics: diagnostics.clone(),
        });
        (ok, items, diagnostics, at_ms)
    }

    fn invalidate(&self) {
        *lock(&self.ready) = None;
    }

    /// The transient fan-out mode of (controller, workspace), when one was set. Memory only: a restart forgets it.
    pub fn fanout_override(&self, controller: &str, workspace: &str) -> Option<FanoutMode> {
        lock(&self.fanout_overrides)
            .get(&(controller.to_owned(), workspace.to_owned()))
            .copied()
    }

    /// Sets (`Some`) or clears (`None`) the transient fan-out mode of (controller, workspace).
    pub fn set_fanout_override(&self, controller: &str, workspace: &str, mode: Option<FanoutMode>) {
        let key = (controller.to_owned(), workspace.to_owned());
        let mut map = lock(&self.fanout_overrides);
        match mode {
            Some(m) => {
                map.insert(key, m);
            }
            None => {
                map.remove(&key);
            }
        }
    }

    /// The result of the last readiness check (`ok`, when), without running one.
    pub fn cached_readiness(&self) -> Option<(bool, i64)> {
        lock(&self.ready).as_ref().map(|r| (r.ok, r.at_ms))
    }

    /// Agents running and queued right now.
    pub fn occupancy(&self) -> (u64, u64) {
        let c = self.counts();
        (
            c["running"].as_u64().unwrap_or(0),
            c["queued"].as_u64().unwrap_or(0),
        )
    }

    async fn check_browser_side(
        &self,
        cfg: &ManagedConfig,
        window: Option<&str>,
    ) -> (Value, Vec<Value>, Value) {
        let not_checked = |why: &str| {
            vec![
                Self::item("signedIn", false, format!("not checked: {why}")),
                Self::item("connector", false, format!("not checked: {why}")),
            ]
        };
        if let Some(why) = cfg.missing() {
            return (
                Self::item(
                    "browser",
                    true,
                    "not needed until a connector is configured",
                ),
                vec![
                    Self::item("signedIn", false, "not checked: no connector is configured"),
                    Self::item("connector", false, why),
                ],
                json!({}),
            );
        }
        // The test double stands for tab and driver; the real path opens a throw-away tab for the preflight.
        let report = if let Some(seam) = &self.seams.attempt {
            seam.preflight(&cfg.connector_name).await
        } else {
            let Some(hub) = self.hub() else {
                return (
                    Self::item("browser", false, "the gateway is shutting down"),
                    not_checked("browser unavailable"),
                    json!({}),
                );
            };
            if cfg.adapter == "integrated" {
                let win = Self::window(&hub, window);
                let status = hub.browser.status(Some(&win)).await;
                let usable = status
                    .iter()
                    .find(|s| s.adapter == AdapterId::Integrated)
                    .is_some_and(|s| s.state == "available");
                if !usable {
                    let why = status
                        .iter()
                        .find(|s| s.adapter == AdapterId::Integrated)
                        .and_then(|s| s.reason.clone())
                        .unwrap_or_else(|| "the Integrated Browser is not available".to_owned());
                    return (
                        Self::item("browser", false, format!("browser unavailable: {why}")),
                        not_checked("browser unavailable"),
                        json!({}),
                    );
                }
            } else if codemcp_browser::detect_executable(cfg.chrome_path.as_deref().map(Path::new))
                .is_none()
            {
                return (
                    Self::item(
                        "browser",
                        false,
                        "browser unavailable: no installed Chrome was found (set its path in Managed agents)",
                    ),
                    not_checked("browser unavailable"),
                    json!({}),
                );
            }
            let win = Self::window(&hub, window);
            let generation = None;
            let info = match self.open_tab(&hub, cfg, &win, "", generation, None).await {
                Ok(i) => i,
                Err(e) => {
                    return (
                        Self::item("browser", false, format!("browser unavailable: {e}")),
                        not_checked("browser unavailable"),
                        json!({}),
                    );
                }
            };
            let tab = SessionTab::new(
                hub.browser.clone(),
                MANAGED_OWNER,
                generation,
                info.id.clone(),
            );
            let mut opts = match &self.seams.driver_origin {
                Some(o) => PreflightOptions::for_test_origin(o),
                None => PreflightOptions::default(),
            };
            opts.connector_app_id.clone_from(&cfg.connector_app_id);
            opts.surface_timeout = Duration::from_secs(20);
            let report = preflight_with(&tab, &cfg.connector_name, &opts).await;
            hub.browser.close(MANAGED_OWNER, &info.id).await;
            report
        };
        let browser = Self::item("browser", true, "a browser tab could be opened");
        let name = &cfg.connector_name;
        let signed_in = if report.challenge {
            Self::item(
                "signedIn",
                false,
                "ChatGPT shows a human-verification challenge: complete it yourself in the browser, then check again",
            )
        } else if !report.authenticated {
            Self::item(
                "signedIn",
                false,
                format!(
                    "ChatGPT is not signed in ({}); sign in from Settings > Browser & Providers",
                    report.detail
                ),
            )
        } else {
            Self::item("signedIn", true, "ChatGPT is signed in (server-proven)")
        };
        let connector = if !report.authenticated || report.challenge {
            Self::item("connector", false, "not checked: ChatGPT is not signed in")
        } else {
            match report.connector {
                ConnectorStatus::Verified => Self::item(
                    "connector",
                    true,
                    format!(
                        "connector \"{name}\" was recognised in a Temporary Chat (nothing was sent)"
                    ),
                ),
                ConnectorStatus::NotFound => Self::item(
                    "connector",
                    false,
                    format!(
                        "connector \"{name}\" was not found in the ChatGPT composer: connect it in ChatGPT (Settings > Connectors) with exactly this name"
                    ),
                ),
                ConnectorStatus::Ambiguous => Self::item(
                    "connector",
                    false,
                    format!(
                        "more than one composer element matched connector \"{name}\"; rename the connector so the name is unique"
                    ),
                ),
                ConnectorStatus::Unknown => Self::item(
                    "connector",
                    false,
                    format!(
                        "connector \"{name}\" could not be checked: {}",
                        report.detail
                    ),
                ),
            }
        };
        let diagnostics = json!({
            "temporaryChat": report.temporary_chat_ok,
            "composer": report.composer_ok,
            "challenge": report.challenge,
            "connector": report.connector,
            "mentionAttrs": report.mention_attrs,
            "detail": report.detail,
        });
        (browser, vec![signed_in, connector], diagnostics)
    }

    // ---- views and owner IPC -------------------------------------------------------------------------------------

    fn counts(&self) -> Value {
        let list = self
            .manager
            .as_ref()
            .map(|m| m.owner_list(&ListFilter::default()))
            .unwrap_or_default();
        let state = |v: &Value| v["state"].as_str().unwrap_or("").to_owned();
        let running = list
            .iter()
            .filter(|v| {
                matches!(
                    state(v).as_str(),
                    "starting" | "working" | "completion_pending" | "fencing" | "backoff"
                )
            })
            .count();
        let queued = list.iter().filter(|v| state(v) == "queued").count();
        json!({"running": running, "queued": queued, "total": list.len()})
    }

    fn limits_json(&self) -> Value {
        let cfg = self.config();
        let (policy, limits) = match &self.manager {
            Some(m) => (m.policy().clone(), m.limits().clone()),
            None => (RecoveryPolicy::default(), Limits::default()),
        };
        json!({
            "maxAgents": cfg.max_agents,
            "maxAgentsLimit": crate::managed_config::MAX_AGENTS_LIMIT,
            "maxQueue": limits.max_queue,
            "maxChildrenPerParent": limits.max_children_per_parent,
            "claimDeadlineMs": policy.claim_deadline.as_millis(),
            "inactivityMs": policy.inactivity.as_millis(),
            "absoluteCeilingMs": policy.absolute_ceiling.as_millis(),
            "maxAttempts": policy.max_attempts,
            "idleTtlMs": policy.idle_ttl.as_millis(),
            "responseGraceMs": cfg.response_grace_ms,
            "noCompletionGraceMs": cfg.no_completion_grace_ms,
        })
    }

    /// `managed.status`: configuration, the last readiness result (never runs a browser) and the agent counts.
    pub fn status(&self) -> Value {
        let cfg = self.config();
        let mut items = self.base_items(&cfg);
        let (ready, last) = {
            let g = lock(&self.ready);
            match &*g {
                Some(r) => {
                    items.extend(
                        r.items
                            .iter()
                            .filter(|i| !matches!(i["id"].as_str(), Some("enabled" | "storage")))
                            .cloned(),
                    );
                    (r.ok && items.iter().all(|i| i["ok"] == true), Some(r.at_ms))
                }
                None => {
                    for id in ["browser", "signedIn", "connector"] {
                        items.push(Self::item(id, false, "not checked yet: use Check"));
                    }
                    (false, None)
                }
            }
        };
        let mut v = json!({
            "enabled": cfg.enabled,
            "config": cfg.to_json(),
            "ready": ready,
            "readiness": items,
            "lastCheckedMs": last,
            "agents": self.counts(),
            "limits": self.limits_json(),
        });
        if let Some(r) = &self.storage.reset {
            v["storageReset"] = json!(r);
        }
        if let Some(e) = &self.storage.error {
            v["storageError"] = json!(e);
        }
        v
    }

    /// `managed.configure`.
    pub fn configure(&self, patch: &Value) -> Result<Value, ProtocolError> {
        let next = {
            let cur = self.config();
            cur.apply(patch)
                .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.0))?
        };
        next.save(&self.dir.join("config.json")).map_err(|_| {
            ProtocolError::new(
                ErrorCode::Internal,
                "the managed agent settings could not be saved",
            )
        })?;
        *self.cfg.write().unwrap_or_else(PoisonError::into_inner) = next;
        self.invalidate();
        Ok(self.status())
    }

    /// `managed.check`: runs the readiness preflight now.
    pub async fn check(&self, window: Option<&str>) -> Value {
        let (ok, items, diagnostics, at) = self.readiness(true, window).await;
        json!({"ready": ok, "readiness": items, "diagnostics": diagnostics, "lastCheckedMs": at})
    }

    /// The owner's view of one agent: the manager's owner view plus how the child connected, the untrusted last
    /// visible reply, the journal summary and recent events. Never a secret, a hash, a prompt or a claim token.
    pub fn owner_view(&self, id: &str) -> Option<Value> {
        let m = self.manager.as_ref()?;
        let mut v = m.owner_get(id)?;
        self.decorate(m, &mut v);
        Some(v)
    }

    fn decorate(&self, m: &Manager, v: &mut Value) {
        let id = v["id"].as_str().unwrap_or_default().to_owned();
        v["agentId"] = json!(id);
        v["provider"] = json!(BACKEND_ID);
        v["managed"] = json!(true);
        v["claimedVia"] = match m.latest_event(&id, "claimed") {
            Ok(Some((at, note))) => json!({"atMs": at, "via": note}),
            _ => Value::Null,
        };
        if let Some((at, text)) = lock(&self.visible).get(&id) {
            v["lastVisibleReply"] = json!({"text": text, "atMs": at, "untrusted": true, "note": "Read from the chat page; it is not the result and completes nothing."});
        }
        let facts = m.facts(&id).unwrap_or_default();
        let recent: Vec<Value> = facts
            .iter()
            .rev()
            .take(5)
            .rev()
            .map(|f| json!({"kind": f.kind.as_str(), "text": f.text, "attempt": f.attempt, "atMs": f.at}))
            .collect();
        v["journal"] = json!({"facts": facts.len(), "recent": recent});
        let events: Vec<Value> = m
            .events(&id)
            .unwrap_or_default()
            .into_iter()
            .rev()
            .take(12)
            .rev()
            .map(|(at, note)| json!({"atMs": at, "note": note}))
            .collect();
        v["events"] = json!(events);
    }

    /// `agents.managed.list {state?, offset?, limit?}`.
    pub fn owner_list(&self, p: &Value) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let state =
            match p.get("state").and_then(Value::as_str) {
                None => None,
                Some(s) => Some(codemcp_agents::managed::AgentState::parse(s).ok_or_else(
                    || ProtocolError::new(ErrorCode::InvalidRequest, "unknown state"),
                )?),
            };
        let offset = p
            .get("offset")
            .and_then(Value::as_u64)
            .map_or(0, |n| usize::try_from(n).unwrap_or(0));
        let limit = p
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(50, |n| usize::try_from(n).unwrap_or(50))
            .clamp(1, 200);
        let mut all = m.owner_list(&ListFilter {
            state,
            ..ListFilter::default()
        });
        all.reverse();
        let total = all.len();
        let mut page: Vec<Value> = all.into_iter().skip(offset).take(limit).collect();
        for v in &mut page {
            self.decorate(m, v);
        }
        Ok(json!({"agents": page, "total": total, "offset": offset}))
    }

    /// `agents.managed.cancel`: the owner cancels, whoever controls the agent.
    pub async fn owner_cancel(self: &Arc<Self>, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let v = m.owner_get(id).ok_or_else(|| {
            ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent")
        })?;
        let controller = v["controller"].as_str().unwrap_or_default().to_owned();
        let out = m
            .cancel(&controller, id)
            .map_err(crate::managed_tools::managed_error)?;
        self.execute(out.effects);
        let state = self.settle_state(id, Duration::from_secs(5)).await;
        Ok(json!({"agentId": id, "state": state, "confirmed": state == "cancelled"}))
    }

    /// `agents.managed.delete`: the owner removes an agent that never ran. The manager refuses
    /// anything else (an agent that ran, or one that has children), so a record of work stays.
    pub fn owner_delete(&self, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let v = m.owner_get(id).ok_or_else(|| {
            ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent")
        })?;
        let controller = v["controller"].as_str().unwrap_or_default().to_owned();
        m.delete_unrun(&controller, id)
            .map_err(crate::managed_tools::managed_error)?;
        Ok(json!({"agentId": id, "deleted": true}))
    }

    /// Waits (bounded) for an agent to leave `fencing`; returns the state it is in.
    pub async fn settle_state(&self, id: &str, bound: Duration) -> String {
        let Some(m) = &self.manager else {
            return String::new();
        };
        let end = Instant::now() + bound;
        loop {
            let state = m
                .owner_get(id)
                .and_then(|v| v["state"].as_str().map(str::to_owned))
                .unwrap_or_default();
            if state != "fencing" || Instant::now() >= end {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    // ---- gateway events ------------------------------------------------------------------------------------------

    /// The active workspace generation changed or ended: every agent of another generation is interrupted.
    pub fn fence_workspace(self: &Arc<Self>, current: Option<i64>) {
        let Some(m) = &self.manager else { return };
        if let Ok(effects) = m.fence_workspace(current)
            && !effects.is_empty()
        {
            self.execute(effects);
        }
    }

    /// OAuth grants were revoked: every agent that principal controls, or whose child was connected through it, is
    /// cancelled (fenced first, then its tab closed).
    pub fn principal_revoked(self: &Arc<Self>, prefix: &str) {
        let Some(m) = &self.manager else { return };
        let bound: Vec<String> = lock(&self.principals)
            .iter()
            .filter(|(_, p)| p.starts_with(prefix))
            .map(|(a, _)| a.clone())
            .collect();
        for v in m.owner_list(&ListFilter {
            active_only: true,
            ..ListFilter::default()
        }) {
            let id = v["id"].as_str().unwrap_or_default().to_owned();
            let controller = v["controller"].as_str().unwrap_or_default().to_owned();
            if (controller.starts_with(prefix) || bound.contains(&id))
                && let Ok(out) = m.cancel(&controller, &id)
            {
                self.execute(out.effects);
            }
        }
    }

    /// Remembers which principal a child connected through (memory only; used to fence it when that grant is revoked).
    pub fn note_binding(&self, agent_id: &str, principal: &str, transport: &str, attempt: i64) {
        lock(&self.principals).insert(agent_id.to_owned(), principal.to_owned());
        if let Some(m) = &self.manager {
            let _ = m.record_note(
                agent_id,
                "claimed",
                &format!("{transport}, attempt {attempt}"),
            );
        }
    }

    /// Registers a per-agent deadline.
    pub fn set_deadline(&self, agent_id: &str, after_ms: u64) {
        let at = now_ms().saturating_add(i64::try_from(after_ms).unwrap_or(i64::MAX / 4));
        lock(&self.deadlines).insert(agent_id.to_owned(), at);
    }

    /// The backend description for a new spawn.
    pub fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo {
        BackendInfo {
            id: BACKEND_ID.to_owned(),
            kind: BackendKind::ManagedBrowser,
            can_run_unattended: true,
            supports_tool_calls: true,
            supports_followup: true,
            requires_login: true,
            capacity: u32::try_from(self.config().max_agents).unwrap_or(1),
            last_verified_ms: verified_ms,
            failure_reason: None,
        }
    }

    /// Stops everything: fences every agent, ends every attempt and closes every tab within a bound.
    pub async fn shutdown(self: &Arc<Self>) {
        self.shutting.store(true, Ordering::SeqCst);
        let Some(m) = &self.manager else { return };
        let mut handles = Vec::new();
        if let Ok(effects) = m.fence_workspace(None) {
            handles = self.execute(effects);
        }
        let live: Vec<Arc<Attempt>> = lock(&self.attempts).values().cloned().collect();
        let end = async {
            for h in handles {
                let _ = h.await;
            }
            for att in live {
                att.killed.store(true, Ordering::SeqCst);
                att.driver.cancel().await;
            }
        };
        let _ = tokio::time::timeout(SHUTDOWN_BOUND, end).await;
    }
}
/// The last visible reply of an agent's chat (untrusted), with its time.
impl ManagedRuntime {
    /// What the page showed last for this agent: a bounded diagnostic, never a result.
    pub fn visible_reply(&self, id: &str) -> Option<(i64, String)> {
        lock(&self.visible).get(id).cloned()
    }
}
