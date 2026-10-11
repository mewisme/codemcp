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

use super::model::{
    RuntimeDiscovery, RuntimeTarget, RuntimeTargetDiscoveryIssue, RuntimeTargetKind,
    RuntimeTargetLocator, RuntimeTargetState, SetupExecutionResponse, SetupInventoryResponse,
    SetupVerificationResponse,
};

// Native setup catalog is metadata-rich; keep the command output bounded
// independently from the Desktop framed protocol's smaller payload limit.
const COMMAND_STDOUT_LIMIT: usize = 512 * 1024;
const COMMAND_STDERR_LIMIT: usize = 16 * 1024;
const INSPECT_TIMEOUT: Duration = Duration::from_secs(20);
const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(30);
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(5);
const SETUP_INSPECT_TIMEOUT: Duration = Duration::from_secs(30);
const SETUP_EXECUTE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SETUP_VERIFY_TIMEOUT: Duration = Duration::from_secs(30);
const WSL_LIST_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_DEV_INSPECT_TIMEOUT: Duration = Duration::from_secs(90);
const DEFAULT_ATTACH_TIMEOUT: Duration = Duration::from_secs(10);
// A cold WSL development build can consume the full inspect budget twice:
// once to inspect, then again to mint a fresh bootstrap ticket.
const WSL_DEV_ATTACH_TIMEOUT: Duration = Duration::from_secs(195);
const MAX_WSL_DISTRIBUTIONS: usize = 128;

// Build the development CLI at most once per source revision, not on every
// inspect/bootstrap. A source-scoped cache and flock protect concurrent
// Desktop inventory and attachment requests from racing Go compilation.
// The source directory and CLI arguments are always positional parameters.
const WSL_DEV_CACHED_COMMAND: &str = r#"
PATH="$HOME/go/bin:/usr/local/go/bin:$PATH"; export PATH
source_dir="$1"; shift
cd "$source_dir" || exit 1
umask 077
hash=$(printf %s "$source_dir" | sha256sum) || exit 1
hash=${hash%% *}
cache_dir="$HOME/.cache/codemcp/desktop-dev/$hash"
mkdir -p "$cache_dir" || exit 1
exec 9>"$cache_dir/.lock" || exit 1
flock -x 9 || exit 1
binary="$cache_dir/codemcp"
if [ ! -x "$binary" ] || find "$source_dir" \( -name .git -o -name node_modules -o -name target -o -name dist -o -name .cm \) -prune -o -type f \( -name '*.go' -o -name go.mod -o -name go.sum -o -name go.work -o -name go.work.sum \) -newer "$binary" -print -quit | grep -q .; then
  tmp="$cache_dir/codemcp-$$"
  trap 'rm -f "$tmp"' EXIT
  go build -o "$tmp" . || exit 1
  mv -f "$tmp" "$binary" || exit 1
  trap - EXIT
fi
flock -u 9
exec "$binary" "$@"
"#;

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

#[derive(Debug, Error)]
pub(crate) enum RuntimeLauncherError {
    #[error("runtime command could not be started")]
    CommandStart,
    #[error("runtime command exceeded its time limit")]
    CommandTimeout,
    #[error("runtime command output exceeded its bounded limit")]
    OutputTooLarge,
    #[error("runtime command failed")]
    CommandFailed,
    #[error("runtime command returned invalid structured output")]
    InvalidOutput,
    #[error("{0}")]
    Contract(String),
}

pub(crate) struct CommandOutput {
    pub stdout: Vec<u8>,
}

#[async_trait]
pub(crate) trait CommandRunner: Send + Sync {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError>;
}

#[derive(Debug, Default)]
pub(crate) struct TokioCommandRunner;

