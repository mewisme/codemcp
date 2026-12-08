use std::{env, process::Stdio, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{de::DeserializeOwned, Deserialize};
use thiserror::Error;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};

use crate::protocol::{
    validate_id, BootstrapProvider, BootstrapSpec, ClientError, HostCapabilities, Secret, VERSION,
};

mod adapter;
mod bootstrap;
mod dev_restart;
mod discovery;
mod lifecycle;
mod native_dev;
mod platform;
mod process;
mod setup;
mod wsl;

pub(crate) use bootstrap::{BootstrapMaterial, TargetBootstrapProvider};
pub(crate) use dev_restart::{DevRestartExecutor, DevRestartStep};
pub(crate) use lifecycle::{ConfigInitializationResponse, RuntimeLifecycleAction};
use native_dev::NativeDevRuntime;
pub(crate) use native_dev::{validate_native_source_dir, verify_native_source_dir};
pub(crate) use platform::HostPlatform;
pub(crate) use process::{CommandOutput, CommandRunner, RuntimeLauncherError, TokioCommandRunner};
pub(crate) use wsl::validate_distribution as validate_dev_distribution;
use wsl::WslDevRuntime;
#[cfg(test)]
use wsl::{decode_wsl_distributions, validate_distribution};

use super::model::{
    RuntimeDiscovery, RuntimeTarget, RuntimeTargetDiscoveryIssue, RuntimeTargetKind,
    RuntimeTargetLocator, RuntimeTargetState, SetupExecutionResponse, SetupInventoryResponse,
    SetupVerificationResponse,
};

// Time budgets retained as a single contract across platform adapters.
const INSPECT_TIMEOUT: Duration = Duration::from_secs(20);
const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(30);
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(5);
const SETUP_INSPECT_TIMEOUT: Duration = Duration::from_secs(30);
const SETUP_EXECUTE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SETUP_VERIFY_TIMEOUT: Duration = Duration::from_secs(30);
const CONFIG_MAINTENANCE_TIMEOUT: Duration = Duration::from_secs(60);
const WSL_LIST_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_DEV_INSPECT_TIMEOUT: Duration = Duration::from_secs(90);
const DEFAULT_ATTACH_TIMEOUT: Duration = Duration::from_secs(10);
const WSL_DEV_ATTACH_TIMEOUT: Duration = Duration::from_secs(195);
const MAX_WSL_DISTRIBUTIONS: usize = 128;

#[async_trait]
pub(crate) trait RuntimeLauncher: Send + Sync {
    fn attachment_timeout(&self, _locator: &RuntimeTargetLocator) -> Duration {
        DEFAULT_ATTACH_TIMEOUT
    }

