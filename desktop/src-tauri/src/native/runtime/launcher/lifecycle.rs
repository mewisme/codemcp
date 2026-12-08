//! Capability-advertised Go runtime lifecycle commands.
use super::*;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeLifecycleAction {
    Up,
    Down,
    Restart,
}

impl RuntimeLifecycleAction {
    pub(super) fn argument(self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
            Self::Restart => "restart",
        }
    }

    pub fn capability(self) -> &'static str {
        match self {
            Self::Up => "runtime.up",
            Self::Down => "runtime.down",
            Self::Restart => "runtime.restart",
        }
    }
}

impl CommandRuntimeLauncher {
    pub(super) async fn lifecycle_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        action: RuntimeLifecycleAction,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        if !target.lifecycle_allowed(action.capability()) {
            return Err(RuntimeLauncherError::Contract(
                "runtime target does not advertise the requested lifecycle operation".to_owned(),
            ));
        }
        let scope = target.preferred_scope().to_owned();
        let arguments = [
            "_desktop",
            action.argument(),
            "--target-id",
            target.target_id.as_str(),
            "--scope",
            scope.as_str(),
            "--confirmed",
        ];
        self.run_desktop(locator, &arguments, LIFECYCLE_TIMEOUT)
            .await?;
        self.inspect_target(locator).await
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::model::RuntimeTargetService;
    use super::*;
    use std::sync::{Arc, Mutex};

    struct InspectRunner {
        calls: Mutex<Vec<Vec<String>>>,
        reply: Vec<u8>,
    }

    #[async_trait]
    impl CommandRunner for InspectRunner {
        async fn run(
            &self,
            _: &str,
            args: &[String],
            _: Duration,
        ) -> Result<CommandOutput, RuntimeLauncherError> {
            self.calls.lock().unwrap().push(args.to_vec());
            Ok(CommandOutput {
                stdout: self.reply.clone(),
            })
        }
    }

    fn stopped_native_target(operations: &[&str]) -> RuntimeTarget {
        RuntimeTarget {
            target_id: "target_0123456789abcdef".to_owned(),
            kind: RuntimeTargetKind::NativeWindows,
            name: "Windows".to_owned(),
            distribution: String::new(),
            platform: "windows".to_owned(),
            arch: "amd64".to_owned(),
            runtime_version: "0.3.3".to_owned(),
            protocol_version: VERSION,
            config_root: "C:\\Users\\test\\.cm".to_owned(),
            config_root_id: "target_0123456789abcdef".to_owned(),
            binary_installed: true,
            configured: true,
            running: false,
            managed: true,
            ownership_conflict: false,
            state: RuntimeTargetState::Stopped,
            runtime_id: String::new(),
            run_id: String::new(),
            endpoints: Vec::new(),
            services: vec![RuntimeTargetService {
                scope: "user".to_owned(),
                supported: true,
                id: "cm-user-test".to_owned(),
                backend: "task scheduler".to_owned(),
                installed: true,
                running: false,
            }],
            lifecycle_operations: operations.iter().map(|value| (*value).to_owned()).collect(),
            readiness: Vec::new(),
            diagnostics: Vec::new(),
        }
    }

    fn windows_launcher(runner: Arc<InspectRunner>) -> CommandRuntimeLauncher {
        CommandRuntimeLauncher {
            runner,
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".into(),
            wsl_program: "wsl.exe".into(),
            wsl_runtime_program: "cm".into(),
            wsl_dev: None,
            native_dev: None,
        }
    }

