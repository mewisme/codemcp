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
