//! RuntimeLauncher facade: route Go-owned operations into specialized adapters.
use super::*;

#[async_trait]
impl RuntimeLauncher for CommandRuntimeLauncher {
    fn attachment_timeout(&self, locator: &RuntimeTargetLocator) -> Duration {
        if self.native_dev_active(locator.kind)
            || self.wsl_dev.as_ref().is_some_and(|dev| {
                locator.kind == RuntimeTargetKind::Wsl
                    && locator.distribution.as_deref() == Some(dev.distribution.as_str())
            })
        {
            WSL_DEV_ATTACH_TIMEOUT
        } else {
            DEFAULT_ATTACH_TIMEOUT
        }
    }

    async fn discover(&self) -> Result<RuntimeDiscovery, RuntimeLauncherError> {
        self.discover_targets_command().await
    }

    async fn inspect(
        &self,
        locator: &RuntimeTargetLocator,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        self.inspect_target(locator).await
    }

    async fn lifecycle(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        action: RuntimeLifecycleAction,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        self.lifecycle_command(locator, target, action).await
    }

    async fn config_initialize(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        force: bool,
        confirmation: &str,
    ) -> Result<ConfigInitializationResponse, RuntimeLauncherError> {
        self.config_initialize_command(locator, target, force, confirmation)
            .await
    }

    async fn config_reset(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        confirmation: &str,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        self.config_reset_command(locator, target, confirmation)
            .await
    }

    async fn bootstrap(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<BootstrapMaterial, RuntimeLauncherError> {
        self.bootstrap_command(locator, target).await
    }

    async fn setup_inspect(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<SetupInventoryResponse, RuntimeLauncherError> {
        self.setup_inspect_command(locator, target).await
    }

    async fn setup_execute(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupExecutionResponse, RuntimeLauncherError> {
        self.setup_execute_command(locator, target, step_id).await
    }

    async fn setup_verify(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupVerificationResponse, RuntimeLauncherError> {
        self.setup_verify_command(locator, target, step_id).await
    }
}
