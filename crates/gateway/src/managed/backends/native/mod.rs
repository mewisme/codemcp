//! The model-API backend (`model-api`): a managed agent that runs in this process as a loop over a model endpoint
//! (OpenAI Chat Completions, OpenAI Responses or Anthropic Messages) with the owner's key, and executes its tool calls
//! through the gateway's own pipeline. It is optional like every backend: registered always, off by default, and not
//! ready until an endpoint has a credential and a model is routable. Credentials live in memory only.

mod attempt;
mod cache;
mod config;
mod endpoints;
mod ipc;
mod route;
mod secrets;
mod state;
#[cfg(test)]
mod tests;
mod views;

use super::{
    AttemptSpec, BackendHost, BoxFut, Descriptor, Kind, LiveAttempt, ManagedBackend, Progress,
    Readiness, SettingsError, Terms, TermsGrade, item,
};
use crate::managed::config::backend_config_path;
use codemcp_agents::managed::{BackendInfo, BackendKind, ExitInfo};
use codemcp_protocol::ProtocolError;
use config::NativeConfig;
use serde_json::{Value, json};
use state::ModelEndpoints;
use std::path::Path;
use std::sync::{Arc, OnceLock, PoisonError, RwLock};
use std::time::Duration;

/// Provider id of this backend.
pub const BACKEND_ID: &str = "model-api";

/// What a test is handed when an attempt has claimed its agent: the identity the in-process child calls tools with and
/// the pipeline it calls them through, so the pipeline's refusals can be exercised directly.
#[doc(hidden)]
pub struct ChildHandle {
    /// The agent.
    pub agent_id: String,
    /// The context every tool call of the attempt carries.
    pub ctx: codemcp_mcp::CallCtx,
    /// The gateway's tool pipeline.
    pub backend: Arc<dyn codemcp_mcp::Backend>,
    /// The tool catalogue.
    pub registry: codemcp_mcp::RegistryHandle,
}

/// Receiver of a [`ChildHandle`].
#[doc(hidden)]
pub type Tap = Arc<dyn Fn(ChildHandle) + Send + Sync>;

/// Hooks for tests. Empty (and unreachable from configuration or the environment) in production.
#[doc(hidden)]
#[derive(Clone, Default)]
pub struct Seams {
    /// Called once per attempt after its claim.
    pub tap: Option<Tap>,
}

/// The backend.
pub struct NativeBackend {
    cfg: RwLock<NativeConfig>,
    path: std::path::PathBuf,
    endpoints: Arc<ModelEndpoints>,
    host: OnceLock<BackendHost>,
    seams: Seams,
}

impl NativeBackend {
    /// Loads the settings and the endpoint file under `managed_dir`. Nothing is contacted.
    pub fn open(managed_dir: &Path, seams: Seams) -> Arc<Self> {
        let path = backend_config_path(managed_dir, BACKEND_ID);
        Arc::new(Self {
            cfg: RwLock::new(NativeConfig::load(&path)),
            path,
            endpoints: Arc::new(ModelEndpoints::open(managed_dir)),
            host: OnceLock::new(),
            seams,
        })
    }

    fn settings(&self) -> NativeConfig {
        self.cfg
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Agents of every endpoint may run at once, never more than the runtime's core limit.
    fn live_capacity(&self) -> usize {
        let own = self.endpoints.capacity();
        match self.host.get().and_then(|h| h.runtime.upgrade()) {
            Some(rt) => own.min(rt.config().max_agents),
            None => own,
        }
    }
}

impl ManagedBackend for NativeBackend {
    fn id(&self) -> &str {
        BACKEND_ID
    }

    fn descriptor(&self) -> Descriptor {
        Descriptor {
            family: "model-api",
            kind: Kind::Native,
            terms: Terms {
                grade: TermsGrade::Permitted,
                needs_acknowledge: false,
            },
            scope_ceiling: self.settings().scope_ceiling,
        }
    }

    fn config(&self) -> Value {
        let mut v = self.settings().to_json();
        v["endpoints"] = json!(self.endpoints.health_summary());
        v
    }

    fn enabled(&self) -> bool {
        self.settings().enabled
    }

    fn settings_patch(&self, patch: &Value) -> Result<Value, SettingsError> {
        let next = self
            .settings()
            .apply(patch)
            .map_err(|e| SettingsError::Invalid(e.0))?;
        next.save(&self.path).map_err(|_| SettingsError::Storage)?;
        let view = next.to_json();
        *self.cfg.write().unwrap_or_else(PoisonError::into_inner) = next;
        Ok(view)
    }

