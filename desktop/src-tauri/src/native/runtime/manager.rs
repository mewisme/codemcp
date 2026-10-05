use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use serde_json::{json, Map, Value};
use tokio::{
    sync::{Mutex, RwLock},
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::protocol::{
    ConnectionObserver, ConnectionPhase, ConnectionReason, ConnectionSnapshot,
    ConnectionStateStore, DesktopProtocolClient, HostCapabilities, RejectingCallbackHandler,
    SurfaceCapabilities, VERSION,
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

const ATTACH_TIMEOUT: Duration = Duration::from_secs(10);
const START_READY_TIMEOUT: Duration = Duration::from_secs(20);
const TARGET_RETRY_INTERVAL: Duration = Duration::from_millis(250);

struct PublishableConnectionObserver {
    local: ConnectionStateStore,
    global: ConnectionStateStore,
    published: AtomicBool,
}

impl PublishableConnectionObserver {
    fn new(global: ConnectionStateStore) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
        })
    }

    fn snapshot(&self) -> ConnectionSnapshot {
        self.local.snapshot()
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
        self.local.replace(snapshot.clone());
        if self.published.load(Ordering::SeqCst) {
            self.global.replace(snapshot);
        }
    }
}

struct ActiveRuntime {
    target: RuntimeTarget,
    client: Arc<DesktopProtocolClient>,
    observer: Arc<PublishableConnectionObserver>,
    task: JoinHandle<()>,
}

struct CandidateRuntime {
    target: RuntimeTarget,
    client: Arc<DesktopProtocolClient>,
    observer: Arc<PublishableConnectionObserver>,
    task: JoinHandle<()>,
}

pub struct RuntimeTargetManager {
    launcher: Arc<dyn RuntimeLauncher>,
    preferences: Arc<LauncherPreferencesStore>,
    connection_state: ConnectionStateStore,
    host: HostCapabilities,
    catalog: RwLock<HashMap<String, (RuntimeTargetLocator, RuntimeTarget)>>,
    active: Mutex<Option<ActiveRuntime>>,
    switch_lock: Mutex<()>,
    workspace_selection: RwLock<Option<String>>,
    switch_generation: AtomicU64,
}

impl std::fmt::Debug for RuntimeTargetManager {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeTargetManager")
            .field("host_engine", &self.host.engine)
            .field("profile_id", &self.host.profile_id)
            .finish_non_exhaustive()
    }
}

impl RuntimeTargetManager {
    pub fn production(
        preferences: Arc<LauncherPreferencesStore>,
        connection_state: ConnectionStateStore,
    ) -> Arc<Self> {
        let platform = HostPlatform::current();
        let host = HostCapabilities {
            engine: platform.host_engine().to_owned(),
            profile_id: preferences.profile_id(),
            profile_ready: true,
            native_notifications: false,
            max_surfaces: 1,
            surface: SurfaceCapabilities {
                navigate: false,
                evaluate: false,
                close: false,
                focus: false,
                visibility: false,
                liveness: false,
            },
        };
        Arc::new(Self {
            launcher: Arc::new(CommandRuntimeLauncher::production()),
            preferences,
            connection_state,
            host,
            catalog: RwLock::new(HashMap::new()),
            active: Mutex::new(None),
            switch_lock: Mutex::new(()),
            workspace_selection: RwLock::new(None),
            switch_generation: AtomicU64::new(0),
        })
    }

    pub async fn discover_targets(&self) -> Result<RuntimeTargetsSnapshot, String> {
        let discovery = self
            .launcher
            .discover()
            .await
            .map_err(|error| error.to_string())?;
        self.update_catalog(&discovery).await;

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
        let Some(selected) = self.preferences.selected() else {
            return;
        };
        let Some(target_id) = selected.target_id.clone() else {
            return;
        };
        let Ok(target) = self.launcher.inspect(&selected.locator()).await else {
            return;
        };
        if target.target_id != target_id || target.state != RuntimeTargetState::Ready {
            return;
        }
        let _ = self.switch_to_target(selected.locator(), target).await;
    }

    pub async fn switch(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self.switch_lock.lock().await;
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state != RuntimeTargetState::Ready {
            return Err(format!(
                "runtime target is not ready; canonical state is {:?}",
                target.state
            ));
        }
        self.switch_to_target(locator, target).await
    }

    pub async fn retry(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        self.switch(target_id).await
    }

    pub async fn start(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self.switch_lock.lock().await;
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state == RuntimeTargetState::Ready {
            return self.switch_to_target(locator, target).await;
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
        self.switch_to_target(locator, ready).await
    }

    pub async fn invoke_operation(
        &self,
        operation: &str,
        input: Option<Value>,
        confirmed: bool,
    ) -> Result<Value, String> {
        validate_operation_name(operation)?;
        let _guard = self.switch_lock.lock().await;
        let client = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.client.clone())
            .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;

        let mut payload = Map::new();
        if let Some(input) = input {
            payload.insert("input".to_owned(), input);
        }
        if confirmed {
            payload.insert("confirmed".to_owned(), Value::Bool(true));
        }
        client
            .request(operation, Some(Value::Object(payload)))
            .await
            .map_err(|error| error.to_string())
            .map(|value| value.unwrap_or(Value::Null))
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
        let old_client = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.client.clone());

        let candidate_observer = PublishableConnectionObserver::new(self.connection_state.clone());
        let provider = Arc::new(TargetBootstrapProvider::new(
            self.launcher.clone(),
            locator.clone(),
            inspected.target_id.clone(),
            self.host.clone(),
        ));
        let candidate_client = DesktopProtocolClient::new(
            provider,
            Arc::new(RejectingCallbackHandler),
            candidate_observer.clone(),
        );
        if let Some(old_client) = old_client {
            candidate_client
                .copy_subscriptions_from(&old_client)
                .await
                .map_err(|error| error.to_string())?;
        }
        let task = tokio::spawn(candidate_client.clone().run());

        let candidate_result = async {
            let connection = wait_for_candidate(&candidate_observer, &inspected).await?;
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
        }
        .await;

        let (connection, destination) = match candidate_result {
            Ok(value) => value,
            Err(error) => {
                candidate_client.close().await;
                task.abort();
                return Err(error);
            }
        };

        let selected = SelectedRuntimeTarget::from_target(&destination);
        if let Err(error) = self.preferences.save_selected(selected) {
            candidate_client.close().await;
            task.abort();
            return Err(error);
        }

        let candidate = CandidateRuntime {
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
        if let Some(old) = old {
            old.client.close().await;
            old.task.abort();
        }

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
) -> Result<ConnectionSnapshot, String> {
    timeout(ATTACH_TIMEOUT, async {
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
    use crate::protocol::ClientError;

    use super::*;
    use crate::native::runtime::model::{
        RuntimeEndpoint, RuntimeEndpointKind, RuntimeReadiness, RuntimeTargetDiagnostic,
        RuntimeTargetKind, RuntimeTargetService,
    };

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
}
