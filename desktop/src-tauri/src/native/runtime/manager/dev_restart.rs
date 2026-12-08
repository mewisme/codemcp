//! Host-owned development rebuild lifecycle: independent of Go connectivity.
use super::super::launcher::{validate_native_source_dir, DevRestartExecutor, DevRestartStep};
use super::*;
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

const READY_BUDGET: Duration = Duration::from_secs(120);
const READY_POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DevRestartPhase {
    Idle,
    Validating,
    BuildingFrontend,
    BuildingRuntime,
    Restarting,
    WaitingReady,
    Completed,
    Failed,
}

impl DevRestartPhase {
    fn ongoing(self) -> bool {
        matches!(
            self,
            Self::Validating
                | Self::BuildingFrontend
                | Self::BuildingRuntime
                | Self::Restarting
                | Self::WaitingReady
        )
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DevRestartStatus {
    pub phase: DevRestartPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub logs: Vec<String>,
}

impl Default for DevRestartStatus {
    fn default() -> Self {
        Self {
            phase: DevRestartPhase::Idle,
            target_id: None,
            started_at: None,
            finished_at: None,
            error: None,
            message: None,
            logs: Vec::new(),
        }
    }
}

fn timestamp() -> String {
    // Native timestamp has no dependency on the managed runtime or its transport.
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .to_string()
}

fn allowed_target(target: &RuntimeTarget, expected: &str) -> Result<(), String> {
    if target.target_id != expected
        || !matches!(
            target.kind,
            super::super::model::RuntimeTargetKind::Wsl
                | super::super::model::RuntimeTargetKind::NativeWindows
        )
        || !target.managed
        || !target.running
        || target.ownership_conflict
        || !target.lifecycle_allowed("runtime.restart")
    {
        return Err("development restart requires a managed, nonconflicted runtime target".into());
    }
    Ok(())
}

impl RuntimeTargetManager {
    /// Availability is determined solely by the selected native development
    /// profile; it remains queryable even when the Go runtime is disconnected.
    pub async fn dev_restart_available(&self, expected_target_id: &str) -> bool {
        !expected_target_id.is_empty()
            && self.preferences.selected().is_some_and(|selected| {
                selected.target_id.as_deref() == Some(expected_target_id)
                    && matches!(
                        selected.locator().kind,
                        super::super::model::RuntimeTargetKind::Wsl
                            | super::super::model::RuntimeTargetKind::NativeWindows
                    )
            })
            && self.dev_profile_read().await.verified
    }

    pub fn dev_restart_status(&self) -> DevRestartStatus {
        self.dev_restart.lock().unwrap().clone()
    }

    fn set_dev_phase(&self, phase: DevRestartPhase, message: &'static str) {
        let mut current = self.dev_restart.lock().unwrap();
        current.phase = phase;
        current.message = Some(message.to_owned());
        current.logs.push(message.to_owned());
        if current.logs.len() > 32 {
            current.logs.remove(0);
        }
    }

    fn finish_dev_restart(&self, result: Result<(), String>) {
        let mut current = self.dev_restart.lock().unwrap();
        current.finished_at = Some(timestamp());
        match result {
            Ok(()) => {
                current.phase = DevRestartPhase::Completed;
                current.message = Some("Rebuilt runtime is ready".to_owned());
                current.logs.push("Rebuilt runtime is ready".to_owned());
            }
            Err(error) => {
                current.phase = DevRestartPhase::Failed;
                current.message = Some("Development runtime restart failed".to_owned());
                current
                    .logs
                    .push("Development runtime restart failed".to_owned());
                current.error = Some(error);
            }
        }
    }

    /// Ack returns immediately after validating the selected target. Progress is
    /// stored in this native process, so Go restarts cannot erase the operation.
    pub async fn dev_restart(
        self: &Arc<Self>,
        expected_target_id: &str,
    ) -> Result<DevRestartStatus, String> {
        if !self.dev_restart_available(expected_target_id).await {
            return Err("Developer Mode and a verified source tree for the selected runtime target are required".into());
        }
        {
            let current = self.dev_restart.lock().unwrap();
            if current.phase.ongoing() {
                return Err("development runtime restart already in progress".into());
            }
        }
        // Reserve the operation before slow runtime inspection, rejecting races.
        {
            let mut current = self.dev_restart.lock().unwrap();
            if current.phase.ongoing() {
                return Err("development runtime restart already in progress".into());
            }
            *current = DevRestartStatus {
                phase: DevRestartPhase::Validating,
                target_id: Some(expected_target_id.to_owned()),
                started_at: Some(timestamp()),
                message: Some("Validating development target".into()),
                logs: vec!["Validating development target".into()],
                ..Default::default()
            };
        }
        let manager = Arc::clone(self);
        let id = expected_target_id.to_owned();
        tauri::async_runtime::spawn(async move {
            let result = manager.execute_dev_restart(&id).await;
            manager.finish_dev_restart(result);
        });
        Ok(self.dev_restart_status())
    }

    async fn execute_dev_restart(&self, expected_target_id: &str) -> Result<(), String> {
        let _guard = self.attach_lock.lock().await;
        let selected = self.preferences.selected();
        if selected.as_ref().and_then(|s| s.target_id.as_deref()) != Some(expected_target_id) {
            return Err("selected runtime target changed; refresh the view".into());
        }
        let (locator, target) = self.resolve_target(expected_target_id).await?;
        allowed_target(&target, expected_target_id)?;
        // A successful restart command only acknowledges the transition. It
        // does not prove that the previous serving process has exited yet.
        // Observe a new Go run incarnation before reporting readiness.
        if target.run_id.is_empty() {
            return Err("running runtime has no run identity for restart verification".into());
        }
        let previous_run_id = target.run_id.clone();
        let launcher = CommandRuntimeLauncher::production();
        let profile = self.dev_profile_read().await;
        if !profile.verified || profile.distribution.as_deref() != locator.distribution.as_deref() {
            return Err(
                "development source verification failed or selected runtime target changed".into(),
            );
        }
        // Pin the authorized source for this invocation. Disabling Developer
        // Mode after the work started prevents future launches but does not
        // tear down an in-flight managed restart halfway through.
        let baseline_preferences = self.preferences.dev_profile();
        let source_dir = profile
            .source_dir
            .ok_or_else(|| "verified development profile has no source directory".to_owned())?;
        let launcher = match profile.distribution {
            Some(distribution) => launcher.with_dev_source(distribution, source_dir),
            None => launcher.with_native_dev_source(
                validate_native_source_dir(&source_dir).map_err(|error| error.to_string())?,
            ),
        };
        let scope = target.preferred_scope().to_owned();
        for (phase, label, step) in [
            (
                DevRestartPhase::BuildingFrontend,
                "Building embedded frontend",
                DevRestartStep::Frontend,
            ),
            (
                DevRestartPhase::BuildingRuntime,
                "Building Go runtime",
                DevRestartStep::Runtime,
            ),
            (
                DevRestartPhase::Restarting,
                "Restarting managed Go runtime",
                DevRestartStep::Restart,
            ),
        ] {
            let current_preferences = self.preferences.dev_profile();
            if current_preferences.manual != baseline_preferences.manual
                || current_preferences.distribution != baseline_preferences.distribution
                || current_preferences.source_dir != baseline_preferences.source_dir
            {
                return Err("Development source profile changed during restart".into());
            }
            if self
                .preferences
                .selected()
                .as_ref()
                .and_then(|s| s.target_id.as_deref())
                != Some(expected_target_id)
            {
                return Err("selected runtime target changed during restart".into());
            }
            self.set_dev_phase(phase, label);
            launcher
                .run_dev_step(&locator, expected_target_id, &scope, step)
                .await
                .map_err(|error| format!("{label}: {error}"))?;
        }
        self.set_dev_phase(
            DevRestartPhase::WaitingReady,
            "Waiting for rebuilt runtime readiness",
        );
        let deadline = Instant::now() + READY_BUDGET;
        loop {
            if self
                .preferences
                .selected()
                .as_ref()
                .and_then(|s| s.target_id.as_deref())
                != Some(expected_target_id)
            {
                return Err("selected runtime target changed during readiness wait".into());
            }
            // Failed inspections are normal while the service switches generations.
            if let Ok(Ok(target)) =
                timeout(Duration::from_secs(25), launcher.inspect(&locator)).await
            {
                allowed_target(&target, expected_target_id)?;
                if target.state == RuntimeTargetState::Ready
                    && target.running
                    && target.run_id != previous_run_id
                    && target.desktop_endpoint().is_ok()
                    && target
                        .services
                        .iter()
                        .any(|s| s.scope == scope && s.running)
                {
                    self.refresh_catalog_target(&locator, expected_target_id)
                        .await;
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err("runtime did not become ready before the readiness deadline".into());
            }
            sleep(READY_POLL).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_serializes_snake_case_phase_and_bounded_log_shape() {
        let status = DevRestartStatus {
            phase: DevRestartPhase::WaitingReady,
            target_id: Some("target_0123456789abcdef".into()),
            ..Default::default()
        };
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json["phase"], "waiting_ready");
        assert_eq!(json["target_id"], "target_0123456789abcdef");
        assert!(json["logs"].is_array());
    }

    fn managed_running_wsl_target() -> RuntimeTarget {
        RuntimeTarget {
            target_id: "target_0123456789abcdef".to_owned(),
            kind: super::super::super::model::RuntimeTargetKind::Wsl,
            name: "WSL Ubuntu".to_owned(),
            distribution: "Ubuntu".to_owned(),
            platform: "linux".to_owned(),
            arch: "amd64".to_owned(),
            runtime_version: "0.3.3".to_owned(),
            protocol_version: crate::protocol::VERSION,
            config_root: "/home/test/.cm".to_owned(),
            config_root_id: "target_0123456789abcdef".to_owned(),
            binary_installed: true,
            configured: true,
            running: true,
            managed: true,
            ownership_conflict: false,
            state: super::super::super::model::RuntimeTargetState::Ready,
            runtime_id: "inst_0123456789abcdef0123456789abcdef".to_owned(),
            run_id: "run_0123456789abcdef".to_owned(),
            endpoints: Vec::new(),
            services: Vec::new(),
            lifecycle_operations: vec!["runtime.restart".to_owned()],
            readiness: Vec::new(),
            diagnostics: Vec::new(),
        }
    }

    #[test]
    fn development_restart_accepts_only_the_exact_managed_running_nonconflicted_target() {
        let target = managed_running_wsl_target();
        assert!(allowed_target(&target, "target_0123456789abcdef").is_ok());
        assert!(allowed_target(&target, "target_fedcba9876543210").is_err());
        let mut unmanaged = target.clone();
        unmanaged.managed = false;
        let mut stopped = target.clone();
        stopped.running = false;
        let mut conflicted = target.clone();
        conflicted.ownership_conflict = true;
        let mut unadvertised = target.clone();
        unadvertised.lifecycle_operations.clear();
        let mut native_unix = target.clone();
        native_unix.kind = super::super::super::model::RuntimeTargetKind::NativeUnix;
        for rejected in [unmanaged, stopped, conflicted, unadvertised, native_unix] {
            assert!(allowed_target(&rejected, "target_0123456789abcdef").is_err());
        }
    }
}