#[async_trait]
impl CommandRunner for TokioCommandRunner {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|_| RuntimeLauncherError::CommandStart)?;
        let stdout = child
            .stdout
            .take()
            .ok_or(RuntimeLauncherError::CommandStart)?;
        let stderr = child
            .stderr
            .take()
            .ok_or(RuntimeLauncherError::CommandStart)?;

        let execution = async move {
            let (stdout, stderr, status) = tokio::join!(
                read_bounded(stdout, COMMAND_STDOUT_LIMIT),
                read_bounded(stderr, COMMAND_STDERR_LIMIT),
                child.wait()
            );
            let stdout = stdout?;
            let _stderr = stderr?;
            let status = status.map_err(|_| RuntimeLauncherError::CommandFailed)?;
            if !status.success() {
                return Err(RuntimeLauncherError::CommandFailed);
            }
            Ok(CommandOutput { stdout })
        };

        timeout(deadline, execution)
            .await
            .map_err(|_| RuntimeLauncherError::CommandTimeout)?
    }
}

async fn read_bounded(
    reader: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<Vec<u8>, RuntimeLauncherError> {
    let mut bytes = Vec::with_capacity(limit.min(8192));
    reader
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| RuntimeLauncherError::CommandFailed)?;
    if bytes.len() > limit {
        return Err(RuntimeLauncherError::OutputTooLarge);
    }
    Ok(bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeLifecycleAction {
    Up,
    Down,
    Restart,
}

impl RuntimeLifecycleAction {
    fn argument(self) -> &'static str {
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

#[derive(Debug, Clone)]
pub(crate) struct BootstrapMaterial {
    pub target_id: String,
    pub runtime_id: String,
    pub run_id: String,
    pub ticket: Secret,
}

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
}

// Development mode executes from the Go source tree. It does not depend on
// or modify a separately installed CodeMCP release binary.
#[derive(Debug, Clone)]
struct WslDevRuntime {
    distribution: String,
    source_dir: String,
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
        }
    }

    async fn inspect_target(
        &self,
        locator: &RuntimeTargetLocator,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        let deadline = if self.wsl_dev.as_ref().is_some_and(|dev| {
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

    async fn list_wsl_distributions(&self) -> Result<Vec<String>, RuntimeLauncherError> {
        let args = vec!["--list".to_owned(), "--quiet".to_owned()];
        let output = self
            .runner
            .run(&self.wsl_program, &args, WSL_LIST_TIMEOUT)
            .await?;
        decode_wsl_distributions(&output.stdout)
    }

    async fn run_desktop(
        &self,
        locator: &RuntimeTargetLocator,
        args: &[&str],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError> {
        match locator.kind {
            RuntimeTargetKind::Wsl => {
                let distribution = locator.distribution.as_deref().ok_or_else(|| {
                    RuntimeLauncherError::Contract("WSL distribution is required".to_owned())
                })?;
                validate_distribution(distribution)?;
                let mut command_args = vec![
                    "--distribution".to_owned(),
                    distribution.to_owned(),
                    "--exec".to_owned(),
                    "/bin/sh".to_owned(),
                    "-lc".to_owned(),
                ];
                if let Some(dev) = self
                    .wsl_dev
                    .as_ref()
                    .filter(|dev| dev.distribution == distribution)
                {
                    // Use a fixed shell program and argv-positioned source
                    // path. Never interpolate developer paths into shell code.
                    command_args.extend([
                        WSL_DEV_CACHED_COMMAND.to_owned(),
                        "codemcp-dev".to_owned(),
                        dev.source_dir.clone(),
                    ]);
                } else {
                    command_args.extend([
                        "PATH=\"$HOME/.local/bin:$HOME/go/bin:$PATH\"; export PATH; exec \"$0\" \"$@\"".to_owned(),
                        self.wsl_runtime_program.clone(),
                    ]);
                }
                command_args.extend(args.iter().map(|value| (*value).to_owned()));
                self.runner
                    .run(
                        &self.wsl_program,
                        &command_args,
                        if self
                            .wsl_dev
                            .as_ref()
                            .is_some_and(|dev| dev.distribution == distribution)
                        {
                            deadline.max(WSL_DEV_INSPECT_TIMEOUT)
                        } else {
                            deadline
                        },
                    )
                    .await
            }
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

    async fn run_setup<T: DeserializeOwned>(
        &self,
        locator: &RuntimeTargetLocator,
        args: &[&str],
        deadline: Duration,
    ) -> Result<T, RuntimeLauncherError> {
        let output = self.run_desktop(locator, args, deadline).await?;
        let response: T = serde_json::from_slice(&output.stdout)
            .map_err(|_| RuntimeLauncherError::InvalidOutput)?;
        Ok(response)
    }
}

#[async_trait]
impl RuntimeLauncher for CommandRuntimeLauncher {
    fn attachment_timeout(&self, locator: &RuntimeTargetLocator) -> Duration {
        if self.wsl_dev.as_ref().is_some_and(|dev| {
            locator.kind == RuntimeTargetKind::Wsl
                && locator.distribution.as_deref() == Some(dev.distribution.as_str())
        }) {
            WSL_DEV_ATTACH_TIMEOUT
        } else {
            DEFAULT_ATTACH_TIMEOUT
        }
    }

    async fn discover(&self) -> Result<RuntimeDiscovery, RuntimeLauncherError> {
        let native_locator = RuntimeTargetLocator::native(self.platform.native_kind());
        let mut targets = Vec::new();
        let mut issues = Vec::new();
        // A Windows development session is backed by Go in WSL. Reporting an
        // unrelated installed native Windows release would be misleading.
        if self.wsl_dev.is_none() {
            match self.inspect_target(&native_locator).await {
                Ok(target) => targets.push(target),
                Err(_) => issues.push(RuntimeTargetDiscoveryIssue {
                    locator: native_locator,
                    code: "native_runtime_unavailable".to_owned(),
                    retryable: true,
                }),
            }
        }

        if self.platform == HostPlatform::Windows {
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

    async fn bootstrap(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<BootstrapMaterial, RuntimeLauncherError> {
        let output = self
            .run_desktop(
                locator,
                &[
                    "_desktop",
                    "bootstrap",
                    "--target-id",
                    target.target_id.as_str(),
                ],
                BOOTSTRAP_TIMEOUT,
            )
            .await?;
        #[derive(Deserialize)]
        struct BootstrapEnvelope {
            target_id: String,
            runtime_id: String,
            run_id: String,
            ticket: String,
            expires_at: String,
        }
        let response: BootstrapEnvelope = serde_json::from_slice(&output.stdout)
            .map_err(|_| RuntimeLauncherError::InvalidOutput)?;
        if response.target_id != target.target_id
            || response.runtime_id != target.runtime_id
            || response.run_id != target.run_id
            || response.expires_at.trim().is_empty()
        {
            return Err(RuntimeLauncherError::Contract(
                "runtime bootstrap identity changed".to_owned(),
            ));
        }
        validate_id("target_id", &response.target_id, "target", 8)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        validate_id("runtime_id", &response.runtime_id, "inst", 16)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        validate_id("run_id", &response.run_id, "run", 8)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        let ticket = Secret::new(response.ticket)
            .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
        Ok(BootstrapMaterial {
            target_id: response.target_id,
            runtime_id: response.runtime_id,
            run_id: response.run_id,
            ticket,
        })
    }

    async fn setup_inspect(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<SetupInventoryResponse, RuntimeLauncherError> {
        let response: SetupInventoryResponse = self
            .run_setup(
                locator,
                &["_desktop", "setup", "inspect"],
                SETUP_INSPECT_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }

    async fn setup_execute(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupExecutionResponse, RuntimeLauncherError> {
        validate_setup_step_id(step_id)?;
        let response: SetupExecutionResponse = self
            .run_setup(
                locator,
                &[
                    "_desktop",
                    "setup",
                    "execute",
                    "--target-id",
                    target.target_id.as_str(),
                    "--step-id",
                    step_id,
                ],
                SETUP_EXECUTE_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }

    async fn setup_verify(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupVerificationResponse, RuntimeLauncherError> {
        validate_setup_step_id(step_id)?;
        let response: SetupVerificationResponse = self
            .run_setup(
                locator,
                &[
                    "_desktop",
                    "setup",
                    "verify",
                    "--target-id",
                    target.target_id.as_str(),
                    "--step-id",
                    step_id,
                ],
                SETUP_VERIFY_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }
}

fn validate_setup_response_target(
    target_id: &str,
    expected: &RuntimeTarget,
) -> Result<(), RuntimeLauncherError> {
    if target_id != expected.target_id {
        return Err(RuntimeLauncherError::Contract(
            "setup response target identity changed".to_owned(),
        ));
    }
    Ok(())
}

fn validate_setup_step_id(step_id: &str) -> Result<(), RuntimeLauncherError> {
    if step_id != step_id.trim()
        || step_id.is_empty()
        || step_id.len() > 128
        || !step_id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-')
        })
    {
        return Err(RuntimeLauncherError::Contract(
            "setup step identity is invalid".to_owned(),
        ));
    }
    Ok(())
}

pub(crate) struct TargetBootstrapProvider {
    launcher: Arc<dyn RuntimeLauncher>,
    locator: RuntimeTargetLocator,
    expected_target_id: String,
    host: Arc<dyn Fn() -> HostCapabilities + Send + Sync>,
}

impl TargetBootstrapProvider {
    pub fn new(
        launcher: Arc<dyn RuntimeLauncher>,
        locator: RuntimeTargetLocator,
        expected_target_id: String,
        host: Arc<dyn Fn() -> HostCapabilities + Send + Sync>,
    ) -> Self {
        Self {
            launcher,
            locator,
            expected_target_id,
            host,
        }
    }
}

#[async_trait]
impl BootstrapProvider for TargetBootstrapProvider {
    async fn bootstrap(&self) -> Result<BootstrapSpec, ClientError> {
        let target = self
            .launcher
            .inspect(&self.locator)
            .await
            .map_err(|error| ClientError::Transport(error.to_string()))?;
        if target.target_id != self.expected_target_id {
            return Err(ClientError::Protocol(
                "selected runtime target identity changed".to_owned(),
            ));
        }
        if target.state != RuntimeTargetState::Ready
            || target.protocol_version != VERSION
            || !target.running
        {
            return Err(ClientError::Disconnected);
        }
        let endpoint = target.desktop_endpoint().map_err(ClientError::Protocol)?;
        let bootstrap = self
            .launcher
            .bootstrap(&self.locator, &target)
            .await
            .map_err(|error| ClientError::Transport(error.to_string()))?;
        if bootstrap.target_id != target.target_id
            || bootstrap.runtime_id != target.runtime_id
            || bootstrap.run_id != target.run_id
        {
            return Err(ClientError::Protocol(
                "runtime bootstrap no longer matches inspected target".to_owned(),
            ));
        }
        Ok(BootstrapSpec {
            endpoint,
            target_id: target.target_id,
            host: (self.host)(),
            ticket: bootstrap.ticket,
        })
    }
}

fn validate_target(
    locator: &RuntimeTargetLocator,
    target: &RuntimeTarget,
) -> Result<(), RuntimeLauncherError> {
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

fn validate_distribution(value: &str) -> Result<(), RuntimeLauncherError> {
    if value.is_empty()
        || value.len() > 256
        || value
            .chars()
            .any(|character| character.is_control() || character == '\0')
    {
        return Err(RuntimeLauncherError::Contract(
            "WSL distribution name is invalid".to_owned(),
        ));
    }
    Ok(())
}

fn decode_wsl_distributions(bytes: &[u8]) -> Result<Vec<String>, RuntimeLauncherError> {
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let source = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        if !source.len().is_multiple_of(2) {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        let (pairs, remainder) = source.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        let units = pairs
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect::<Vec<_>>();
        String::from_utf16(&units).map_err(|_| RuntimeLauncherError::InvalidOutput)?
    } else {
        String::from_utf8(bytes.to_vec()).map_err(|_| RuntimeLauncherError::InvalidOutput)?
    };
    let mut distributions = Vec::new();
    for line in text.lines() {
        let value = line.trim_matches(|character: char| {
            character == '\u{feff}' || character == '\0' || character.is_whitespace()
        });
        if value.is_empty() {
            continue;
        }
        validate_distribution(value)?;
        if !distributions.iter().any(|existing| existing == value) {
            distributions.push(value.to_owned());
        }
        if distributions.len() > MAX_WSL_DISTRIBUTIONS {
            return Err(RuntimeLauncherError::OutputTooLarge);
        }
    }
    distributions.sort();
    Ok(distributions)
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
}
