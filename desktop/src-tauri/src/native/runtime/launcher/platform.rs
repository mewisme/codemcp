//! Native Windows/Unix host identity and platform execution routing.
use super::*;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HostPlatform {
    Windows,
    Linux,
    Macos,
}

impl HostPlatform {
    pub fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            return Self::Windows;
        }
        #[cfg(target_os = "macos")]
        {
            return Self::Macos;
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            Self::Linux
        }
    }

    pub fn native_kind(self) -> RuntimeTargetKind {
        match self {
            Self::Windows => RuntimeTargetKind::NativeWindows,
            Self::Linux | Self::Macos => RuntimeTargetKind::NativeUnix,
        }
    }

    pub fn host_engine(self) -> &'static str {
        match self {
            Self::Windows => "webview2",
            Self::Macos => "wkwebview",
            Self::Linux => "webkitgtk",
        }
    }
}

impl CommandRuntimeLauncher {
    pub(super) async fn run_desktop(
        &self,
        locator: &RuntimeTargetLocator,
        args: &[&str],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError> {
        match locator.kind {
            RuntimeTargetKind::Wsl => self.run_wsl_desktop(locator, args, deadline).await,
            RuntimeTargetKind::NativeWindows | RuntimeTargetKind::NativeUnix => {
                let command_args = args
                    .iter()
                    .map(|value| (*value).to_owned())
                    .collect::<Vec<_>>();
                self.runner
                    .run(&self.native_runtime_program, &command_args, deadline)
                    .await
            }
        }
    }
}
