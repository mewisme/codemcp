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
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::Macos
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
        match (self.platform, locator.kind) {
            (HostPlatform::Windows, RuntimeTargetKind::NativeWindows)
            | (HostPlatform::Windows, RuntimeTargetKind::Wsl)
            | (HostPlatform::Linux | HostPlatform::Macos, RuntimeTargetKind::NativeUnix) => {}
            _ => {
                return Err(RuntimeLauncherError::Contract(
                    "runtime locator is not supported on this host".to_owned(),
                ));
            }
        }
        if locator.kind != RuntimeTargetKind::Wsl && locator.distribution.is_some() {
            return Err(RuntimeLauncherError::Contract(
                "native runtime locator must not specify a WSL distribution".to_owned(),
            ));
        }
        match locator.kind {
            RuntimeTargetKind::Wsl => self.run_wsl_desktop(locator, args, deadline).await,
            RuntimeTargetKind::NativeWindows | RuntimeTargetKind::NativeUnix => {
                let command_args = args
                    .iter()
                    .map(|value| (*value).to_owned())
                    .collect::<Vec<_>>();
                if self.native_dev_active(locator.kind) {
                    let program = self.native_dev_binary(false).await?;
                    return self
                        .runner
                        .run(&program.to_string_lossy(), &command_args, deadline)
                        .await;
                }
                self.runner
                    .run(&self.native_runtime_program, &command_args, deadline)
                    .await
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct NoProcessRunner(Mutex<usize>);

    #[async_trait]
    impl CommandRunner for NoProcessRunner {
        async fn run(
            &self,
            _: &str,
            _: &[String],
            _: Duration,
        ) -> Result<CommandOutput, RuntimeLauncherError> {
            *self.0.lock().unwrap() += 1;
            Ok(CommandOutput { stdout: Vec::new() })
        }
    }

    #[tokio::test]
    async fn unsupported_and_malformed_host_targets_never_execute() {
        for (platform, locator) in [
            (HostPlatform::Linux, RuntimeTargetLocator::wsl("Ubuntu")),
            (
                HostPlatform::Windows,
                RuntimeTargetLocator::native(RuntimeTargetKind::NativeUnix),
            ),
            (
                HostPlatform::Macos,
                RuntimeTargetLocator::native(RuntimeTargetKind::NativeWindows),
            ),
            (
                HostPlatform::Windows,
                RuntimeTargetLocator {
                    kind: RuntimeTargetKind::NativeWindows,
                    distribution: Some("Ubuntu".into()),
                },
            ),
        ] {
            let runner = Arc::new(NoProcessRunner::default());
            let launcher = CommandRuntimeLauncher {
                runner: runner.clone(),
                platform,
                native_runtime_program: "cm".into(),
                wsl_program: "wsl.exe".into(),
                wsl_runtime_program: "cm".into(),
                wsl_dev: None,
                native_dev: None,
            };
            assert!(matches!(
                launcher
                    .run_desktop(&locator, &["_desktop", "inspect"], INSPECT_TIMEOUT)
                    .await,
                Err(RuntimeLauncherError::Contract(_))
            ));
            assert_eq!(*runner.0.lock().unwrap(), 0);
        }
    }
}