    #[tokio::test]
    async fn lifecycle_command_refuses_unadvertised_operations_without_running_anything() {
        let target = stopped_native_target(&["runtime.up"]);
        let runner = Arc::new(InspectRunner {
            calls: Mutex::default(),
            reply: serde_json::to_vec(&target).unwrap(),
        });
        let launcher = windows_launcher(runner.clone());
        let locator = RuntimeTargetLocator::native(RuntimeTargetKind::NativeWindows);
        for action in [
            RuntimeLifecycleAction::Down,
            RuntimeLifecycleAction::Restart,
        ] {
            assert!(matches!(
                launcher.lifecycle_command(&locator, &target, action).await,
                Err(RuntimeLauncherError::Contract(_))
            ));
        }
        let mut conflicted = target.clone();
        conflicted.ownership_conflict = true;
        assert!(launcher
            .lifecycle_command(&locator, &conflicted, RuntimeLifecycleAction::Up)
            .await
            .is_err());
        assert!(runner.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn confirmed_lifecycle_uses_exact_target_scope_argv_and_returns_a_fresh_inspection() {
        let target = stopped_native_target(&["runtime.up", "runtime.down", "runtime.restart"]);
        let mut after = target.clone();
        after.configured = false;
        let runner = Arc::new(InspectRunner {
            calls: Mutex::default(),
            reply: serde_json::to_vec(&after).unwrap(),
        });
        let launcher = windows_launcher(runner.clone());
        let locator = RuntimeTargetLocator::native(RuntimeTargetKind::NativeWindows);
        let observed = launcher
            .lifecycle_command(&locator, &target, RuntimeLifecycleAction::Restart)
            .await
            .unwrap();
        // The returned target is the post-action inspection, never the input.
        assert!(!observed.configured);
        let calls = runner.calls.lock().unwrap();
        assert_eq!(
            calls[0],
            [
                "_desktop",
                "restart",
                "--target-id",
                "target_0123456789abcdef",
                "--scope",
                "user",
                "--confirmed"
            ]
        );
        assert_eq!(calls[1], ["_desktop", "inspect"]);
        assert_eq!(calls.len(), 2);
    }
}

const REINITIALIZE_CONFIRMATION: &str = "REINITIALIZE CONFIGURATION";
const DELETE_CONFIRMATION: &str = "DELETE CONFIGURATION";

/// Result of the hidden Go `config init` command. It exists only inside the
/// trusted native process: the MCP token lives in a zeroizing buffer, is
/// delivered through the native secret path and never reaches the WebView.
/// Deliberately not `Debug`/`Serialize`.
#[derive(Deserialize)]
pub(crate) struct ConfigInitializationResponse {
    pub target_id: String,
    pub configured: bool,
    pub state: RuntimeTargetState,
    pub mcp_token: zeroize::Zeroizing<String>,
    #[serde(default)]
    pub runtime_sync_pending: bool,
}

fn validate_config_maintenance_target(target: &RuntimeTarget) -> Result<(), RuntimeLauncherError> {
    if !target.binary_installed {
        return Err(RuntimeLauncherError::RuntimeBinaryMissing);
    }
    if target.ownership_conflict {
        return Err(RuntimeLauncherError::Contract(
            "runtime target ownership conflict blocks configuration changes".to_owned(),
        ));
    }
    if target.running || target.state == RuntimeTargetState::Ready {
        return Err(RuntimeLauncherError::Contract(
            "stop the runtime before changing its configuration".to_owned(),
        ));
    }
    Ok(())
}

impl CommandRuntimeLauncher {
    pub(super) async fn config_initialize_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        force: bool,
        confirmation: &str,
    ) -> Result<ConfigInitializationResponse, RuntimeLauncherError> {
        validate_config_maintenance_target(target)?;
        if force != (confirmation == REINITIALIZE_CONFIRMATION)
            || (!force && !confirmation.is_empty())
        {
            return Err(RuntimeLauncherError::Contract(
                "configuration reinitialization requires its exact confirmation".to_owned(),
            ));
        }
        let mut arguments = vec![
            "_desktop",
            "config",
            "init",
            "--target-id",
            target.target_id.as_str(),
            "--confirmed",
        ];
        if force {
            arguments.extend(["--force", "--confirmation", REINITIALIZE_CONFIRMATION]);
        }
        let mut output = self
            .run_desktop(locator, &arguments, CONFIG_MAINTENANCE_TIMEOUT)
            .await?;
        let parsed = serde_json::from_slice::<ConfigInitializationResponse>(&output.stdout);
        // The raw process output contains the one-time token.
        zeroize::Zeroize::zeroize(&mut output.stdout);
        let response = parsed.map_err(|_| RuntimeLauncherError::InvalidOutput)?;
        if response.target_id != target.target_id || !response.configured {
            return Err(RuntimeLauncherError::Contract(
                "configuration initialization response does not match the target".to_owned(),
            ));
        }
        if response.mcp_token.trim().is_empty() {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        Ok(response)
    }

    pub(super) async fn config_reset_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        confirmation: &str,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        validate_config_maintenance_target(target)?;
        if confirmation != DELETE_CONFIRMATION {
            return Err(RuntimeLauncherError::Contract(
                "configuration reset requires its exact confirmation".to_owned(),
            ));
        }
        let arguments = [
            "_desktop",
            "config",
            "reset",
            "--target-id",
            target.target_id.as_str(),
            "--confirmed",
            "--confirmation",
            DELETE_CONFIRMATION,
        ];
        self.run_desktop(locator, &arguments, CONFIG_MAINTENANCE_TIMEOUT)
            .await?;
        // Success is whatever a fresh Go inspection proves, not the exit code.
        let inspected = self.inspect_target(locator).await?;
        if inspected.target_id != target.target_id
            || inspected.configured
            || inspected.state != RuntimeTargetState::Missing
        {
            return Err(RuntimeLauncherError::Contract(
                "configuration reset was not verified by the runtime target".to_owned(),
            ));
        }
        Ok(inspected)
    }
}

#[cfg(test)]
mod config_maintenance_tests {
    use super::*;
    use std::sync::Mutex;