    async fn discover(&self) -> Result<RuntimeDiscovery, RuntimeLauncherError>;
    async fn inspect(
        &self,
        locator: &RuntimeTargetLocator,
    ) -> Result<RuntimeTarget, RuntimeLauncherError>;
    async fn lifecycle(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        action: RuntimeLifecycleAction,
    ) -> Result<RuntimeTarget, RuntimeLauncherError>;
    /// Canonical `config.init` through the fixed hidden Go adapter.
    async fn config_initialize(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        force: bool,
        confirmation: &str,
    ) -> Result<ConfigInitializationResponse, RuntimeLauncherError>;
    /// Canonical `config.uninit`; success is a freshly inspected Missing target.
    async fn config_reset(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        confirmation: &str,
    ) -> Result<RuntimeTarget, RuntimeLauncherError>;
    async fn bootstrap(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<BootstrapMaterial, RuntimeLauncherError>;
    async fn setup_inspect(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<SetupInventoryResponse, RuntimeLauncherError>;
    async fn setup_execute(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupExecutionResponse, RuntimeLauncherError>;
    async fn setup_verify(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupVerificationResponse, RuntimeLauncherError>;
}

pub(crate) struct CommandRuntimeLauncher {
    runner: Arc<dyn CommandRunner>,
    platform: HostPlatform,
    native_runtime_program: String,
    wsl_program: String,
    wsl_runtime_program: String,
    wsl_dev: Option<WslDevRuntime>,
    native_dev: Option<NativeDevRuntime>,
}

impl std::fmt::Debug for CommandRuntimeLauncher {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CommandRuntimeLauncher")
            .field("platform", &self.platform)
            .finish_non_exhaustive()
    }
}

impl CommandRuntimeLauncher {
    pub(crate) fn with_dev_source(mut self, distribution: String, source_dir: String) -> Self {
        self.wsl_dev = Some(WslDevRuntime {
            distribution,
            source_dir,
        });
        self
    }
    pub(crate) fn with_native_dev_source(mut self, source_dir: std::path::PathBuf) -> Self {
        self.native_dev = Some(NativeDevRuntime { source_dir });
        self
    }
    pub fn production() -> Self {
        Self {
            runner: Arc::new(TokioCommandRunner),
            platform: HostPlatform::current(),
            native_runtime_program: env::var("CODEMCP_DESKTOP_RUNTIME_BINARY")
                .unwrap_or_else(|_| "cm".to_owned()),
            wsl_program: env::var("CODEMCP_DESKTOP_WSL_BINARY")
                .unwrap_or_else(|_| "wsl.exe".to_owned()),
            wsl_runtime_program: env::var("CODEMCP_DESKTOP_WSL_RUNTIME_BINARY")
                .unwrap_or_else(|_| "cm".to_owned()),
            wsl_dev: match (
                env::var("CODEMCP_DESKTOP_WSL_DEV_DISTRIBUTION"),
                env::var("CODEMCP_DESKTOP_WSL_DEV_ROOT"),
            ) {
                (Ok(distribution), Ok(source_dir))
                    if !distribution.is_empty()
                        && source_dir.starts_with('/')
                        && !source_dir.chars().any(char::is_control) =>
                {
                    Some(WslDevRuntime {
                        distribution,
                        source_dir,
                    })
                }
                _ => None,
            },
            native_dev: env::var("CODEMCP_DESKTOP_NATIVE_DEV_ROOT")
                .ok()
                .and_then(|value| validate_native_source_dir(&value).ok())
                .map(|source_dir| NativeDevRuntime { source_dir }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn setup_inventory_accepts_nil_go_slices_as_empty_collections() {
        let payload = serde_json::json!({
            "target_id": "target_0123456789abcdef",
            "target_kind": "wsl",
            "platform": "linux",
            "arch": "amd64",
            "distribution": "Ubuntu-24.04",
            "config_root_id": "target_0123456789abcdef",
            "steps": [{
                "id": "integration.rtk",
                "title": "RTK",
                "importance": "recommended",
                "state": "needs_action",
                "configured": false,
                "ready": false,
                "existing": false,
                "prerequisites": null,
                "actions": null,
                "retryable": true,
                "idempotent": true,
                "requires_user_interaction": false,
                "components": null,
                "diagnostics": null
            }],
            "settings": []
        });
        let result: SetupInventoryResponse = serde_json::from_value(payload).unwrap();
        assert_eq!(result.steps.len(), 1);
        assert!(result.steps[0].prerequisites.is_empty());
        assert!(result.steps[0].actions.is_empty());
        assert!(result.steps[0].components.is_empty());
        assert!(result.steps[0].diagnostics.is_empty());
    }

    #[derive(Default)]
    struct RecordingRunner(Mutex<Vec<(String, Vec<String>)>>);

    #[async_trait]
    impl CommandRunner for RecordingRunner {
        async fn run(
            &self,
            program: &str,
            args: &[String],
            _: Duration,
        ) -> Result<CommandOutput, RuntimeLauncherError> {
            self.0
                .lock()
                .unwrap()
                .push((program.to_owned(), args.to_vec()));
            Ok(CommandOutput { stdout: Vec::new() })
        }
    }

    #[test]
    fn cold_wsl_development_bootstrap_gets_its_own_attachment_budget() {
        let mut launcher = CommandRuntimeLauncher {
            runner: Arc::new(RecordingRunner::default()),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            native_dev: None,
            wsl_dev: None,
        };
        let wsl = RuntimeTargetLocator::wsl("Ubuntu-24.04");
        assert_eq!(launcher.attachment_timeout(&wsl), DEFAULT_ATTACH_TIMEOUT);

        launcher.wsl_dev = Some(WslDevRuntime {
            distribution: "Ubuntu-24.04".to_owned(),
            source_dir: "/home/mew/projects/mcp/chatgpt-mcp".to_owned(),
        });
        assert_eq!(launcher.attachment_timeout(&wsl), WSL_DEV_ATTACH_TIMEOUT);
        assert!(WSL_DEV_ATTACH_TIMEOUT > WSL_DEV_INSPECT_TIMEOUT * 2);
        assert_eq!(
            launcher.attachment_timeout(&RuntimeTargetLocator::wsl("Other")),
            DEFAULT_ATTACH_TIMEOUT
        );
        assert_eq!(
            launcher.attachment_timeout(&RuntimeTargetLocator::native(
                RuntimeTargetKind::NativeWindows
            )),
            DEFAULT_ATTACH_TIMEOUT
        );
    }

    #[tokio::test]
    async fn wsl_development_reuses_a_source_scoped_compiled_cli() {
        let runner = Arc::new(RecordingRunner::default());
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            native_dev: None,
            wsl_dev: Some(WslDevRuntime {
                distribution: "Ubuntu-24.04".to_owned(),
                source_dir: "/home/example/codemcp".to_owned(),
            }),
        };
        let locator = RuntimeTargetLocator::wsl("Ubuntu-24.04");
        launcher
            .run_desktop(&locator, &["_desktop", "inspect"], INSPECT_TIMEOUT)
            .await
            .unwrap();
        launcher
            .run_desktop(&locator, &["_desktop", "bootstrap"], BOOTSTRAP_TIMEOUT)
            .await
            .unwrap();

        let calls = runner.0.lock().unwrap();
        assert_eq!(calls.len(), 2);
        for (program, args) in calls.iter() {
            assert_eq!(program, "wsl.exe");
            assert!(args.iter().any(|arg| arg.contains("flock -x 9")));
            assert!(args.iter().any(|arg| arg.contains("go build -o")));
            assert!(!args.iter().any(|arg| arg.contains("go run .")));
            assert_eq!(args[7], "/home/example/codemcp");
        }
        assert_eq!(calls[0].1.last().map(String::as_str), Some("inspect"));
        assert_eq!(calls[1].1.last().map(String::as_str), Some("bootstrap"));
    }

    #[tokio::test]
    async fn wsl_runtime_resolution_preserves_argument_boundaries() {
        let runner = Arc::new(RecordingRunner::default());
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            native_dev: None,
            wsl_dev: None,
        };
        launcher
            .run_desktop(
                &RuntimeTargetLocator::wsl("Ubuntu-24.04"),
                &["_desktop", "inspect", "value with spaces"],
                INSPECT_TIMEOUT,
            )
            .await
            .unwrap();
        let recorded = runner.0.lock().unwrap();
        let (program, args) = &recorded[0];
        assert_eq!(program, "wsl.exe");
        assert_eq!(
            &args[..5],
            ["--distribution", "Ubuntu-24.04", "--exec", "/bin/sh", "-lc"]
        );
        assert!(args[5].contains("exec \"$0\" \"$@\""));
        assert_eq!(
            &args[6..],
            ["cm", "_desktop", "inspect", "value with spaces"]
        );
    }

    #[tokio::test]
    async fn dev_mode_uses_cached_binary_from_exact_source_directory_without_release_binary() {
        let runner = Arc::new(RecordingRunner::default());
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "/home/mew/.local/bin/cm".to_owned(),
            native_dev: None,
            wsl_dev: Some(WslDevRuntime {
                distribution: "Ubuntu-24.04".to_owned(),
                source_dir: "/home/mew/projects/mcp/chatgpt-mcp".to_owned(),
            }),
        };
        launcher
            .run_desktop(
                &RuntimeTargetLocator::wsl("Ubuntu-24.04"),
                &["_desktop", "inspect", "value with spaces"],
                INSPECT_TIMEOUT,
            )
            .await
            .unwrap();
        launcher
            .run_desktop(
                &RuntimeTargetLocator::wsl("docker-desktop"),
                &["_desktop", "inspect"],
                INSPECT_TIMEOUT,
            )
            .await
            .unwrap();
        let calls = runner.0.lock().unwrap();
        let (program, dev_args) = &calls[0];
        assert_eq!(program, "wsl.exe");
        assert_eq!(
            &dev_args[..5],
            &["--distribution", "Ubuntu-24.04", "--exec", "/bin/sh", "-lc"]
        );
        assert!(dev_args[5].contains("go build -o"));
        assert!(dev_args[5].contains("flock -x 9"));
        assert!(dev_args[5].contains("exec \"$binary\" \"$@\""));
        assert_eq!(
            &dev_args[6..],
            &[
                "codemcp-dev",
                "/home/mew/projects/mcp/chatgpt-mcp",
                "_desktop",
                "inspect",
                "value with spaces"
            ]
        );
        assert!(!dev_args.iter().any(|arg| arg.contains(".local/bin/cm")));
        let release_args = &calls[1].1;
        assert_eq!(
            &release_args[6..],
            &["/home/mew/.local/bin/cm", "_desktop", "inspect"]
        );
    }

    #[test]
    fn wsl_distribution_decoder_accepts_utf16le_and_deduplicates() {
        let source = "Ubuntu\r\nDebian\r\nUbuntu\r\n";
        let mut bytes = vec![0xff, 0xfe];
        for unit in source.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_wsl_distributions(&bytes).unwrap(),
            vec!["Debian".to_owned(), "Ubuntu".to_owned()]
        );
    }

    #[test]
    fn wsl_distribution_validation_rejects_control_characters() {
        assert!(validate_distribution("Ubuntu\nInjected").is_err());
    }

    #[tokio::test]
    async fn native_windows_and_unix_execute_argv_without_shell_interpolation() {
        let runner = Arc::new(RecordingRunner::default());
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "C:\\Program Files\\CodeMCP\\cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            native_dev: None,
            wsl_dev: None,
        };
        for kind in [
            RuntimeTargetKind::NativeWindows,
            RuntimeTargetKind::NativeUnix,
        ] {
            launcher
                .run_desktop(
                    &RuntimeTargetLocator::native(kind),
                    &[
                        "_desktop",
                        "setup",
                        "inspect",
                        "arg with spaces; \"quoted\"",
                    ],
                    INSPECT_TIMEOUT,
                )
                .await
                .unwrap();
        }
        let calls = runner.0.lock().unwrap();
        assert_eq!(calls.len(), 2);
        for (program, argv) in calls.iter() {
            assert_eq!(program, "C:\\Program Files\\CodeMCP\\cm.exe");
            assert_eq!(
                argv,
                &[
                    "_desktop",
                    "setup",
                    "inspect",
                    "arg with spaces; \"quoted\""
                ]
            );
        }
    }

    #[tokio::test]
    async fn wsl_dev_source_paths_remain_positional_and_cache_is_owner_only() {
        let runner = Arc::new(RecordingRunner::default());
        let source = "/home/codemcp/src dir;touch /tmp/unwanted";
        let launcher = CommandRuntimeLauncher {
            runner: runner.clone(),
            platform: HostPlatform::Windows,
            native_runtime_program: "cm.exe".to_owned(),
            wsl_program: "wsl.exe".to_owned(),
            wsl_runtime_program: "cm".to_owned(),
            native_dev: None,
            wsl_dev: Some(WslDevRuntime {
                distribution: "Ubuntu-24.04".to_owned(),
                source_dir: source.to_owned(),
            }),
        };
        launcher
            .run_desktop(
                &RuntimeTargetLocator::wsl("Ubuntu-24.04"),
                &["_desktop", "inspect", "value; echo injected"],
                INSPECT_TIMEOUT,
            )
            .await
            .unwrap();
        let calls = runner.0.lock().unwrap();
        let args = &calls[0].1;
        assert_eq!(args[7], source);
        assert_eq!(args.last().unwrap(), "value; echo injected");
        assert!(!args[5].contains(source));
        assert!(args[5].contains("umask 077"));
        assert!(args[5].contains("flock -x 9"));
        assert!(args[5].contains("exec \"$binary\" \"$@\""));
        assert!(!args[5].contains("eval "));
    }
}
