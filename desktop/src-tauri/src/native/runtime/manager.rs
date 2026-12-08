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

mod attachment;
mod binding;
mod candidate;
mod dev_restart;
mod discovery;
mod gateway;
mod observer;
mod recovery;
mod secrets;
mod switching;
mod targets;

use attachment::AttachmentProgress;
pub use attachment::RuntimeAttachmentStatus;
#[cfg(test)]
use binding::validate_expected_target_id;
use binding::{
    matches_active_target, same_runtime_incarnation, validate_native_lifecycle_binding,
    validate_operation_name, validate_operator_binding,
};
use candidate::ActiveRuntime;
pub use dev_restart::DevRestartStatus;
use discovery::RuntimeInventory;
use observer::PublishableConnectionObserver;
#[cfg(test)]
use recovery::{needs_session_recovery, STUCK_CONNECTING_TIMEOUT, STUCK_RECONNECT_ATTEMPTS};
pub use secrets::{SecretDelivery, SecretOperationOutcome};

use super::dev_profile::{self, DesktopDevProfile};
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

/// The single in-flight interactive ChatGPT sign-in request, so the operator
/// can cancel the wait without a second runtime operation.
struct PendingLogin {
    request_id: String,
    client: Arc<DesktopProtocolClient>,
    cancelled: Arc<AtomicBool>,
}

pub struct RuntimeTargetManager {
    notification_app: Option<AppHandle>,
    launcher: Arc<dyn RuntimeLauncher>,
    preferences: Arc<LauncherPreferencesStore>,
    connection_state: ConnectionStateStore,
    host_engine: String,
    surface_host: Arc<DesktopSurfaceHost>,
    inventory: RuntimeInventory,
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
    dev_restart: StdMutex<DevRestartStatus>,
    login_request: StdMutex<Option<PendingLogin>>,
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
    pub async fn dev_profile_read(&self) -> DesktopDevProfile {
        dev_profile::resolve(&CommandRuntimeLauncher::production(), &self.preferences).await
    }