    struct ScriptedRunner {
        calls: Mutex<Vec<Vec<String>>>,
        replies: Mutex<Vec<Vec<u8>>>,
    }

    #[async_trait]
    impl CommandRunner for ScriptedRunner {
        async fn run(
            &self,
            _program: &str,
            args: &[String],
            _deadline: Duration,
        ) -> Result<CommandOutput, RuntimeLauncherError> {
            self.calls.lock().unwrap().push(args.to_vec());
            let mut replies = self.replies.lock().unwrap();
            Ok(CommandOutput {
                stdout: if replies.is_empty() {
                    Vec::new()
                } else {
                    replies.remove(0)
                },
            })
        }
    }

    fn launcher(replies: Vec<Vec<u8>>) -> (CommandRuntimeLauncher, Arc<ScriptedRunner>) {
        let runner = Arc::new(ScriptedRunner {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(replies),
        });
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            wsl_dev: None,
            native_dev: None,
        };
        (launcher, runner)
    }

    fn target(state: RuntimeTargetState, configured: bool) -> RuntimeTarget {
        serde_json::from_value(serde_json::json!({
            "target_id": "target_0123456789abcdef",
            "kind": "native_windows",
            "name": "Windows",
            "platform": "windows",
            "arch": "amd64",
            "protocol_version": VERSION,
            "config_root": "C:/cfg",
            "config_root_id": "target_0123456789abcdef",
            "binary_installed": true,
            "configured": configured,
            "running": false,
            "managed": false,
            "ownership_conflict": false,
            "state": state,
        }))
        .unwrap()
    }

    fn missing_target() -> RuntimeTarget {
        let mut missing = target(RuntimeTargetState::Missing, false);
        missing.running = false;
        missing
    }

    fn locator() -> RuntimeTargetLocator {
        RuntimeTargetLocator::native(RuntimeTargetKind::NativeWindows)
    }

