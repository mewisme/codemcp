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

const COMMAND_STDOUT_LIMIT: usize = 64 * 1024;
const COMMAND_STDERR_LIMIT: usize = 16 * 1024;
const INSPECT_TIMEOUT: Duration = Duration::from_secs(10);
const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(30);
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(5);
const SETUP_INSPECT_TIMEOUT: Duration = Duration::from_secs(30);
const SETUP_EXECUTE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SETUP_VERIFY_TIMEOUT: Duration = Duration::from_secs(30);
const WSL_LIST_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_WSL_DISTRIBUTIONS: usize = 128;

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
}

impl RuntimeLifecycleAction {
    fn argument(self) -> &'static str {
        match self {
            Self::Up => "up",
        }
    }

    pub fn capability(self) -> &'static str {
        match self {
            Self::Up => "runtime.up",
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
        }
    }

    async fn inspect_target(
        &self,
        locator: &RuntimeTargetLocator,
    ) -> Result<RuntimeTarget, RuntimeLauncherError> {
        let output = self
            .run_desktop(locator, &["_desktop", "inspect"], INSPECT_TIMEOUT)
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
                    self.wsl_runtime_program.clone(),
                ];
                command_args.extend(args.iter().map(|value| (*value).to_owned()));
                self.runner
                    .run(&self.wsl_program, &command_args, deadline)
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
    async fn discover(&self) -> Result<RuntimeDiscovery, RuntimeLauncherError> {
        let native_locator = RuntimeTargetLocator::native(self.platform.native_kind());
        let mut targets = Vec::new();
        let mut issues = Vec::new();
        match self.inspect_target(&native_locator).await {
            Ok(target) => targets.push(target),
            Err(_) => issues.push(RuntimeTargetDiscoveryIssue {
                locator: native_locator,
                code: "native_runtime_unavailable".to_owned(),
                retryable: true,
            }),
        }

        if self.platform == HostPlatform::Windows {
            match self.list_wsl_distributions().await {
                Ok(distributions) => {
                    for distribution in distributions {
                        let locator = RuntimeTargetLocator::wsl(distribution);
                        match self.inspect_target(&locator).await {
                            Ok(target) => targets.push(target),
                            Err(_) => issues.push(RuntimeTargetDiscoveryIssue {
                                locator,
                                code: "wsl_runtime_unavailable".to_owned(),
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