    pub async fn dev_profile_update(
        &self,
        enabled: bool,
        mode: &str,
        distribution: Option<String>,
        source_dir: Option<String>,
    ) -> Result<DesktopDevProfile, String> {
        dev_profile::update(
            &CommandRuntimeLauncher::production(),
            &self.preferences,
            enabled,
            mode,
            distribution,
            source_dir,
        )
        .await
    }
    pub async fn lifecycle_target(
        &self,
        expected_target_id: &str,
        action: &str,
        expected_generation: u64,
        expected_state: RuntimeTargetState,
        expected_run_id: Option<&str>,
        confirmed: bool,
    ) -> Result<RuntimeTargetView, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        let (locator, target) = self.resolve_target(expected_target_id).await?;
        validate_native_lifecycle_binding(
            expected_target_id,
            expected_generation,
            expected_state,
            expected_run_id,
            &target,
            self.switch_generation.load(Ordering::SeqCst),
            confirmed,
        )?;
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
            "sync_error": snapshot.sync_error,
        }))
    }

    pub async fn resync_openai_state(
        &self,
        expected_target_id: &str,
        expected_run_id: &str,
        expected_generation: u64,
    ) -> Result<(), String> {
        let _cutover = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let active = active
            .as_ref()
            .ok_or("no active runtime to resynchronize")?;
        let current = active.observer.snapshot();
        if active.target.target_id != expected_target_id
            || current.run_id.as_deref() != Some(expected_run_id)
            || self.switch_generation.load(Ordering::SeqCst) != expected_generation
            || current.phase != ConnectionPhase::Connected
        {
            return Err(
                "OpenAI synchronization target changed; retry on the active session".to_owned(),
            );
        }
        active.openai.request_resync()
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
            inventory: RuntimeInventory::default(),
            active: Mutex::new(None),
            attach_lock: Mutex::new(()),
            switch_lock: Mutex::new(()),
            attachment: StdMutex::new(AttachmentProgress::default()),
            last_attach_failure: StdMutex::new(None),
            last_session_recovery: Mutex::new(None),
            workspace_selection: RwLock::new(None),
            switch_generation: AtomicU64::new(0),
            dev_restart: StdMutex::new(DevRestartStatus::default()),
            login_request: StdMutex::new(None),
        })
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
}

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, sync::Mutex as StdMutex};

    use tauri::Url;

    use super::candidate::{
        reconcile_native_cutover, validate_prepared_destination, wait_for_candidate,
    };
    use super::targets::validate_inspected_identity;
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
        fail_close: AtomicBool,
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
            if self.fail_close.load(Ordering::SeqCst) {
                return Err(std::io::Error::other("injected native close failure").into());
            }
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
    fn offline_lifecycle_requires_fresh_target_generation_state_confirmation_and_binary() {
        let mut inspected = target();
        inspected.state = RuntimeTargetState::Stopped;
        inspected.running = false;
        inspected.run_id.clear();
        let expected = inspected.target_id.clone();
        assert!(validate_native_lifecycle_binding(
            &expected,
            5,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            true
        )
        .is_ok());
        assert!(validate_native_lifecycle_binding(
            &expected,
            5,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            false
        )
        .is_err());
        assert!(validate_native_lifecycle_binding(
            &expected,
            4,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            true
        )
        .is_err());
        assert!(validate_native_lifecycle_binding(
            "target_fedcba9876543210",
            5,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            true
        )
        .is_err());
        assert!(validate_native_lifecycle_binding(
            &expected,
            5,
            RuntimeTargetState::Ready,
            None,
            &inspected,
            5,
            true
        )
        .is_err());
        inspected.binary_installed = false;
        assert_eq!(
            inspected.recovery(),
            super::super::model::RuntimeTargetRecovery::PrerequisiteRequired
        );
        assert!(validate_native_lifecycle_binding(
            &expected,
            5,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            true
        )
        .is_err());
        inspected.binary_installed = true;
        inspected.ownership_conflict = true;
        assert!(validate_native_lifecycle_binding(
            &expected,
            5,
            RuntimeTargetState::Stopped,
            None,
            &inspected,
            5,
            true
        )
        .is_err());
    }

    #[test]
    fn native_lifecycle_rejects_missing_or_replaced_run_when_runtime_is_running() {
        let inspected = target();
        let id = inspected.target_id.as_str();
        assert!(validate_native_lifecycle_binding(
            id,
            9,
            RuntimeTargetState::Ready,
            Some(inspected.run_id.as_str()),
            &inspected,
            9,
            true
        )
        .is_ok());
        for run in [None, Some("run_fedcba9876543210")] {
            assert!(validate_native_lifecycle_binding(
                id,
                9,
                RuntimeTargetState::Ready,
                run,
                &inspected,
                9,
                true
            )
            .is_err());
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
    fn native_cutover_reconciles_same_run_new_run_and_returning_target() {
        let runtime_a = target();
        let mut runtime_b = target();
        runtime_b.target_id = "target_fedcba9876543210".to_owned();
        runtime_b.runtime_id = "inst_fedcba9876543210fedcba9876543210".to_owned();
        runtime_b.run_id = "run_fedcba9876543210".to_owned();
        let adapter = Arc::new(CleanupAdapter::default());
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            "profile_0123456789abcdef".to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let surface_id = "surface_0123456789abcdef";
        let create = |runtime_id: &str| {
            let callback = host.callback_handler(runtime_id.to_owned()).unwrap();
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(callback.handle(
                    "surface.create",
                    Some(json!({
                        "surface_id": surface_id,
                        "owner": "launcher_primary"
                    })),
                ))
                .unwrap();
        };
        create(&runtime_a.runtime_id);
        assert!(!reconcile_native_cutover(&host, Some(&runtime_a), &runtime_a).unwrap());
        assert_eq!(
            adapter.labels.lock().unwrap().len(),
            1,
            "transport-only reattach must preserve its existing WebSurface"
        );
        assert!(reconcile_native_cutover(&host, Some(&runtime_a), &runtime_b).unwrap());
        assert!(adapter.labels.lock().unwrap().is_empty());
        create(&runtime_b.runtime_id);
        assert_eq!(adapter.labels.lock().unwrap().len(), 1);
        assert!(reconcile_native_cutover(&host, Some(&runtime_b), &runtime_a).unwrap());
        create(&runtime_a.runtime_id);
        assert_eq!(
            adapter.labels.lock().unwrap().len(),
            1,
            "switching back to an inspected runtime must clear terminal retire markers"
        );

        let mut new_run = runtime_a.clone();
        new_run.run_id = "run_abcdef0123456789".to_owned();
        assert!(reconcile_native_cutover(&host, Some(&runtime_a), &new_run).unwrap());
        assert!(adapter.labels.lock().unwrap().is_empty());
        create(&new_run.runtime_id);
        assert_eq!(adapter.labels.lock().unwrap().len(), 1);
    }

    #[test]
    fn native_cutover_refuses_to_publish_replacement_after_failed_controller_close() {
        let previous = target();
        let mut replacement = previous.clone();
        replacement.run_id = "run_fedcba9876543210".to_owned();
        let adapter = Arc::new(CleanupAdapter::default());
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            "profile_0123456789abcdef".to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callback = host.callback_handler(previous.runtime_id.clone()).unwrap();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(callback.handle(
                "surface.create",
                Some(json!({
                    "surface_id": "surface_0123456789abcdef",
                    "owner": "launcher_primary"
                })),
            ))
            .unwrap();
        adapter.fail_close.store(true, Ordering::SeqCst);
        let err = reconcile_native_cutover(&host, Some(&previous), &replacement).unwrap_err();
        assert!(err.contains("incomplete"));
        assert_eq!(adapter.labels.lock().unwrap().len(), 1);
        assert!(
            !host.activate_runtime(&replacement.runtime_id),
            "a failed native close must not clear runtime retirement"
        );
        adapter.fail_close.store(false, Ordering::SeqCst);
        assert!(
            !reconcile_native_cutover(&host, None, &replacement).unwrap(),
            "retry after native cleanup must not claim an additional incarnation change"
        );
        assert!(adapter.labels.lock().unwrap().is_empty());
        assert!(host.activate_runtime(&replacement.runtime_id));
    }

    #[test]
    fn prepared_destination_requires_exact_inspected_target_run_and_protocol() {
        let inspected = target();
        let connection = ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some(inspected.target_id.clone()),
            runtime_id: Some(inspected.runtime_id.clone()),
            run_id: Some(inspected.run_id.clone()),
            ..ConnectionSnapshot::default()
        };
        assert!(validate_prepared_destination(&inspected, &connection, &inspected).is_ok());
        let mut mismatched = inspected.clone();
        mismatched.run_id = "run_fedcba9876543210".to_owned();
        assert!(validate_prepared_destination(&inspected, &connection, &mismatched).is_err());
        mismatched = inspected.clone();
        mismatched.target_id = "target_fedcba9876543210".to_owned();
        assert!(validate_prepared_destination(&inspected, &connection, &mismatched).is_err());
        mismatched = inspected.clone();
        mismatched.runtime_id = "inst_fedcba9876543210fedcba9876543210".to_owned();
        assert!(validate_prepared_destination(&inspected, &connection, &mismatched).is_err());
        mismatched = inspected.clone();
        mismatched.protocol_version += 1;
        assert!(validate_prepared_destination(&inspected, &connection, &mismatched).is_err());
        mismatched = inspected.clone();
        mismatched.state = RuntimeTargetState::Starting;
        assert!(validate_prepared_destination(&inspected, &connection, &mismatched).is_err());
    }

    #[tokio::test]
    async fn candidate_wait_rejects_stale_binding_denials_and_timeout_without_publishing() {
        let inspected = target();
        let global = ConnectionStateStore::default();
        let observer = PublishableConnectionObserver::new(global.clone());
        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some(inspected.target_id.clone()),
            runtime_id: Some(inspected.runtime_id.clone()),
            run_id: Some(inspected.run_id.clone()),
            ..ConnectionSnapshot::default()
        });
        assert!(
            wait_for_candidate(&observer, &inspected, Duration::from_millis(30))
                .await
                .is_ok()
        );
        assert_eq!(global.snapshot().phase, ConnectionPhase::Disconnected);

        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some(inspected.target_id.clone()),
            runtime_id: Some(inspected.runtime_id.clone()),
            run_id: Some("run_fedcba9876543210".to_owned()),
            ..ConnectionSnapshot::default()
        });
        assert!(
            wait_for_candidate(&observer, &inspected, Duration::from_millis(30))
                .await
                .unwrap_err()
                .contains("does not match")
        );

        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Reconnecting,
            reason: Some(ConnectionReason::AuthenticationRejected),
            ..ConnectionSnapshot::default()
        });
        assert_eq!(
            wait_for_candidate(&observer, &inspected, Duration::from_millis(30))
                .await
                .unwrap_err(),
            "Desktop target attachment was rejected"
        );
        observer.update(ConnectionSnapshot::default());
        assert_eq!(
            wait_for_candidate(&observer, &inspected, Duration::from_millis(12))
                .await
                .unwrap_err(),
            "Desktop target attachment timed out"
        );
        assert_eq!(global.snapshot().phase, ConnectionPhase::Disconnected);
    }

    #[test]
    fn wsl_and_native_incarnations_cannot_reuse_a_stale_target_binding() {
        let wsl = target();
        let mut native = wsl.clone();
        native.kind = RuntimeTargetKind::NativeWindows;
        native.target_id = "target_fedcba9876543210".to_owned();
        native.runtime_id = "inst_fedcba9876543210fedcba9876543210".to_owned();
        native.run_id = "run_fedcba9876543210".to_owned();
        assert!(!same_runtime_incarnation(&wsl, &native));
        let binding = ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some(wsl.target_id.clone()),
            runtime_id: Some(wsl.runtime_id.clone()),
            run_id: Some(wsl.run_id.clone()),
            ..ConnectionSnapshot::default()
        };
        assert!(!matches_active_target(&native, &binding, &wsl));
        assert!(!matches_active_target(&wsl, &binding, &native));
    }

    #[test]
    fn inventory_keeps_selected_and_active_distinct_and_fences_inspection_identity() {
        let selected = target();
        let mut active = selected.clone();
        active.target_id = "target_fedcba9876543210".to_owned();
        active.run_id = "run_fedcba9876543210".to_owned();
        let selected_view = RuntimeTargetView::from_target(
            &selected,
            Some(&selected.target_id),
            Some(&active.target_id),
        );
        let active_view = RuntimeTargetView::from_target(
            &active,
            Some(&selected.target_id),
            Some(&active.target_id),
        );
        assert!(selected_view.selected);
        assert!(!selected_view.active);
        assert!(!active_view.selected);
        assert!(active_view.active);
        assert!(validate_inspected_identity(&selected.target_id, &selected).is_ok());
        assert_eq!(
            validate_inspected_identity(&selected.target_id, &active).unwrap_err(),
            "runtime target identity changed during inspection"
        );
    }

    #[test]
    fn stalled_reconnects_are_recycled_only_after_a_bounded_retry_window() {
        let mut connection = ConnectionSnapshot {
            phase: ConnectionPhase::Reconnecting,
            reconnect_attempt: STUCK_RECONNECT_ATTEMPTS - 1,
            ..ConnectionSnapshot::default()
        };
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
        candidate.deactivate();
        let next = PublishableConnectionObserver::new(connection.clone());
        next.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_fedcba9876543210".to_owned()),
            ..ConnectionSnapshot::default()
        });
        next.activate();
        candidate.update(ConnectionSnapshot {
            phase: ConnectionPhase::Reconnecting,
            target_id: Some("target_0123456789abcdef".to_owned()),
            ..ConnectionSnapshot::default()
        });
        assert_eq!(
            connection.snapshot().target_id.as_deref(),
            Some("target_fedcba9876543210"),
            "inactive observer must never overwrite newly active session"
        );
    }

    #[test]
    fn delayed_old_observer_cannot_publish_after_new_session_cutover() {
        let global = ConnectionStateStore::default();
        let old = PublishableConnectionObserver::new(global.clone());
        let newer = PublishableConnectionObserver::new(global.clone());
        old.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_0123456789abcdef".to_owned()),
            ..ConnectionSnapshot::default()
        });
        newer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_fedcba9876543210".to_owned()),
            ..ConnectionSnapshot::default()
        });
        old.activate();
        let entered = Arc::new(std::sync::Barrier::new(2));
        let resume = Arc::new(std::sync::Barrier::new(2));
        *old.before_publish.lock().unwrap() = Some((entered.clone(), resume.clone()));
        let stale = old.clone();
        let update = std::thread::spawn(move || {
            stale.update(ConnectionSnapshot {
                phase: ConnectionPhase::Reconnecting,
                target_id: Some("target_0123456789abcdef".to_owned()),
                ..ConnectionSnapshot::default()
            });
        });
        entered.wait();
        old.deactivate();
        newer.activate();
        resume.wait();
        update.join().unwrap();
        assert_eq!(
            global.snapshot().target_id.as_deref(),
            Some("target_fedcba9876543210"),
            "a delayed update from the prior client must never overwrite the active binding"
        );
    }

    #[tokio::test]
    async fn transient_runtime_transport_loss_preserves_native_surfaces_until_incarnation_change() {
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

        let (staged, lease) = host.staged_callback_handler(runtime_id.to_owned()).unwrap();
        let observer = PublishableConnectionObserver::for_runtime(
            ConnectionStateStore::default(),
            lease,
            OpenaiReadModel::default(),
        );
        observer.activate();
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

        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Degraded,
            runtime_id: Some(runtime_id.to_owned()),
            ..ConnectionSnapshot::default()
        });
        observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            runtime_id: Some(runtime_id.to_owned()),
            ..ConnectionSnapshot::default()
        });
        assert_eq!(
            adapter.labels.lock().unwrap().len(),
            1,
            "reconnect without verified run change must preserve native browser"
        );
        staged
            .handle(
                "surface.focus",
                Some(json!({"surface_id": "surface_0123456789abcdef"})),
            )
            .await
            .unwrap();
        observer.deactivate();
        assert!(
            staged
                .handle(
                    "surface.focus",
                    Some(json!({
                        "surface_id": "surface_0123456789abcdef"
                    }))
                )
                .await
                .is_err(),
            "deactivated client callback must not access a reused runtime ID"
        );
        // Only a verified target cutover or terminal shutdown retires the
        // old native runtime; a connection phase alone cannot prove it.
        host.release_runtime(runtime_id);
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