    fn gate_items(&self) -> Vec<Value> {
        let enabled = self.settings().enabled;
        vec![
            item(
                "enabled",
                enabled,
                if enabled {
                    "native.enabled_on"
                } else {
                    "native.enabled_off"
                },
                json!({}),
                if enabled {
                    "managed agents on model APIs are on"
                } else {
                    "managed agents on model APIs are off: turn them on in the Control Center"
                },
            ),
            {
                let ok = self.endpoints.has_credential();
                item(
                    "credential",
                    ok,
                    if ok {
                        "native.credential_ok"
                    } else {
                        "native.credential_missing"
                    },
                    json!({}),
                    if ok {
                        "an endpoint has a credential"
                    } else {
                        "no endpoint has a credential yet: add an endpoint and its key"
                    },
                )
            },
            {
                let ok = self.endpoints.routable();
                item(
                    "route",
                    ok,
                    if ok {
                        "native.route_ok"
                    } else {
                        "native.route_missing"
                    },
                    json!({}),
                    if ok {
                        "a model is routable for at least one workload"
                    } else {
                        "no model is routable: choose models for a workload in the routing"
                    },
                )
            },
        ]
    }

    fn unchecked_items(&self) -> Vec<Value> {
        Vec::new()
    }

    fn blockers(&self) -> Vec<&'static str> {
        let mut v = Vec::new();
        if !self.settings().enabled {
            v.push("model API agents are off");
        }
        if !self.endpoints.has_credential() {
            v.push("no endpoint has a credential");
        }
        v
    }

    fn probe<'a>(&'a self, _window: Option<&'a str>) -> BoxFut<'a, Readiness> {
        // Nothing is sent to an endpoint to find out whether it is ready: `managed.endpoint.test` does that on request.
        Box::pin(async move {
            Readiness {
                items: Vec::new(),
                diagnostics: json!({"endpoints": self.endpoints.health_summary()}),
            }
        })
    }

    fn capacity(&self) -> usize {
        self.live_capacity()
    }

    fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo {
        BackendInfo {
            id: BACKEND_ID.to_owned(),
            kind: BackendKind::ManagedNative,
            can_run_unattended: true,
            supports_tool_calls: true,
            supports_followup: true,
            requires_login: false,
            capacity: u32::try_from(self.live_capacity()).unwrap_or(1),
            last_verified_ms: verified_ms,
            failure_reason: None,
        }
    }

    fn spawn_blocker(&self, args: &Value) -> Option<String> {
        route::unrouted_reason(&self.endpoints, self.settings().budget, args)
    }

    fn review_lines(&self, args: &Value) -> Option<Vec<String>> {
        route::review_lines(&self.endpoints, self.settings().budget, args)
    }

    fn run_summary(&self) -> String {
        "on a model API endpoint; its tool calls run through the gateway".to_owned()
    }

    fn no_completion_grace(&self) -> Duration {
        Duration::from_secs(1)
    }

    fn settle_grace(&self) -> Duration {
        Duration::ZERO
    }

    fn open<'a>(
        &'a self,
        spec: &'a AttemptSpec,
        progress: Progress,
    ) -> BoxFut<'a, Result<Arc<dyn LiveAttempt>, ExitInfo>> {
        Box::pin(async move {
            let Some(host) = self.host.get().cloned() else {
                return Err(ExitInfo {
                    retryable: true,
                    reason: Some("not_attached".to_owned()),
                    detail: Some("the backend is not connected to the gateway's tools".to_owned()),
                    ..ExitInfo::default()
                });
            };
            let live = attempt::open(
                spec,
                attempt::Setup {
                    host,
                    endpoints: self.endpoints.clone(),
                    defaults: self.settings().budget,
                    tap: self.seams.tap.clone(),
                },
                progress,
            )?;
            Ok(Arc::new(live) as Arc<dyn LiveAttempt>)
        })
    }

    fn reap<'a>(&'a self, _resource: &'a Value) -> BoxFut<'a, bool> {
        // Nothing survives a restart: there is nothing left to release.
        Box::pin(async { true })
    }

    fn attach(&self, host: BackendHost) {
        let _ = self.host.set(host);
    }

    fn owner_call<'a>(
        &'a self,
        method: &'a str,
        payload: &'a Value,
    ) -> Option<BoxFut<'a, Result<Value, ProtocolError>>> {
        ipc::METHODS
            .contains(&method)
            .then(|| Box::pin(self.owner(method, payload)) as BoxFut<'a, _>)
    }
}
