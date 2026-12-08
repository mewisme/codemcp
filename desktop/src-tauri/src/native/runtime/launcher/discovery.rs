//! Target identity validation shared by native and WSL discovery.
use super::*;

pub(super) fn validate_target(
    locator: &RuntimeTargetLocator,
    target: &RuntimeTarget,
) -> Result<(), RuntimeLauncherError> {
    if (locator.kind == RuntimeTargetKind::Wsl
        && locator
            .distribution
            .as_deref()
            .is_none_or(|distribution| validate_dev_distribution(distribution).is_err()))
        || (locator.kind != RuntimeTargetKind::Wsl && locator.distribution.is_some())
    {
        return Err(RuntimeLauncherError::Contract(
            "runtime target locator is invalid".into(),
        ));
    }
    validate_id("target_id", &target.target_id, "target", 8)
        .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
    if target.config_root_id != target.target_id {
        return Err(RuntimeLauncherError::Contract(
            "runtime target config identity is inconsistent".to_owned(),
        ));
    }
    match locator.kind {
        RuntimeTargetKind::NativeWindows
            if target.kind != RuntimeTargetKind::NativeWindows
                || !target.distribution.is_empty()
                || target.platform != "windows" =>
        {
            return Err(RuntimeLauncherError::Contract(
                "native Windows target identity is inconsistent".to_owned(),
            ));
        }
        RuntimeTargetKind::NativeUnix
            if target.kind != RuntimeTargetKind::NativeUnix
                || !target.distribution.is_empty()
                || (target.platform != "linux" && target.platform != "darwin") =>
        {
            return Err(RuntimeLauncherError::Contract(
                "native Unix target identity is inconsistent".to_owned(),
            ));
        }
        RuntimeTargetKind::Wsl => {
            let expected = locator.distribution.as_deref().unwrap_or_default();
            if target.kind != RuntimeTargetKind::Wsl
                || target.platform != "linux"
                || target.distribution != expected
            {
                return Err(RuntimeLauncherError::Contract(
                    "WSL target identity is inconsistent".to_owned(),
                ));
            }
        }
        _ => {}
    }
    if target.state == RuntimeTargetState::Ready {
        validate_id("runtime_id", &target.runtime_id, "inst", 16)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        validate_id("run_id", &target.run_id, "run", 8)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        target
            .desktop_endpoint()
            .map_err(RuntimeLauncherError::Contract)?;
    }
    Ok(())
}

impl CommandRuntimeLauncher {
    pub(super) async fn inspect_target(
        &self,
        locator: &RuntimeTargetLocator,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        let deadline = if self.native_dev_active(locator.kind)
            || self.wsl_dev.as_ref().is_some_and(|dev| {
                locator.kind == RuntimeTargetKind::Wsl
                    && locator.distribution.as_deref() == Some(dev.distribution.as_str())
            }) {
            WSL_DEV_INSPECT_TIMEOUT
        } else {
            INSPECT_TIMEOUT
        };
        let output = self
            .run_desktop(locator, &["_desktop", "inspect"], deadline)
            .await?;
        let target: RuntimeTarget = serde_json::from_slice(&output.stdout)
            .map_err(|_| RuntimeLauncherError::InvalidOutput)?;
        validate_target(locator, &target)?;
        Ok(target)
    }

