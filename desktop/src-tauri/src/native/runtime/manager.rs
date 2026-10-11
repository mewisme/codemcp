use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::AppHandle;
use tokio::{
    sync::{Mutex, RwLock},
    task::JoinHandle,
    time::{sleep, timeout, Instant},
};

use crate::native::notification::NotificationCallbacks;
use crate::native::openai::OpenaiReadModel;
use crate::native::operator::{OperatorReadModel, OPERATOR_STREAMS};
use crate::native::websurface::DesktopSurfaceHost;
use crate::protocol::{
    ConnectionObserver, ConnectionPhase, ConnectionReason, ConnectionSnapshot,
    ConnectionStateStore, DesktopProtocolClient, VERSION,
};

use super::{
    launcher::{
        CommandRuntimeLauncher, HostPlatform, RuntimeLauncher, RuntimeLifecycleAction,
        TargetBootstrapProvider,
    },
    model::{
        RuntimeDiscovery, RuntimeSwitchResult, RuntimeTarget, RuntimeTargetLocator,
        RuntimeTargetState, RuntimeTargetView, RuntimeTargetsSnapshot, SelectedRuntimeTarget,
        SetupExecutionResponse, SetupInventoryResponse, SetupVerificationResponse,
        SwitchPreparation,
    },
    persistence::{LauncherOnboardingState, LauncherPreferencesStore},
};

const START_READY_TIMEOUT: Duration = Duration::from_secs(20);
const TARGET_RETRY_INTERVAL: Duration = Duration::from_millis(250);
const STUCK_RECONNECT_ATTEMPTS: u32 = 12;
const SESSION_RECOVERY_COOLDOWN: Duration = Duration::from_secs(60);
const STUCK_CONNECTING_TIMEOUT: Duration = Duration::from_secs(120);
const FAILED_ATTACH_COOLDOWN: Duration = Duration::from_secs(15);
// Share recent inventory reads across shell initialization and tray refresh.
// The selected target is still inspected directly before every attachment.
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(15);

struct PublishableConnectionObserver {
    local: ConnectionStateStore,
    global: ConnectionStateStore,
    published: AtomicBool,
    was_connected: AtomicBool,
    phase_started: StdMutex<(ConnectionPhase, Instant)>,
    surface_host: Option<Arc<DesktopSurfaceHost>>,
    runtime_id: Option<String>,
    openai: Option<OpenaiReadModel>,
}

impl PublishableConnectionObserver {
    #[cfg(test)]
    fn new(global: ConnectionStateStore) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
            was_connected: AtomicBool::new(false),
            phase_started: StdMutex::new((ConnectionPhase::Disconnected, Instant::now())),
            surface_host: None,
            runtime_id: None,
            openai: None,
        })
    }

    fn for_runtime(
        global: ConnectionStateStore,
        surface_host: Arc<DesktopSurfaceHost>,
        runtime_id: String,
        openai: OpenaiReadModel,
    ) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
            was_connected: AtomicBool::new(false),
            phase_started: StdMutex::new((ConnectionPhase::Disconnected, Instant::now())),
            surface_host: Some(surface_host),
            runtime_id: Some(runtime_id),
            openai: Some(openai),
        })
    }

    fn snapshot(&self) -> ConnectionSnapshot {
        self.local.snapshot()
    }

    fn phase_elapsed(&self) -> Duration {
        self.phase_started
            .lock()
            .map(|phase| phase.1.elapsed())
            .unwrap_or_default()
    }

    fn activate(&self) {
        self.published.store(true, Ordering::SeqCst);
        self.global.replace(self.local.snapshot());
    }

    fn deactivate(&self) {
        self.published.store(false, Ordering::SeqCst);
    }
}