    #[tokio::test]
    async fn config_initialization_keeps_the_token_in_a_zeroizing_buffer_and_uses_fixed_argv() {
        let (launcher, runner) = launcher(vec![serde_json::to_vec(&serde_json::json!({
            "target_id": "target_0123456789abcdef",
            "configured": true,
            "state": "stopped",
            "mcp_token": "mcp_secret_token_value",
            "runtime_sync_pending": false
        }))
        .unwrap()]);
        let stopped = target(RuntimeTargetState::Stopped, true);
        let response = launcher
            .config_initialize_command(&locator(), &stopped, true, REINITIALIZE_CONFIRMATION)
            .await
            .unwrap();
        assert_eq!(response.mcp_token.as_str(), "mcp_secret_token_value");
        let calls = runner.calls.lock().unwrap();
        assert_eq!(
            calls[0],
            [
                "_desktop",
                "config",
                "init",
                "--target-id",
                "target_0123456789abcdef",
                "--confirmed",
                "--force",
                "--confirmation",
                "REINITIALIZE CONFIGURATION"
            ]
        );
    }

    #[tokio::test]
    async fn config_initialization_rejects_unconfirmed_force_running_conflicting_and_mismatched_targets(
    ) {
        let (launcher, runner) = launcher(vec![serde_json::to_vec(&serde_json::json!({
            "target_id": "target_ffffffffffffffff",
            "configured": true,
            "state": "stopped",
            "mcp_token": "tok",
        }))
        .unwrap()]);
        let stopped = target(RuntimeTargetState::Stopped, true);
        assert!(launcher
            .config_initialize_command(&locator(), &stopped, true, "reinitialize")
            .await
            .is_err());
        assert!(launcher
            .config_initialize_command(&locator(), &stopped, false, REINITIALIZE_CONFIRMATION)
            .await
            .is_err());
        let mut running = stopped.clone();
        running.running = true;
        running.state = RuntimeTargetState::Ready;
        assert!(launcher
            .config_initialize_command(&locator(), &running, false, "")
            .await
            .is_err());
        let mut conflict = stopped.clone();
        conflict.ownership_conflict = true;
        assert!(launcher
            .config_initialize_command(&locator(), &conflict, false, "")
            .await
            .is_err());
        let mut missing_binary = stopped.clone();
        missing_binary.binary_installed = false;
        assert!(matches!(
            launcher
                .config_initialize_command(&locator(), &missing_binary, false, "")
                .await,
            Err(RuntimeLauncherError::RuntimeBinaryMissing)
        ));
        assert!(runner.calls.lock().unwrap().is_empty());
        assert!(
            launcher
                .config_initialize_command(&locator(), &stopped, false, "")
                .await
                .is_err(),
            "a response for another target must be rejected"
        );
    }

    #[tokio::test]
    async fn config_reset_requires_the_literal_and_a_verified_missing_target() {
        let (verified_launcher, _) = launcher(vec![
            Vec::new(),
            serde_json::to_vec(&missing_target()).unwrap(),
        ]);
        let (launcher, runner) = launcher(vec![]);
        let stopped = target(RuntimeTargetState::Stopped, true);
        let after = verified_launcher
            .config_reset_command(&locator(), &stopped, DELETE_CONFIRMATION)
            .await;
        assert!(after.is_ok(), "{after:?}");
        assert!(launcher
            .config_reset_command(&locator(), &stopped, "delete configuration")
            .await
            .is_err());
        assert!(runner.calls.lock().unwrap().is_empty());
        // The scripted runner returns empty inspect output, which is not a
        // verified Missing target, so the reset must not be reported as done.
        assert!(launcher
            .config_reset_command(&locator(), &stopped, DELETE_CONFIRMATION)
            .await
            .is_err());
        let calls = runner.calls.lock().unwrap();
        assert_eq!(
            calls[0],
            [
                "_desktop",
                "config",
                "reset",
                "--target-id",
                "target_0123456789abcdef",
                "--confirmed",
                "--confirmation",
                "DELETE CONFIGURATION"
            ]
        );
    }
}