    pub(super) async fn discover_targets_command(
        &self,
    ) -> Result<RuntimeDiscovery, RuntimeLauncherError> {
        let native_locator = RuntimeTargetLocator::native(self.platform.native_kind());
        let mut targets = Vec::new();
        let mut issues = Vec::new();
        // A Windows development session is backed by Go in WSL. Reporting an
        // unrelated installed native Windows release would be misleading.
        if self.wsl_dev.is_none() {
            match self.inspect_target(&native_locator).await {
                Ok(target) => targets.push(target),
                Err(error) => issues.push(RuntimeTargetDiscoveryIssue {
                    locator: native_locator,
                    code: if matches!(error, RuntimeLauncherError::RuntimeBinaryMissing) {
                        "runtime_binary_missing"
                    } else {
                        "native_runtime_unavailable"
                    }
                    .to_owned(),
                    retryable: !matches!(error, RuntimeLauncherError::RuntimeBinaryMissing),
                }),
            }
        }

        // Native development is fully Windows-hosted: WSL is not consulted.
        if self.platform == HostPlatform::Windows && self.native_dev.is_none() {
            match self.list_wsl_distributions().await {
                Ok(distributions) => {
                    for distribution in distributions {
                        if self
                            .wsl_dev
                            .as_ref()
                            .is_some_and(|dev| dev.distribution != distribution)
                        {
                            continue;
                        }
                        let locator = RuntimeTargetLocator::wsl(distribution);
                        match self.inspect_target(&locator).await {
                            Ok(target) => targets.push(target),
                            Err(_) => issues.push(RuntimeTargetDiscoveryIssue {
                                locator,
                                code: if self.wsl_dev.is_some() {
                                    "wsl_dev_runtime_unavailable"
                                } else {
                                    "wsl_runtime_unavailable"
                                }
                                .to_owned(),
                                retryable: true,
                            }),
                        }
                    }
                }
                Err(_) => issues.push(RuntimeTargetDiscoveryIssue {
                    locator: RuntimeTargetLocator::wsl(""),
                    code: "wsl_discovery_unavailable".to_owned(),
                    retryable: true,
                }),
            }
        }

        targets.sort_by(|left, right| {
            left.kind
                .cmp(&right.kind)
                .then_with(|| left.distribution.cmp(&right.distribution))
                .then_with(|| left.target_id.cmp(&right.target_id))
        });
        Ok(RuntimeDiscovery { targets, issues })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    struct CannedRunner(Vec<u8>);

    #[async_trait]
    impl CommandRunner for CannedRunner {
        async fn run(
            &self,
            _: &str,
            _: &[String],
            _: Duration,
        ) -> Result<CommandOutput, RuntimeLauncherError> {
            Ok(CommandOutput {
                stdout: self.0.clone(),
            })
        }
    }

    fn missing_native_target() -> RuntimeTarget {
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
            configured: false,
            running: false,
            managed: false,
            ownership_conflict: false,
            state: RuntimeTargetState::Missing,
            runtime_id: String::new(),
            run_id: String::new(),
            endpoints: Vec::new(),
            services: Vec::new(),
            lifecycle_operations: Vec::new(),
            readiness: Vec::new(),
            diagnostics: Vec::new(),
        }
    }

    async fn inspect(reply: Vec<u8>) -> Result<RuntimeTarget, RuntimeLauncherError> {
        CommandRuntimeLauncher {
            runner: Arc::new(CannedRunner(reply)),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".into(),
            wsl_program: "wsl.exe".into(),
            wsl_runtime_program: "cm".into(),
            wsl_dev: None,
            native_dev: None,
        }
        .inspect_target(&RuntimeTargetLocator::native(
            RuntimeTargetKind::NativeWindows,
        ))
        .await
    }

    #[tokio::test]
    async fn inspection_reports_missing_and_stopped_targets_and_rejects_invalid_identity() {
        let missing = missing_native_target();
        let observed = inspect(serde_json::to_vec(&missing).unwrap())
            .await
            .unwrap();
        assert_eq!(observed.state, RuntimeTargetState::Missing);

        let mut stopped = missing.clone();
        stopped.state = RuntimeTargetState::Stopped;
        stopped.configured = true;
        assert_eq!(
            inspect(serde_json::to_vec(&stopped).unwrap())
                .await
                .unwrap()
                .state,
            RuntimeTargetState::Stopped
        );

        let mut foreign_config = missing.clone();
        foreign_config.config_root_id = "target_fedcba9876543210".to_owned();
        let mut wrong_platform = missing.clone();
        wrong_platform.platform = "linux".to_owned();
        let mut wrong_kind = missing.clone();
        wrong_kind.kind = RuntimeTargetKind::NativeUnix;
        let mut ready_without_run = missing.clone();
        ready_without_run.state = RuntimeTargetState::Ready;
        ready_without_run.running = true;
        for invalid in [
            foreign_config,
            wrong_platform,
            wrong_kind,
            ready_without_run,
        ] {
            assert!(matches!(
                inspect(serde_json::to_vec(&invalid).unwrap()).await,
                Err(RuntimeLauncherError::Contract(_))
            ));
        }
        assert!(matches!(
            inspect(b"not json".to_vec()).await,
            Err(RuntimeLauncherError::InvalidOutput)
        ));
    }
}