impl ConnectionObserver for PublishableConnectionObserver {
    fn update(&self, snapshot: ConnectionSnapshot) {
        if let Ok(mut phase) = self.phase_started.lock() {
            if phase.0 != snapshot.phase {
                *phase = (snapshot.phase, Instant::now());
            }
        }
        let connected = snapshot.phase == ConnectionPhase::Connected;
        let was_connected = self.was_connected.swap(connected, Ordering::SeqCst);
        if was_connected && !connected {
            if let Some(openai) = &self.openai {
                openai.reset();
            }
            if let (Some(host), Some(runtime_id)) = (&self.surface_host, &self.runtime_id) {
                host.release_runtime(runtime_id);
            }
        }
        self.local.replace(snapshot.clone());
        if self.published.load(Ordering::SeqCst) {
            self.global.replace(snapshot);
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct RuntimeAttachmentStatus {
    pub stage: &'static str,
    pub target_id: Option<String>,
    pub elapsed_ms: u64,
    pub attempt: u32,
    pub error: Option<String>,
}

struct AttachmentProgress {
    stage: &'static str,
    target_id: Option<String>,
    started: Instant,
    attempt: u32,
    error: Option<String>,
}

impl Default for AttachmentProgress {
    fn default() -> Self {
        Self {
            stage: "idle",
            target_id: None,
            started: Instant::now(),
            attempt: 0,
            error: None,
        }
    }
}

struct ActiveRuntime {
    openai: OpenaiReadModel,
    openai_task: JoinHandle<()>,
    operator: OperatorReadModel,
    operator_task: JoinHandle<()>,
    target: RuntimeTarget,
    client: Arc<DesktopProtocolClient>,
    observer: Arc<PublishableConnectionObserver>,
    task: JoinHandle<()>,
}

struct CandidateRuntime {
    openai: OpenaiReadModel,
    openai_task: JoinHandle<()>,
    operator: OperatorReadModel,
    operator_task: JoinHandle<()>,
    target: RuntimeTarget,
    client: Arc<DesktopProtocolClient>,
    observer: Arc<PublishableConnectionObserver>,
    task: JoinHandle<()>,
}

pub struct RuntimeTargetManager {
    notification_app: Option<AppHandle>,
    launcher: Arc<dyn RuntimeLauncher>,
    preferences: Arc<LauncherPreferencesStore>,
    connection_state: ConnectionStateStore,
    host_engine: String,
    surface_host: Arc<DesktopSurfaceHost>,
    catalog: RwLock<HashMap<String, (RuntimeTargetLocator, RuntimeTarget)>>,
    discovery: Mutex<Option<(Instant, Result<RuntimeDiscovery, String>)>>,
    active: Mutex<Option<ActiveRuntime>>,
    // Full candidate attachment is single-flight, but does not own the
    // cutover lock while it waits on WSL compilation, TCP or Go IPC.
    attach_lock: Mutex<()>,
    switch_lock: Mutex<()>,
    attachment: StdMutex<AttachmentProgress>,
    last_attach_failure: StdMutex<Option<Instant>>,
    last_session_recovery: Mutex<Option<Instant>>,
    workspace_selection: RwLock<Option<String>>,
    switch_generation: AtomicU64,
}

impl std::fmt::Debug for RuntimeTargetManager {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeTargetManager")
            .field("host_engine", &self.host_engine)
            .field("surface_host", &self.surface_host)
            .finish_non_exhaustive()
    }
}

impl RuntimeTargetManager {
    /// Read-only, credential-free progress for UI and diagnostics. This does
    /// not project candidate session identity before transactional cutover.
    pub fn attachment_status(&self) -> RuntimeAttachmentStatus {
        match self.attachment.lock() {
            Ok(progress) => RuntimeAttachmentStatus {
                stage: progress.stage,
                target_id: progress.target_id.clone(),
                elapsed_ms: progress
                    .started
                    .elapsed()
                    .as_millis()
                    .min(u128::from(u64::MAX)) as u64,
                attempt: progress.attempt,
                error: progress.error.clone(),
            },
            Err(_) => RuntimeAttachmentStatus {
                stage: "failed",
                target_id: None,
                elapsed_ms: 0,
                attempt: 0,
                error: Some("Desktop attachment state is unavailable".to_owned()),
            },
        }
    }

    fn set_attachment_stage(
        &self,
        stage: &'static str,
        target: Option<&str>,
        error: Option<String>,
    ) {
        if let Ok(mut progress) = self.attachment.lock() {
            if stage == "inspecting" {
                progress.attempt = progress.attempt.saturating_add(1);
            }
            progress.started = Instant::now();
            progress.stage = stage;
            progress.target_id = target.map(str::to_owned);
            progress.error = error;
            eprintln!(
                "CodeMCP Desktop attachment stage={stage} attempt={} target={}",
                progress.attempt,
                target.unwrap_or("none"),
            );
        }
    }

    fn attachment_failed(&self, target: &str, stage: &'static str, error: &str) {
        // Do not project arbitrary backend strings, paths or credentials.
        // Full internal error diagnostics are deliberately kept off the IPC.
        let message = if error.contains("timed out") || error.contains("time limit") {
            format!("Desktop runtime attachment timed out during {stage}")
        } else if error.contains("runtime command failed") {
            format!("Desktop runtime WSL command failed during {stage}")
        } else if error.contains("rejected") || error.contains("authentication") {
            "Desktop runtime rejected the session".to_owned()
        } else if error.contains("protocol") || error.contains("incompatible") {
            "Desktop runtime protocol is incompatible".to_owned()
        } else {
            format!("Desktop runtime attachment failed during {stage}")
        };
        self.set_attachment_stage("failed", Some(target), Some(message));
        if let Ok(mut last) = self.last_attach_failure.lock() {
            *last = Some(Instant::now());
        }
    }

    pub async fn lifecycle_target(
        &self,
        expected_target_id: &str,
        action: &str,
    ) -> Result<RuntimeTargetView, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        let (locator, target) = self.resolve_target(expected_target_id).await?;
        let action = match action {
            "down" => RuntimeLifecycleAction::Down,
            "restart" => RuntimeLifecycleAction::Restart,
            _ => return Err("unsupported native runtime lifecycle operation".to_owned()),
        };
        if !target.lifecycle_allowed(action.capability()) {
            return Err("runtime target does not permit the requested lifecycle".to_owned());
        }
        // Only the canonical Go hidden Desktop command performs the action.
        let result = self
            .launcher
            .lifecycle(&locator, &target, action)
            .await
            .map_err(|error| error.to_string())?;
        Ok(RuntimeTargetView::from_target(
            &result,
            self.preferences
                .selected()
                .as_ref()
                .and_then(|item| item.target_id.as_deref()),
            None,
        ))
    }
    pub async fn operation_catalog(
        &self,
        expected_target_id: &str,
        expected_generation: Option<u64>,
        expected_run_id: Option<&str>,
        offset: usize,
    ) -> Result<Value, String> {
        let _guard = self.switch_lock.lock().await;
        if offset > 1024 {
            return Err("Desktop operation catalog offset is invalid".to_owned());
        }
        let client = {
            let active = self.active.lock().await;
            let current = active
                .as_ref()
                .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
            validate_operator_binding(
                Some(expected_target_id),
                expected_generation,
                expected_run_id,
                &current.target.target_id,
                self.switch_generation.load(Ordering::SeqCst),
                current.observer.snapshot().run_id.as_deref(),
            )?;
            current.client.clone()
        };
        // The client is bound to the validated target/run. Keep neither the
        // active lock nor the switch lock across network I/O.
        drop(_guard);
        client
            .request(
                "desktop.operations",
                Some(json!({"offset": offset, "limit": 32})),
            )
            .await
            .map_err(|error| error.to_string())
            .map(|response| response.unwrap_or(Value::Null))
    }

    pub async fn operator_state(&self) -> Result<Value, String> {
        let _guard = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let generation = self.switch_generation.load(Ordering::SeqCst);
        let Some(active) = active.as_ref() else {
            return Ok(json!({
                "target_id": "",
                "run_id": null,
                "connection_generation": generation,
                "connected": false,
                "streams": {},
            }));
        };
        let connection = active.observer.snapshot();
        let connected = connection.phase == ConnectionPhase::Connected;
        Ok(json!({
            "target_id": active.target.target_id,
            "run_id": connection.run_id,
            "connection_generation": generation,
            "connected": connected,
            "streams": if connected {
                serde_json::to_value(active.operator.snapshot().streams).unwrap_or_else(|_| json!({}))
            } else {
                json!({})
            },
        }))
    }

    pub async fn openai_state(&self) -> Result<Value, String> {
        let _guard = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let Some(active) = active.as_ref() else {
            return Ok(json!({
                "target_id": "",
                "run_id": null,
                "connection_generation": self.switch_generation.load(Ordering::SeqCst),
                "agents": [],
                "surfaces": [],
                "synchronized": false,
            }));
        };
        let connection = active.observer.snapshot();
        let snapshot = active.openai.snapshot();
        let connected = connection.phase == ConnectionPhase::Connected;
        let surfaces = self
            .surface_host
            .owned_surface_ids(&active.target.runtime_id);
        let agents = self.surface_host.known_agent_ids(&active.target.runtime_id);
        let visible_agents = snapshot
            .agents
            .into_iter()
            .filter(|agent| {
                connected
                    && agent
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| agents.contains(id))
            })
            .collect::<Vec<_>>();
        let visible_surfaces = snapshot
            .surfaces
            .into_iter()
            .filter(|surface| {
                connected
                    && (surface
                        .get("surface_id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| surfaces.contains(id))
                        || surface
                            .get("agent_id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| agents.contains(id)))
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "target_id": active.target.target_id,
            "run_id": connection.run_id,
            "connection_generation": self.switch_generation.load(Ordering::SeqCst),
            "agents": visible_agents,
            "surfaces": visible_surfaces,
            "synchronized": connected && snapshot.synchronized,
        }))
    }
    pub fn production(
        notification_app: AppHandle,
        preferences: Arc<LauncherPreferencesStore>,
        connection_state: ConnectionStateStore,
        surface_host: Arc<DesktopSurfaceHost>,
    ) -> Arc<Self> {
        let platform = HostPlatform::current();
        Arc::new(Self {
            notification_app: Some(notification_app),
            launcher: Arc::new(CommandRuntimeLauncher::production()),
            preferences,
            connection_state,
            host_engine: platform.host_engine().to_owned(),
            surface_host,
            catalog: RwLock::new(HashMap::new()),
            discovery: Mutex::new(None),
            active: Mutex::new(None),
            attach_lock: Mutex::new(()),
            switch_lock: Mutex::new(()),
            attachment: StdMutex::new(AttachmentProgress::default()),
            last_attach_failure: StdMutex::new(None),
            last_session_recovery: Mutex::new(None),
            workspace_selection: RwLock::new(None),
            switch_generation: AtomicU64::new(0),
        })
    }

    pub async fn discover_targets(&self) -> Result<RuntimeTargetsSnapshot, String> {
        // Keep the lock across inspection to coalesce concurrent WSL `go run`
        // callers. Cache errors briefly too, rather than immediately starting
        // the same expensive failed command for every waiting consumer.
        let discovery = {
            let mut cached = self.discovery.lock().await;
            if let Some(result) = cached
                .as_ref()
                .filter(|(at, _)| at.elapsed() < DISCOVERY_CACHE_TTL)
                .map(|(_, result)| result.clone())
            {
                result
            } else {
                let result = self.launcher.discover().await.map_err(|e| e.to_string());
                if let Ok(value) = &result {
                    self.update_catalog(value).await;
                }
                *cached = Some((Instant::now(), result.clone()));
                result
            }
        }?;

        let selected = self.preferences.selected();
        let selected_target_id = selected
            .as_ref()
            .and_then(|value| value.target_id.as_deref());
        let active_target_id = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.target.target_id.clone());
        let mut targets = discovery
            .targets
            .iter()
            .map(|target| {
                RuntimeTargetView::from_target(
                    target,
                    selected_target_id,
                    active_target_id.as_deref(),
                )
            })
            .collect::<Vec<_>>();
        targets.sort_by(|left, right| {
            left.kind
                .cmp(&right.kind)
                .then_with(|| left.distribution.cmp(&right.distribution))
                .then_with(|| left.target_id.cmp(&right.target_id))
        });

        Ok(RuntimeTargetsSnapshot {
            targets,
            issues: discovery.issues,
            selected,
            active_target_id,
            connection: self.connection_state.snapshot(),
            switch_generation: self.switch_generation.load(Ordering::SeqCst),
        })
    }

    pub async fn attach_selected(&self) {
        // Never queue another expensive WSL attach behind the UI's active
        // switch. The next scheduled tick will retry without accumulating work.
        let Ok(_guard) = self.attach_lock.try_lock() else {
            return;
        };
        let Some(selected) = self.preferences.selected() else {
            return;
        };
        let Some(target_id) = selected.target_id.clone() else {
            return;
        };
        // Periodic recovery must be cheap for a healthy Desktop connection.
        // In WSL development, target inspection can invoke the Go toolchain.
        {
            let active = self.active.lock().await;
            if active.as_ref().is_some_and(|active| {
                !active.task.is_finished()
                    && active.target.target_id == target_id
                    && active.observer.snapshot().phase == ConnectionPhase::Connected
            }) {
                return;
            }
        }
        if self
            .last_attach_failure
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|at| at.elapsed() < FAILED_ATTACH_COOLDOWN)
        {
            return;
        }
        self.set_attachment_stage("inspecting", Some(&target_id), None);
        let target = match self.launcher.inspect(&selected.locator()).await {
            Ok(target) => target,
            Err(error) => {
                self.attachment_failed(&target_id, "inspecting", &error.to_string());
                return;
            }
        };
        if target.target_id != target_id || target.state != RuntimeTargetState::Ready {
            self.attachment_failed(&target_id, "inspecting", "runtime target is not ready");
            return;
        }
        // The protocol client handles transient reconnects. After sustained
        // failures, replace its session transactionally without discarding
        // the existing client until a candidate successfully attaches.
        let recycle_stuck_session = {
            let active = self.active.lock().await;
            active.as_ref().and_then(|active| {
                (!active.task.is_finished() && same_runtime_incarnation(&active.target, &target))
                    .then(|| {
                        needs_session_recovery(
                            &active.observer.snapshot(),
                            active.observer.phase_elapsed(),
                        )
                    })
            })
        };
        match recycle_stuck_session {
            Some(false) => return,
            Some(true) => {
                let mut last_attempt = self.last_session_recovery.lock().await;
                if last_attempt.is_some_and(|last| last.elapsed() < SESSION_RECOVERY_COOLDOWN) {
                    return;
                }
                *last_attempt = Some(Instant::now());
            }
            None => {}
        }
        if self.connected_target_result(&target).await.is_some() {
            self.set_attachment_stage("connected", Some(&target_id), None);
            return;
        }
        if let Err(error) = self.switch_to_target(selected.locator(), target).await {
            self.attachment_failed(&target_id, "connecting", &error);
        }
    }

