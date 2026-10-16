use serde::{Deserialize, Serialize};

use crate::protocol::{ConnectionSnapshot, EndpointAddress, VERSION};

// Go encodes nil slices as JSON null even for optional setup fields. Deserializing
// those fields as empty collections keeps the Desktop adapter compatible with
// both nil and allocated Go slices without relaxing the required fields.
fn null_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTargetKind {
    NativeWindows,
    NativeUnix,
    Wsl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTargetState {
    Missing,
    Stopped,
    Starting,
    Ready,
    Incompatible,
    Upgrading,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTargetRecovery {
    None,
    PrerequisiteRequired,
    SetupRequired,
    StartRequired,
    Retry,
    UpdateRequired,
    Wait,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RuntimeTargetLocator {
    pub kind: RuntimeTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<String>,
}

impl RuntimeTargetLocator {
    pub fn native(kind: RuntimeTargetKind) -> Self {
        Self {
            kind,
            distribution: None,
        }
    }

    pub fn wsl(distribution: impl Into<String>) -> Self {
        Self {
            kind: RuntimeTargetKind::Wsl,
            distribution: Some(distribution.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeTargetDiagnostic {
    pub code: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeReadiness {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub configured: bool,
    pub ready: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeTargetService {
    pub scope: String,
    pub supported: bool,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub backend: String,
    pub installed: bool,
    pub running: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RuntimeEndpointKind {
    UnixSocket,
    NamedPipe,
    WslTcp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RuntimeEndpoint {
    pub kind: RuntimeEndpointKind,
    pub address: String,
    pub ready: bool,
    #[serde(default)]
    pub channels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RuntimeTarget {
    pub target_id: String,
    pub kind: RuntimeTargetKind,
    pub name: String,
    #[serde(default)]
    pub distribution: String,
    pub platform: String,
    pub arch: String,
    #[serde(default)]
    pub runtime_version: String,
    pub protocol_version: u32,
    pub config_root: String,
    pub config_root_id: String,
    pub binary_installed: bool,
    pub configured: bool,
    pub running: bool,
    pub managed: bool,
    pub ownership_conflict: bool,
    pub state: RuntimeTargetState,
    #[serde(default)]
    pub runtime_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub endpoints: Vec<RuntimeEndpoint>,
    #[serde(default)]
    pub services: Vec<RuntimeTargetService>,
    #[serde(default)]
    pub lifecycle_operations: Vec<String>,
    #[serde(default)]
    pub readiness: Vec<RuntimeReadiness>,
    #[serde(default)]
    pub diagnostics: Vec<RuntimeTargetDiagnostic>,
}

impl RuntimeTarget {
    pub fn locator(&self) -> RuntimeTargetLocator {
        match self.kind {
            RuntimeTargetKind::Wsl => RuntimeTargetLocator::wsl(self.distribution.clone()),
            kind => RuntimeTargetLocator::native(kind),
        }
    }

    pub fn recovery(&self) -> RuntimeTargetRecovery {
        if !self.binary_installed {
            return RuntimeTargetRecovery::PrerequisiteRequired;
        }
        match self.state {
            RuntimeTargetState::Missing => RuntimeTargetRecovery::SetupRequired,
            RuntimeTargetState::Stopped => RuntimeTargetRecovery::StartRequired,
            RuntimeTargetState::Starting | RuntimeTargetState::Upgrading => {
                RuntimeTargetRecovery::Wait
            }
            RuntimeTargetState::Incompatible => RuntimeTargetRecovery::UpdateRequired,
            RuntimeTargetState::Unavailable => RuntimeTargetRecovery::Retry,
            RuntimeTargetState::Ready => RuntimeTargetRecovery::None,
        }
    }

    pub fn preferred_scope(&self) -> &str {
        self.services
            .iter()
            .find(|service| service.supported && service.installed && service.scope == "user")
            .or_else(|| {
                self.services
                    .iter()
                    .find(|service| service.supported && service.installed)
            })
            .or_else(|| {
                self.services
                    .iter()
                    .find(|service| service.supported && service.scope == "user")
            })
            .map(|service| service.scope.as_str())
            .unwrap_or("user")
    }

    pub fn lifecycle_allowed(&self, operation: &str) -> bool {
        !self.ownership_conflict
            && self
                .lifecycle_operations
                .iter()
                .any(|candidate| candidate == operation)
    }

    pub fn desktop_endpoint(&self) -> Result<EndpointAddress, String> {
        if self.state != RuntimeTargetState::Ready
            || !self.running
            || self.protocol_version != VERSION
        {
            return Err("runtime target is not ready for Desktop attachment".to_owned());
        }
        let expected = match self.kind {
            RuntimeTargetKind::NativeWindows => RuntimeEndpointKind::NamedPipe,
            RuntimeTargetKind::NativeUnix => RuntimeEndpointKind::UnixSocket,
            RuntimeTargetKind::Wsl => RuntimeEndpointKind::WslTcp,
        };
        let endpoint = self
            .endpoints
            .iter()
            .find(|endpoint| {
                endpoint.ready
                    && endpoint.kind == expected
                    && endpoint.channels.len() == 2
                    && endpoint.channels[0] == "control"
                    && endpoint.channels[1] == "stream"
            })
            .ok_or_else(|| "runtime target has no compatible Desktop endpoint".to_owned())?;
        match endpoint.kind {
            RuntimeEndpointKind::UnixSocket => {
                Ok(EndpointAddress::UnixSocket(endpoint.address.clone()))
            }
            RuntimeEndpointKind::NamedPipe => {
                Ok(EndpointAddress::NamedPipe(endpoint.address.clone()))
            }
            RuntimeEndpointKind::WslTcp => Ok(EndpointAddress::WslTcp(endpoint.address.clone())),
        }
    }

    pub fn is_degraded(&self) -> bool {
        self.state == RuntimeTargetState::Ready
            && (self
                .diagnostics
                .iter()
                .any(|diagnostic| !diagnostic.code.is_empty())
                || self
                    .readiness
                    .iter()
                    .any(|component| component.configured && !component.ready))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectedRuntimeTarget {
    pub kind: RuntimeTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

impl SelectedRuntimeTarget {
    pub(crate) fn from_target(target: &RuntimeTarget) -> Self {
        Self {
            kind: target.kind,
            distribution: if target.distribution.is_empty() {
                None
            } else {
                Some(target.distribution.clone())
            },
            target_id: Some(target.target_id.clone()),
        }
    }

    pub fn locator(&self) -> RuntimeTargetLocator {
        RuntimeTargetLocator {
            kind: self.kind,
            distribution: self.distribution.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuntimeTargetView {
    pub target_id: String,
    pub kind: RuntimeTargetKind,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distribution: Option<String>,
    pub platform: String,
    pub arch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_version: Option<String>,
    pub protocol_version: u32,
    pub config_root_id: String,
    pub binary_installed: bool,
    pub configured: bool,
    pub running: bool,
    pub managed: bool,
    pub ownership_conflict: bool,
    pub state: RuntimeTargetState,
    pub recovery: RuntimeTargetRecovery,
    pub degraded: bool,
    pub lifecycle_operations: Vec<String>,
    pub preferred_scope: String,
    pub readiness: Vec<RuntimeReadiness>,
    pub diagnostics: Vec<RuntimeTargetDiagnostic>,
    pub selected: bool,
    pub active: bool,
}

impl RuntimeTargetView {
    pub(crate) fn from_target(
        target: &RuntimeTarget,
        selected_target_id: Option<&str>,
        active_target_id: Option<&str>,
    ) -> Self {
        Self {
            target_id: target.target_id.clone(),
            kind: target.kind,
            name: target.name.clone(),
            distribution: if target.distribution.is_empty() {
                None
            } else {
                Some(target.distribution.clone())
            },
            platform: target.platform.clone(),
            arch: target.arch.clone(),
            runtime_version: if target.runtime_version.is_empty() {
                None
            } else {
                Some(target.runtime_version.clone())
            },
            protocol_version: target.protocol_version,
            config_root_id: target.config_root_id.clone(),
            binary_installed: target.binary_installed,
            configured: target.configured,
            running: target.running,
            managed: target.managed,
            ownership_conflict: target.ownership_conflict,
            state: target.state,
            recovery: target.recovery(),
            degraded: target.is_degraded(),
            lifecycle_operations: target.lifecycle_operations.clone(),
            preferred_scope: target.preferred_scope().to_owned(),
            readiness: target.readiness.clone(),
            diagnostics: target.diagnostics.clone(),
            selected: selected_target_id == Some(target.target_id.as_str()),
            active: active_target_id == Some(target.target_id.as_str()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuntimeTargetDiscoveryIssue {
    pub locator: RuntimeTargetLocator,
    pub code: String,
    pub retryable: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct RuntimeDiscovery {
    pub targets: Vec<RuntimeTarget>,
    pub issues: Vec<RuntimeTargetDiscoveryIssue>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeTargetsSnapshot {
    pub targets: Vec<RuntimeTargetView>,
    pub issues: Vec<RuntimeTargetDiscoveryIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<SelectedRuntimeTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_target_id: Option<String>,
    pub connection: ConnectionSnapshot,
    pub switch_generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupImportance {
    Required,
    Recommended,
    Optional,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupState {
    Ready,
    Unconfigured,
    NeedsAction,
    Unavailable,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupAction {
    Execute,
    Verify,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupDiagnostic {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupComponent {
    pub id: String,
    pub state: SetupState,
    pub configured: bool,
    pub ready: bool,
    pub existing: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupStep {
    pub id: String,
    pub title: String,
    pub importance: SetupImportance,
    pub state: SetupState,
    pub configured: bool,
    pub ready: bool,
    pub existing: bool,
    #[serde(default, deserialize_with = "null_vec")]
    pub prerequisites: Vec<String>,
    #[serde(default, deserialize_with = "null_vec")]
    pub actions: Vec<SetupAction>,
    pub retryable: bool,
    pub idempotent: bool,
    pub requires_user_interaction: bool,
    #[serde(default, deserialize_with = "null_vec")]
    pub components: Vec<SetupComponent>,
    #[serde(default, deserialize_with = "null_vec")]
    pub diagnostics: Vec<SetupDiagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupProgress {
    pub sequence: u64,
    pub step_id: String,
    pub phase: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    #[serde(default)]
    pub terminal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupExecution {
    pub step: SetupStep,
    #[serde(default, deserialize_with = "null_vec")]
    pub progress: Vec<SetupProgress>,
    pub succeeded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupVerification {
    pub step: SetupStep,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupInventoryResponse {
    pub target_id: String,
    pub target_kind: RuntimeTargetKind,
    pub platform: String,
    pub arch: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub distribution: String,
    pub config_root_id: String,
    #[serde(default, deserialize_with = "null_vec")]
    pub steps: Vec<SetupStep>,
    #[serde(default, deserialize_with = "null_vec")]
    pub settings: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupExecutionResponse {
    pub target_id: String,
    pub execution: SetupExecution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupVerificationResponse {
    pub target_id: String,
    pub verification: SetupVerification,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeSwitchResult {
    pub target: RuntimeTargetView,
    pub connection: ConnectionSnapshot,
    pub workspace_selection_cleared: bool,
    pub surface_rebind_required: bool,
    pub switch_generation: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SwitchPreparation {
    pub destination: RuntimeTarget,
    pub close_previous_session: bool,
    pub discard_previous_credentials: bool,
    pub clear_workspace_selection: bool,
    pub fresh_bootstrap_required: bool,
    pub runtime_survives_detach: bool,
}

impl SwitchPreparation {
    pub fn validate_policy(&self) -> Result<(), String> {
        if !self.close_previous_session
            || !self.discard_previous_credentials
            || !self.clear_workspace_selection
            || !self.fresh_bootstrap_required
            || !self.runtime_survives_detach
        {
            return Err("runtime returned an unsupported Desktop switch policy".to_owned());
        }
        Ok(())
    }
}