    pub async fn switch(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        // UI requests must fail promptly instead of sitting behind a cold
        // bootstrap for minutes. The in-flight attach has a single owner.
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state != RuntimeTargetState::Ready {
            return Err(format!(
                "runtime target is not ready; canonical state is {:?}",
                target.state
            ));
        }
        if let Some(result) = self.connected_target_result(&target).await {
            self.set_attachment_stage("connected", Some(target_id), None);
            return Ok(result);
        }
        let result = self.switch_to_target(locator, target).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    async fn connected_target_result(&self, target: &RuntimeTarget) -> Option<RuntimeSwitchResult> {
        let active = self.active.lock().await;
        let active = active.as_ref()?;
        let connection = active.observer.snapshot();
        if !matches_active_target(&active.target, &connection, target) {
            return None;
        }
        Some(RuntimeSwitchResult {
            target: RuntimeTargetView::from_target(
                target,
                Some(&target.target_id),
                Some(&target.target_id),
            ),
            connection,
            workspace_selection_cleared: false,
            surface_rebind_required: false,
            switch_generation: self.switch_generation.load(Ordering::SeqCst),
        })
    }

    pub async fn retry(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        let target = match target.state {
            RuntimeTargetState::Ready => target,
            RuntimeTargetState::Starting | RuntimeTargetState::Upgrading => {
                self.wait_until_ready(&locator, target).await?
            }
            RuntimeTargetState::Unavailable
                if target.diagnostics.iter().any(|issue| issue.retryable) =>
            {
                self.wait_until_ready(&locator, target).await?
            }
            _ => {
                return Err(
                    "runtime target is not retryable; use canonical setup or update".to_owned(),
                )
            }
        };
        let result = self.switch_to_target(locator, target).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    pub async fn start(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state == RuntimeTargetState::Ready {
            let result = self.switch_to_target(locator, target).await;
            if let Err(error) = &result {
                self.attachment_failed(target_id, "connecting", error);
            }
            return result;
        }
        if !target.lifecycle_allowed(RuntimeLifecycleAction::Up.capability()) {
            return Err(
                "runtime target cannot be started through its canonical lifecycle".to_owned(),
            );
        }
        let started = self
            .launcher
            .lifecycle(&locator, &target, RuntimeLifecycleAction::Up)
            .await
            .map_err(|error| error.to_string())?;
        let ready = self.wait_until_ready(&locator, started).await?;
        let result = self.switch_to_target(locator, ready).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    pub async fn invoke_operation(
        &self,
        operation: &str,
        input: Option<Value>,
        confirmed: bool,
        expected_target_id: Option<&str>,
        expected_generation: Option<u64>,
        expected_run_id: Option<&str>,
    ) -> Result<Value, String> {
        validate_operation_name(operation)?;
        let _guard = self.switch_lock.lock().await;
        let client = {
            let active = self.active.lock().await;
            let active = active
                .as_ref()
                .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
            if active.observer.snapshot().phase != ConnectionPhase::Connected {
                return Err("Desktop runtime is not connected".to_owned());
            }
            validate_operator_binding(
                expected_target_id,
                expected_generation,
                expected_run_id,
                &active.target.target_id,
                self.switch_generation.load(Ordering::SeqCst),
                active.observer.snapshot().run_id.as_deref(),
            )?;
            active.client.clone()
        };
        // A request on the old client cannot silently jump to a new
        // target. Do not block target recovery while waiting for runtime I/O.
        drop(_guard);

        // logs.query is a first-class read request, not an application
        // operation. Its protocol payload is the query itself, whereas
        // canonical application dispatch receives {input, confirmed}.
        let payload = if operation == "logs.query" {
            input.unwrap_or_else(|| json!({}))
        } else {
            let mut fields = Map::new();
            if let Some(input) = input {
                fields.insert("input".to_owned(), input);
            }
            if confirmed {
                fields.insert("confirmed".to_owned(), Value::Bool(true));
            }
            Value::Object(fields)
        };
        // Login creates a primary native child WebView and waits for human
        // interaction. Release the target switch lock so the frontend can
        // read native surfaces and position/focus the login WebView.
        if operation == "integration.chatgpt-web.login" {
            return client
                .request_with_timeout(operation, Some(payload), Duration::from_secs(11 * 60))
                .await
                .map_err(|error| error.to_string())
                .map(|value| value.unwrap_or(Value::Null));
        }
        // Reviewer decisions may wait on the control plane. They already have
        // a validated target/run binding and a captured client; do not hold
        // the switch lock while awaiting the response, or request.list/status
        // cannot observe the resolution (or expiry) until IPC returns.
        if matches!(operation, "request.approve" | "request.deny") {
            return client
                .request(operation, Some(payload))
                .await
                .map_err(|error| error.to_string())
                .map(|value| value.unwrap_or(Value::Null));
        }
        client
            .request(operation, Some(payload))
            .await
            .map_err(|error| error.to_string())
            .map(|value| value.unwrap_or(Value::Null))
    }

    pub async fn active_runtime_id(&self) -> Result<String, String> {
        let _guard = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let active = active
            .as_ref()
            .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
        if active.observer.snapshot().phase != ConnectionPhase::Connected {
            return Err("Desktop runtime is not connected".to_owned());
        }
        Ok(active.target.runtime_id.clone())
    }

    pub async fn inspect_setup(&self, target_id: &str) -> Result<SetupInventoryResponse, String> {
        let _guard = self.switch_lock.lock().await;
        let (locator, target) = self.resolve_target(target_id).await?;
        self.launcher
            .setup_inspect(&locator, &target)
            .await
            .map_err(|error| error.to_string())
    }

    pub async fn execute_setup(
        &self,
        target_id: &str,
        step_id: &str,
    ) -> Result<SetupExecutionResponse, String> {
        let _guard = self.switch_lock.lock().await;
        let (locator, target) = self.resolve_target(target_id).await?;
        let response = self
            .launcher
            .setup_execute(&locator, &target, step_id)
            .await
            .map_err(|error| error.to_string())?;
        self.refresh_catalog_target(&locator, target_id).await;
        Ok(response)
    }

    pub async fn verify_setup(
        &self,
        target_id: &str,
        step_id: &str,
    ) -> Result<SetupVerificationResponse, String> {
        let _guard = self.switch_lock.lock().await;
        let (locator, target) = self.resolve_target(target_id).await?;
        self.launcher
            .setup_verify(&locator, &target, step_id)
            .await
            .map_err(|error| error.to_string())
    }

    pub fn onboarding_state(&self) -> LauncherOnboardingState {
        self.preferences.onboarding()
    }

    pub fn save_onboarding_state(
        &self,
        state: LauncherOnboardingState,
    ) -> Result<LauncherOnboardingState, String> {
        self.preferences.save_onboarding(state)
    }

    async fn update_catalog(&self, discovery: &RuntimeDiscovery) {
        let mut catalog = self.catalog.write().await;
        catalog.clear();
        for target in &discovery.targets {
            catalog.insert(target.target_id.clone(), (target.locator(), target.clone()));
        }
    }

    async fn refresh_catalog_target(
        &self,
        locator: &RuntimeTargetLocator,
        expected_target_id: &str,
    ) {
        let Ok(target) = self.launcher.inspect(locator).await else {
            return;
        };
        if target.target_id != expected_target_id {
            return;
        }
        self.catalog
            .write()
            .await
            .insert(target.target_id.clone(), (locator.clone(), target));
    }

    async fn resolve_target(
        &self,
        target_id: &str,
    ) -> Result<(RuntimeTargetLocator, RuntimeTarget), String> {
        let target_id = target_id.trim();
        if target_id.is_empty() {
            return Err("runtime target identity is required".to_owned());
        }
        if let Some((locator, _)) = self.catalog.read().await.get(target_id).cloned() {
            let target = self
                .launcher
                .inspect(&locator)
                .await
                .map_err(|error| error.to_string())?;
            if target.target_id != target_id {
                return Err("runtime target identity changed during inspection".to_owned());
            }
            return Ok((locator, target));
        }

        let discovery = self
            .launcher
            .discover()
            .await
            .map_err(|error| error.to_string())?;
        self.update_catalog(&discovery).await;
        discovery
            .targets
            .into_iter()
            .find(|target| target.target_id == target_id)
            .map(|target| (target.locator(), target))
            .ok_or_else(|| "runtime target is no longer discoverable".to_owned())
    }

    async fn wait_until_ready(
        &self,
        locator: &RuntimeTargetLocator,
        mut target: RuntimeTarget,
    ) -> Result<RuntimeTarget, String> {
        timeout(START_READY_TIMEOUT, async {
            loop {
                match target.state {
                    RuntimeTargetState::Ready => return Ok(target),
                    RuntimeTargetState::Incompatible => {
                        return Err(
                            "runtime target is incompatible with this Desktop protocol".to_owned()
                        )
                    }
                    RuntimeTargetState::Missing => {
                        return Err("runtime target requires setup before it can start".to_owned())
                    }
                    RuntimeTargetState::Unavailable
                        if target.diagnostics.iter().all(|item| !item.retryable) =>
                    {
                        return Err("runtime target is unavailable".to_owned())
                    }
                    _ => {}
                }
                sleep(TARGET_RETRY_INTERVAL).await;
                target = self
                    .launcher
                    .inspect(locator)
                    .await
                    .map_err(|error| error.to_string())?;
            }
        })
        .await
        .map_err(|_| "runtime target did not become ready in time".to_owned())?
    }

    async fn switch_to_target(
        &self,
        locator: RuntimeTargetLocator,
        inspected: RuntimeTarget,
    ) -> Result<RuntimeSwitchResult, String> {
        self.set_attachment_stage("bootstrapping", Some(&inspected.target_id), None);
        let old_client = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.client.clone());

        let openai = OpenaiReadModel::default();
        let operator = OperatorReadModel::default();
        let candidate_observer = PublishableConnectionObserver::for_runtime(
            self.connection_state.clone(),
            self.surface_host.clone(),
            inspected.runtime_id.clone(),
            openai.clone(),
        );
        let surface_host = self.surface_host.clone();
        let host_engine = self.host_engine.clone();
        let host = Arc::new(move || surface_host.host_capabilities(&host_engine));
        let provider = Arc::new(TargetBootstrapProvider::new(
            self.launcher.clone(),
            locator.clone(),
            inspected.target_id.clone(),
            host,
        ));
        let callbacks = self
            .surface_host
            .callback_handler(inspected.runtime_id.clone())?;
        let callbacks: Arc<dyn crate::protocol::CallbackHandler> =
            if let Some(app) = &self.notification_app {
                Arc::new(NotificationCallbacks::new(
                    app.clone(),
                    callbacks,
                    inspected.target_id.clone(),
                    inspected.runtime_id.clone(),
                    inspected.run_id.clone(),
                ))
            } else {
                callbacks
            };
        let candidate_client =
            DesktopProtocolClient::new(provider, callbacks, candidate_observer.clone());
        for name in ["runtime.managed_agents", "runtime.agent_surfaces"] {
            candidate_client
                .subscribe(
                    name,
                    crate::protocol::SubscribePayload {
                        cursor: 0,
                        snapshot_limit: 256,
                        workspace_id: String::new(),
                    },
                )
                .await
                .map_err(|error| error.to_string())?;
        }
        for name in OPERATOR_STREAMS {
            candidate_client
                .subscribe(
                    *name,
                    crate::protocol::SubscribePayload {
                        cursor: 0,
                        snapshot_limit: 160,
                        workspace_id: String::new(),
                    },
                )
                .await
                .map_err(|error| error.to_string())?;
        }
        // Target cutover resets workspace selection and runtime cursors.
        // All safe Desktop streams were installed above with cursor zero;
        // copying old desired subscriptions would duplicate every stream
        // on each switch and eventually exhaust the Go subscription limit.
        let _ = old_client;
        let openai_task = openai.follow(candidate_client.clone());
        let operator_task = operator.follow(candidate_client.clone());
        let task = tokio::spawn(candidate_client.clone().run());

        let candidate_result = timeout(self.launcher.attachment_timeout(&locator), async {
            let connection = wait_for_candidate(
                &candidate_observer,
                &inspected,
                self.launcher.attachment_timeout(&locator),
            )
            .await?;
            self.set_attachment_stage("preparing", Some(&inspected.target_id), None);
            let response = candidate_client
                .request(
                    "desktop.target.prepare",
                    Some(json!({
                        "target_id": inspected.target_id,
                        "run_id": connection.run_id,
                    })),
                )
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| "runtime returned no target switch preparation".to_owned())?;
            let preparation: SwitchPreparation = serde_json::from_value(response)
                .map_err(|_| "runtime returned invalid target switch preparation".to_owned())?;
            preparation.validate_policy()?;
            if preparation.destination.target_id != inspected.target_id
                || preparation.destination.runtime_id
                    != connection.runtime_id.clone().unwrap_or_default()
                || preparation.destination.run_id != connection.run_id.clone().unwrap_or_default()
                || preparation.destination.state != RuntimeTargetState::Ready
                || preparation.destination.protocol_version != VERSION
            {
                return Err("runtime target changed before Desktop cutover".to_owned());
            }
            Ok::<_, String>((connection, preparation.destination))
        })
        .await
        .map_err(|_| "Desktop target attachment timed out".to_owned())
        .and_then(|result| result);

        let (connection, destination) = match candidate_result {
            Ok(value) => value,
            Err(error) => {
                openai_task.abort();
                operator_task.abort();
                candidate_client.close().await;
                task.abort();
                return Err(error);
            }
        };

        // The switch lock is held only for the atomic target cutover, never
        // during candidate bootstrap, protocol handshakes or prepare IPC.
        let _cutover_guard = self.switch_lock.lock().await;
        let selected = SelectedRuntimeTarget::from_target(&destination);
        if let Err(error) = self.preferences.save_selected(selected) {
            openai_task.abort();
            operator_task.abort();
            candidate_client.close().await;
            task.abort();
            return Err(error);
        }

        let candidate = CandidateRuntime {
            openai,
            openai_task,
            operator,
            operator_task,
            target: destination.clone(),
            client: candidate_client,
            observer: candidate_observer,
            task,
        };

        let old = {
            let mut active = self.active.lock().await;
            let old = active.take();
            if let Some(old) = &old {
                old.observer.deactivate();
            }
            candidate.observer.activate();
            *active = Some(ActiveRuntime {
                openai: candidate.openai.clone(),
                openai_task: candidate.openai_task,
                operator: candidate.operator.clone(),
                operator_task: candidate.operator_task,
                target: candidate.target.clone(),
                client: candidate.client.clone(),
                observer: candidate.observer.clone(),
                task: candidate.task,
            });
            old
        };
        *self.workspace_selection.write().await = None;
        let generation = self.switch_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let surface_rebind_required = old.is_some();
        drop(_cutover_guard);
        if let Some(old) = old {
            self.surface_host.release_runtime(&old.target.runtime_id);
            old.openai_task.abort();
            old.operator_task.abort();
            old.client.close().await;
            old.task.abort();
        }
        *self.last_session_recovery.lock().await = None;
        if let Ok(mut last) = self.last_attach_failure.lock() {
            *last = None;
        }
        self.set_attachment_stage("connected", Some(&destination.target_id), None);

        let target = RuntimeTargetView::from_target(
            &destination,
            Some(destination.target_id.as_str()),
            Some(destination.target_id.as_str()),
        );
        Ok(RuntimeSwitchResult {
            target,
            connection,
            workspace_selection_cleared: true,
            surface_rebind_required,
            switch_generation: generation,
        })
    }
}

fn same_runtime_incarnation(current: &RuntimeTarget, inspected: &RuntimeTarget) -> bool {
    current.target_id == inspected.target_id
        && current.runtime_id == inspected.runtime_id
        && current.run_id == inspected.run_id
}

fn needs_session_recovery(connection: &ConnectionSnapshot, elapsed: Duration) -> bool {
    match connection.phase {
        ConnectionPhase::Disconnected | ConnectionPhase::Closed => true,
        ConnectionPhase::Reconnecting | ConnectionPhase::Degraded => {
            connection.reconnect_attempt >= STUCK_RECONNECT_ATTEMPTS
        }
        ConnectionPhase::Connecting => elapsed >= STUCK_CONNECTING_TIMEOUT,
        ConnectionPhase::Connected => false,
    }
}

fn matches_active_target(
    current: &RuntimeTarget,
    connection: &ConnectionSnapshot,
    inspected: &RuntimeTarget,
) -> bool {
    connection.phase == ConnectionPhase::Connected
        && same_runtime_incarnation(current, inspected)
        && connection.target_id.as_deref() == Some(inspected.target_id.as_str())
        && connection.runtime_id.as_deref() == Some(inspected.runtime_id.as_str())
        && connection.run_id.as_deref() == Some(inspected.run_id.as_str())
}

// Fences a UI action to the target that rendered it. Without this check, an
// action queued just before switching targets could mutate the new runtime.
fn validate_expected_target_id(
    expected_target_id: Option<&str>,
    active_target_id: &str,
) -> Result<(), String> {
    if expected_target_id.is_some_and(|expected| expected != active_target_id) {
        return Err("Desktop runtime target changed; refresh the view".to_owned());
    }
    Ok(())
}

fn validate_operator_binding(
    expected_target_id: Option<&str>,
    expected_generation: Option<u64>,
    expected_run_id: Option<&str>,
    active_target_id: &str,
    active_generation: u64,
    active_run_id: Option<&str>,
) -> Result<(), String> {
    // Operator reads/mutations must be anchored to the view that initiated
    // them. Optional wire fields remain for older callers, but omitting them
    // must not turn a stale UI action into an unscoped operation.
    if expected_target_id.is_none_or(str::is_empty)
        || expected_generation.is_none()
        || expected_run_id.is_none_or(str::is_empty)
        || active_run_id.is_none_or(str::is_empty)
    {
        return Err("Desktop runtime session binding is required; refresh the view".to_owned());
    }
    validate_expected_target_id(expected_target_id, active_target_id)?;
    if expected_generation.is_some_and(|generation| generation != active_generation)
        || expected_run_id.is_some_and(|run| Some(run) != active_run_id)
    {
        return Err("Desktop runtime session changed; refresh the view".to_owned());
    }
    Ok(())
}

fn validate_operation_name(operation: &str) -> Result<(), String> {
    if operation != operation.trim()
        || operation.is_empty()
        || operation.len() > 128
        || operation.starts_with("desktop.")
        || !operation.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
    {
        return Err("canonical runtime operation is invalid".to_owned());
    }
    Ok(())
}

async fn wait_for_candidate(
    observer: &PublishableConnectionObserver,
    inspected: &RuntimeTarget,
    attach_timeout: Duration,
) -> Result<ConnectionSnapshot, String> {
    timeout(attach_timeout, async {
        loop {
            let snapshot = observer.snapshot();
            if snapshot.phase == ConnectionPhase::Connected {
                if snapshot.target_id.as_deref() != Some(inspected.target_id.as_str())
                    || snapshot.runtime_id.as_deref() != Some(inspected.runtime_id.as_str())
                    || snapshot.run_id.as_deref() != Some(inspected.run_id.as_str())
                {
                    return Err(
                        "Desktop session binding does not match inspected target".to_owned()
                    );
                }
                return Ok(snapshot);
            }
            if matches!(
                snapshot.reason,
                Some(ConnectionReason::IncompatibleProtocol)
                    | Some(ConnectionReason::AuthenticationRejected)
            ) {
                return Err("Desktop target attachment was rejected".to_owned());
            }
            if snapshot.phase == ConnectionPhase::Closed {
                return Err("Desktop target attachment closed unexpectedly".to_owned());
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| "Desktop target attachment timed out".to_owned())?
}

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, sync::Mutex as StdMutex};

    use tauri::Url;

    use crate::protocol::ClientError;

    use super::*;
    use crate::native::runtime::model::{
        RuntimeEndpoint, RuntimeEndpointKind, RuntimeReadiness, RuntimeTargetDiagnostic,
        RuntimeTargetKind, RuntimeTargetService,
    };
    use crate::native::websurface::{
        DesktopSurfaceHost, NativeWebSurfaceAdapter, SurfaceBounds, SurfaceResult,
    };

    #[derive(Default)]
    struct CleanupAdapter {
        labels: StdMutex<HashSet<String>>,
    }

    impl NativeWebSurfaceAdapter for CleanupAdapter {
        fn supported(&self) -> bool {
            true
        }

        fn create(&self, label: &str, _primary: bool) -> SurfaceResult<()> {
            self.labels.lock().unwrap().insert(label.to_owned());
            Ok(())
        }

        fn close(&self, label: &str) -> SurfaceResult<()> {
            self.labels.lock().unwrap().remove(label);
            Ok(())
        }

        fn clear_all_browsing_data(&self, _label: &str) -> SurfaceResult<()> {
            Ok(())
        }

        fn set_bounds(&self, _label: &str, _bounds: SurfaceBounds) -> SurfaceResult<()> {
            Ok(())
        }

        fn set_visible(&self, _label: &str, _visible: bool) -> SurfaceResult<()> {
            Ok(())
        }

        fn focus(&self, _label: &str) -> SurfaceResult<()> {
            Ok(())
        }

        fn navigate(&self, _label: &str, _url: Url) -> SurfaceResult<()> {
            Ok(())
        }

        fn evaluate(&self, _label: &str, _script: &str) -> SurfaceResult<String> {
            Ok("null".to_owned())
        }

        fn set_preferred_color_scheme(&self, _label: &str, _theme: &str) -> SurfaceResult<()> {
            Ok(())
        }

        fn set_canvas_transparent(
            &self,
            _label: &str,
            _enabled: bool,
            _theme: &str,
        ) -> SurfaceResult<()> {
            Ok(())
        }
    }

    fn target() -> RuntimeTarget {
        RuntimeTarget {
            target_id: "target_0123456789abcdef".to_owned(),
            kind: RuntimeTargetKind::Wsl,
            name: "WSL Ubuntu".to_owned(),
            distribution: "Ubuntu".to_owned(),
            platform: "linux".to_owned(),
            arch: "amd64".to_owned(),
            runtime_version: "0.3.3".to_owned(),
            protocol_version: VERSION,
            config_root: "/home/test/.cm".to_owned(),
            config_root_id: "target_0123456789abcdef".to_owned(),
            binary_installed: true,
            configured: true,
            running: true,
            managed: true,
            ownership_conflict: false,
            state: RuntimeTargetState::Ready,
            runtime_id: "inst_0123456789abcdef0123456789abcdef".to_owned(),
            run_id: "run_0123456789abcdef".to_owned(),
            endpoints: vec![RuntimeEndpoint {
                kind: RuntimeEndpointKind::WslTcp,
                address: "127.0.0.1:45678".to_owned(),
                ready: true,
                channels: vec!["control".to_owned(), "stream".to_owned()],
            }],
            services: vec![RuntimeTargetService {
                scope: "user".to_owned(),
                supported: true,
                id: "cm-user-test".to_owned(),
                backend: "systemd --user".to_owned(),
                installed: true,
                running: true,
            }],
            lifecycle_operations: vec![
                "runtime.up".to_owned(),
                "runtime.down".to_owned(),
                "runtime.restart".to_owned(),
            ],
            readiness: vec![RuntimeReadiness {
                id: "desktop".to_owned(),
                label: "Desktop".to_owned(),
                configured: true,
                ready: true,
            }],
            diagnostics: Vec::<RuntimeTargetDiagnostic>::new(),
        }
    }

    #[test]
    fn current_session_is_reused_only_for_same_connected_runtime() {
        let current = target();
        let connection = ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some(current.target_id.clone()),
            runtime_id: Some(current.runtime_id.clone()),
            run_id: Some(current.run_id.clone()),
            ..ConnectionSnapshot::default()
        };
        assert!(matches_active_target(&current, &connection, &current));
        assert!(same_runtime_incarnation(&current, &current));
        let mut replaced = current.clone();
        replaced.run_id = "run_fedcba9876543210".to_owned();
        assert!(!same_runtime_incarnation(&current, &replaced));
        assert!(!matches_active_target(&current, &connection, &replaced));
        let mut disconnected = connection.clone();
        disconnected.phase = ConnectionPhase::Disconnected;
        assert!(same_runtime_incarnation(&current, &current));
        assert!(!matches_active_target(&current, &disconnected, &current));
    }

    #[test]
    fn stalled_reconnects_are_recycled_only_after_a_bounded_retry_window() {
        let mut connection = ConnectionSnapshot::default();
        connection.phase = ConnectionPhase::Reconnecting;
        connection.reconnect_attempt = STUCK_RECONNECT_ATTEMPTS - 1;
        assert!(!needs_session_recovery(&connection, Duration::ZERO));
        connection.reconnect_attempt = STUCK_RECONNECT_ATTEMPTS;
        assert!(needs_session_recovery(&connection, Duration::ZERO));
        connection.phase = ConnectionPhase::Connected;
        assert!(!needs_session_recovery(&connection, Duration::ZERO));
        connection.phase = ConnectionPhase::Disconnected;
        assert!(needs_session_recovery(&connection, Duration::ZERO));
        connection.phase = ConnectionPhase::Connecting;
        assert!(!needs_session_recovery(
            &connection,
            STUCK_CONNECTING_TIMEOUT - Duration::from_secs(1)
        ));
        assert!(needs_session_recovery(
            &connection,
            STUCK_CONNECTING_TIMEOUT
        ));
    }

    #[test]
    fn safe_target_projection_omits_endpoint_and_runtime_binding_material() {
        let target = target();
        let view = RuntimeTargetView::from_target(
            &target,
            Some(target.target_id.as_str()),
            Some(target.target_id.as_str()),
        );
        let value = serde_json::to_value(&view).unwrap();
        for forbidden in ["config_root", "runtime_id", "run_id", "endpoints"] {
            assert!(
                value.get(forbidden).is_none(),
                "{forbidden} leaked to target view"
            );
        }
        let encoded = value.to_string();
        for forbidden in [
            "127.0.0.1",
            "/home/test",
            "ticket",
            "credential",
            "session_id",
        ] {
            assert!(
                !encoded.contains(forbidden),
                "{forbidden} leaked to target view"
            );
        }
        assert!(encoded.contains("config_root_id"));
    }

    #[test]
    fn candidate_connection_is_not_projected_before_atomic_cutover() {
        let connection = ConnectionStateStore::default();
        connection.replace(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_fedcba9876543210".to_owned()),
            runtime_id: Some("inst_fedcba9876543210fedcba9876543210".to_owned()),
            run_id: Some("run_fedcba9876543210".to_owned()),
            session_id: Some("dsk_fedcba9876543210".to_owned()),
            control_connected: true,
            stream_connected: true,
            ..ConnectionSnapshot::default()
        });
        let candidate = PublishableConnectionObserver::new(connection.clone());
        candidate.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_0123456789abcdef".to_owned()),
            runtime_id: Some("inst_0123456789abcdef0123456789abcdef".to_owned()),
            run_id: Some("run_0123456789abcdef".to_owned()),
            session_id: Some("dsk_0123456789abcdef".to_owned()),
            control_connected: true,
            stream_connected: true,
            ..ConnectionSnapshot::default()
        });
        assert_eq!(
            connection.snapshot().target_id.as_deref(),
            Some("target_fedcba9876543210")
        );
        candidate.activate();
        assert_eq!(
            connection.snapshot().target_id.as_deref(),
            Some("target_0123456789abcdef")
        );
    }

    #[tokio::test]
    async fn runtime_session_loss_releases_runtime_scoped_surfaces() {
        let runtime_id = "inst_0123456789abcdef0123456789abcdef";
        let adapter = Arc::new(CleanupAdapter::default());
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            "profile_0123456789abcdef".to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(runtime_id.to_owned()).unwrap();
        callbacks
            .handle(
                "surface.create",
                Some(json!({
                    "surface_id": "surface_0123456789abcdef",
                    "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();
        assert_eq!(adapter.labels.lock().unwrap().len(), 1);

        let observer = PublishableConnectionObserver::for_runtime(
            ConnectionStateStore::default(),
            host,
            runtime_id.to_owned(),
            OpenaiReadModel::default(),
        );
        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            runtime_id: Some(runtime_id.to_owned()),
            ..ConnectionSnapshot::default()
        });
        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Reconnecting,
            runtime_id: Some(runtime_id.to_owned()),
            ..ConnectionSnapshot::default()
        });

        assert!(adapter.labels.lock().unwrap().is_empty());
        let missing = callbacks
            .handle(
                "surface.focus",
                Some(json!({"surface_id": "surface_0123456789abcdef"})),
            )
            .await
            .unwrap_err();
        assert_eq!(missing.code, crate::protocol::ErrorCode::NotFound);
    }

    #[test]
    fn client_error_type_remains_credential_safe() {
        let error = ClientError::Disconnected;
        assert!(!error.to_string().contains("secret"));
    }

    #[test]
    fn operation_gateway_rejects_reserved_or_malformed_names() {
        for value in [
            "",
            "desktop.target.prepare",
            "Status.Overview",
            "status overview",
        ] {
            assert!(validate_operation_name(value).is_err(), "{value}");
        }
        for value in ["status.overview", "workspace.show", "tools.inventory.read"] {
            assert!(validate_operation_name(value).is_ok(), "{value}");
        }
    }

    #[test]
    fn desktop_operator_actions_reject_stale_target_after_switch() {
        assert!(validate_expected_target_id(
            Some("target_0123456789abcdef"),
            "target_0123456789abcdef"
        )
        .is_ok());
        assert!(validate_expected_target_id(None, "target_0123456789abcdef").is_ok());
        let error =
            validate_expected_target_id(Some("target_0123456789abcdef"), "target_fedcba9876543210")
                .unwrap_err();
        assert!(error.contains("target changed"));
        assert!(validate_operator_binding(
            Some("target_0123456789abcdef"),
            Some(3),
            Some("run_0123456789abcdef"),
            "target_0123456789abcdef",
            3,
            Some("run_0123456789abcdef"),
        )
        .is_ok());
        assert!(validate_operator_binding(
            Some("target_0123456789abcdef"),
            Some(3),
            Some("run_0123456789abcdef"),
            "target_0123456789abcdef",
            4,
            Some("run_0123456789abcdef"),
        )
        .is_err());
        assert!(validate_operator_binding(
            Some("target_0123456789abcdef"),
            Some(3),
            Some("run_0123456789abcdef"),
            "target_0123456789abcdef",
            3,
            Some("run_fedcba9876543210"),
        )
        .is_err());
        for (target, generation, run) in [
            (None, Some(3), Some("run_0123456789abcdef")),
            (
                Some("target_0123456789abcdef"),
                None,
                Some("run_0123456789abcdef"),
            ),
            (Some("target_0123456789abcdef"), Some(3), None),
            (Some(""), Some(3), Some("run_0123456789abcdef")),
        ] {
            assert!(
                validate_operator_binding(
                    target,
                    generation,
                    run,
                    "target_0123456789abcdef",
                    3,
                    Some("run_0123456789abcdef"),
                )
                .is_err(),
                "missing operator binding was accepted"
            );
        }
        assert!(validate_operator_binding(
            Some("target_0123456789abcdef"),
            Some(3),
            Some("run_0123456789abcdef"),
            "target_0123456789abcdef",
            3,
            None,
        )
        .is_err());
    }
}
