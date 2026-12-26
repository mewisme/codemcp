//! Managed agent backends: where a managed agent actually runs.
//!
//! The runtime knows backends only through [`ManagedBackend`] and [`LiveAttempt`]. Every backend is optional: the
//! runtime works with none registered (every spawn is then refused with a reason), and a backend brings its own
//! settings, readiness checks, approval text and the way it starts, continues and ends one attempt. Registering is
//! done by the wiring that opens the runtime (`run.rs`), never by the runtime itself.

pub mod native;
pub mod web;

use super::ManagedRuntime;
use crate::governance::UnattendedReview;
use codemcp_agents::managed::{AttemptPhase, BackendInfo, ExitInfo};
use codemcp_protocol::{Category, ProtocolError};
use serde_json::Value;
use std::pin::Pin;
use std::sync::{Arc, Weak};
use std::time::Duration;

/// What a backend that runs tools itself needs from the gateway: the runtime (for the manager) and the one tool
/// pipeline every other caller uses, so limits, review, approvals, audit and fencing are shared. Weak links: the
/// gateway owns the backends, never the other way round.
#[derive(Clone)]
pub struct BackendHost {
    /// The managed runtime the backend is registered in.
    pub runtime: Weak<ManagedRuntime>,
    /// The tool pipeline of the MCP server (the same instance).
    pub tools: Weak<dyn codemcp_mcp::Backend>,
    /// The catalogue the pipeline serves (the server's own snapshots).
    pub registry: codemcp_mcp::RegistryHandle,
}

/// A boxed future, as the backend traits return them.
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// How an attempt reports its progress to the manager.
pub type Progress = Arc<dyn Fn(AttemptPhase) + Send + Sync>;

/// What a backend is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A provider's web app driven through the owner's own signed-in session.
    Web,
    /// A model reached through its API with the owner's key.
    Native,
}

impl Kind {
    /// The wire word.
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Web => "web",
            Kind::Native => "native",
        }
    }
}

/// What the provider's terms say about automating this backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TermsGrade {
    /// Automation is permitted.
    Permitted,
    /// The terms do not clearly say.
    Unclear,
    /// The terms do not permit it: the owner's own decision and risk.
    Prohibited,
}

impl TermsGrade {
    /// The wire word.
    pub fn as_str(self) -> &'static str {
        match self {
            TermsGrade::Permitted => "permitted",
            TermsGrade::Unclear => "unclear",
            TermsGrade::Prohibited => "prohibited",
        }
    }
}

/// The terms side of a backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Terms {
    /// What the provider's terms say.
    pub grade: TermsGrade,
    /// Enabling the backend needs the owner's explicit acknowledgement.
    pub needs_acknowledge: bool,
}

/// What a backend declares about itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Descriptor {
    /// The provider family (several backends may share one).
    pub family: &'static str,
    /// Web or native.
    pub kind: Kind,
    /// Terms of the provider.
    pub terms: Terms,
    /// The most a spawn on this backend may be granted; never wider than the caller's own scopes.
    pub scope_ceiling: Vec<Category>,
}

/// The result of a readiness probe: the checks beyond configuration, none of which sends anything.
#[derive(Debug, Clone, Default)]
pub struct Readiness {
    /// Check items (`{id, ok, detail}`).
    pub items: Vec<Value>,
    /// Facts for the owner's diagnostics view.
    pub diagnostics: Value,
}

/// A readiness item. `key` is the stable message code the extension localizes (it owns the wording shown to the
/// owner) and `params` its named values; `detail` is the English sentence for tool errors and logs and for a client
/// that does not know the code.
pub fn item(id: &str, ok: bool, key: &str, params: Value, detail: impl Into<String>) -> Value {
    serde_json::json!({"id": id, "ok": ok, "key": key, "params": params, "detail": detail.into()})
}

/// What one attempt is started with. The claim secret exists only here and in what the backend tells its agent.
pub struct AttemptSpec {
    /// Backend id.
    pub backend: String,
    /// Agent.
    pub agent_id: String,
    /// Attempt number.
    pub attempt: i64,
    /// Turn it serves.
    pub turn: i64,
    /// The task.
    pub task_prompt: String,
    /// One-time secret the child consumes with `agent_claim`.
    pub claim_secret: String,
    /// Workspace the agent is bound to.
    pub workspace_identity: String,
    /// Managed parent, when there is one.
    pub parent_id: Option<String>,
    /// Workspace generation of the agent.
    pub generation: Option<u64>,
    /// What the spawn asked of the backend (`model`, `effort`, `workload`, `budget`), fixed for the agent's life.
    pub options: Option<Value>,
}

/// What a finished turn left behind.
pub struct TurnOutput {
    /// What the agent's session last showed (untrusted: it is not a result and completes nothing).
    pub visible: String,
}

/// A turn that did not finish.
pub struct TurnFailure {
    /// How the attempt ends.
    pub info: ExitInfo,
    /// The failure is only a late observation: a turn that already has its accepted completion is not failed by it.
    pub soft: bool,
}

/// Why a settings change was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum SettingsError {
    /// The change is not valid; the text is for the owner.
    Invalid(String),
    /// The change was valid but could not be stored.
    Storage,
}

/// One kind of place a managed agent can run.
pub trait ManagedBackend: Send + Sync {
    /// Stable id, as `agent_spawn` names it in `provider`.
    fn id(&self) -> &str;
    /// What the backend is.
    fn descriptor(&self) -> Descriptor;
    /// The backend's current settings (non-secret).
    fn config(&self) -> Value;
    /// The owner turned this backend on.
    fn enabled(&self) -> bool;
    /// Validates and stores a settings change; returns the new settings. Nothing changes when it is refused.
    fn settings_patch(&self, patch: &Value) -> Result<Value, SettingsError>;
    /// The readiness items that need no I/O (is it on, is it configured), first in the readiness list.
    fn gate_items(&self) -> Vec<Value>;
    /// The items [`ManagedBackend::probe`] produces, shown as "not checked yet" before it ran.
    fn unchecked_items(&self) -> Vec<Value>;
    /// Short reasons that make a spawn impossible right now, from configuration alone.
    fn blockers(&self) -> Vec<&'static str>;
    /// Runs the checks that need I/O. Never sends anything to the provider.
    fn probe<'a>(&'a self, window: Option<&'a str>) -> BoxFut<'a, Readiness>;
    /// Whether [`ManagedBackend::probe`] may run on its own right now, without the owner pressing Check: the backend is on,
    /// configured, its account is signed in and its browser is installed. A backend that has nothing to probe in the
    /// background (or whose probe costs money) leaves this false.
    fn auto_probe_ready(&self) -> bool {
        false
    }
    /// Agents of this backend that may run at once, right now.
    fn capacity(&self) -> usize;
    /// What the manager is told about the backend for a new spawn.
    fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo;
    /// The backend's own lines of the owner's approval prompt for an unattended spawn (after the common lines).
    /// `None` means the backend cannot be described to the owner, and an unattended spawn on it is refused.
    fn review_lines(&self, args: &Value) -> Option<Vec<String>>;
    /// Where the agent works, as the spawn reply says it ("in ... through ...").
    fn run_summary(&self) -> String;
    /// How long a final answer without `agent_complete` waits for a late one.
    fn no_completion_grace(&self) -> Duration;
    /// How long an attempt that simply ended stays before it is released, so its last message can finish rendering.
    fn settle_grace(&self) -> Duration;
    /// Acquires what one attempt needs (nothing is sent yet). The error ends the attempt.
    fn open<'a>(
        &'a self,
        spec: &'a AttemptSpec,
        progress: Progress,
    ) -> BoxFut<'a, Result<Arc<dyn LiveAttempt>, ExitInfo>>;
    /// Releases what an attempt left behind that this process no longer holds (named by the `resource` its live
    /// attempt reported). True when it is confirmed gone.
    fn reap<'a>(&'a self, resource: &'a Value) -> BoxFut<'a, bool>;
    /// Why a spawn with these arguments cannot run on this backend right now, in words for the caller, when that is
    /// known before the owner is asked (for example no route resolves). `None` leaves the decision to the review and
    /// the readiness check, which stay fail-closed.
    fn spawn_blocker(&self, _args: &Value) -> Option<String> {
        None
    }
    /// What a spawn may ask of this backend beyond its scopes (the models and reasoning-effort levels of the account),
    /// as last observed; `None` when the backend has nothing of the kind to list.
    fn catalog(&self) -> Option<Value> {
        None
    }
    /// Called once the gateway's tool pipeline exists. A backend that runs tools itself keeps the host; it refuses to
    /// start attempts without one.
    fn attach(&self, _host: BackendHost) {}
    /// An owner request (`managed.*` method) this backend answers itself; `None` when the method is not its own.
    fn owner_call<'a>(
        &'a self,
        _method: &'a str,
        _payload: &'a Value,
    ) -> Option<BoxFut<'a, Result<Value, ProtocolError>>> {
        None
    }
}

/// One running attempt of a backend.
pub trait LiveAttempt: Send + Sync {
    /// What identifies the attempt's surface, kept by the manager so a later process can [`ManagedBackend::reap`] it.
    fn resource(&self) -> Value;
    /// Runs the first turn to its final answer.
    fn start<'a>(&'a self, spec: &'a AttemptSpec) -> BoxFut<'a, Result<TurnOutput, TurnFailure>>;
    /// Continues the same conversation and runs the turn to its final answer.
    fn follow_up<'a>(&'a self, message: String) -> BoxFut<'a, Result<TurnOutput, TurnFailure>>;
    /// Stops generation.
    fn cancel(&self) -> BoxFut<'_, ()>;
    /// Releases the surface. True when it is confirmed gone; false leaves the attempt for the manager's cleanup
    /// deadline.
    fn release(&self) -> BoxFut<'_, bool>;
}

/// The backends of a runtime, in the owner's order.
#[derive(Clone, Default)]
pub struct BackendRegistry {
    backends: Vec<Arc<dyn ManagedBackend>>,
}

impl BackendRegistry {
    /// No backends.
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a backend at the end. A second backend with the same id is ignored.
    pub fn register(&mut self, backend: Arc<dyn ManagedBackend>) {
        if self.get(backend.id()).is_none() {
            self.backends.push(backend);
        }
    }

    /// The backend with this id.
    pub fn get(&self, id: &str) -> Option<&Arc<dyn ManagedBackend>> {
        self.backends.iter().find(|b| b.id() == id)
    }

    /// The first backend: the one the single-backend settings and views of earlier releases address.
    pub fn first(&self) -> Option<&Arc<dyn ManagedBackend>> {
        self.backends.first()
    }

    /// All backends, in order.
    pub fn iter(&self) -> impl Iterator<Item = &Arc<dyn ManagedBackend>> {
        self.backends.iter()
    }

    /// No backend is registered.
    pub fn is_empty(&self) -> bool {
        self.backends.is_empty()
    }
}

impl UnattendedReview for BackendRegistry {
    fn review_lines(&self, backend: &str, args: &Value) -> Option<Vec<String>> {
        self.get(backend)?.review_lines(args)
    }
}

/// A labelled test double of the backend trait: it only describes itself and never runs an attempt.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// A second, unattended web backend that exists only in tests.
    pub struct Fake {
        pub id: &'static str,
        pub review: Option<Vec<String>>,
    }

    impl ManagedBackend for Fake {
        fn id(&self) -> &str {
            self.id
        }
        fn descriptor(&self) -> Descriptor {
            Descriptor {
                family: "fake",
                kind: Kind::Web,
                terms: Terms {
                    grade: TermsGrade::Unclear,
                    needs_acknowledge: false,
                },
                scope_ceiling: vec![Category::Read],
            }
        }
        fn config(&self) -> Value {
            serde_json::json!({"enabled": true})
        }
        fn enabled(&self) -> bool {
            true
        }
        fn settings_patch(&self, _: &Value) -> Result<Value, SettingsError> {
            Err(SettingsError::Invalid("test double".to_owned()))
        }
        fn gate_items(&self) -> Vec<Value> {
            vec![item(
                "enabled",
                true,
                "test.on",
                serde_json::json!({}),
                "on",
            )]
        }
        fn unchecked_items(&self) -> Vec<Value> {
            Vec::new()
        }
        fn blockers(&self) -> Vec<&'static str> {
            Vec::new()
        }
        fn probe<'a>(&'a self, _: Option<&'a str>) -> BoxFut<'a, Readiness> {
            Box::pin(async { Readiness::default() })
        }
        fn capacity(&self) -> usize {
            1
        }
        fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo {
            BackendInfo {
                id: self.id.to_owned(),
                kind: codemcp_agents::managed::BackendKind::ManagedBrowser,
                can_run_unattended: true,
                supports_tool_calls: true,
                supports_followup: false,
                requires_login: false,
                capacity: 1,
                last_verified_ms: verified_ms,
                failure_reason: None,
            }
        }
        fn review_lines(&self, _: &Value) -> Option<Vec<String>> {
            self.review.clone()
        }
        fn run_summary(&self) -> String {
            "nowhere".to_owned()
        }
        fn no_completion_grace(&self) -> Duration {
            Duration::ZERO
        }
        fn settle_grace(&self) -> Duration {
            Duration::ZERO
        }
        fn open<'a>(
            &'a self,
            _: &'a AttemptSpec,
            _: Progress,
        ) -> BoxFut<'a, Result<Arc<dyn LiveAttempt>, ExitInfo>> {
            Box::pin(async {
                Err(ExitInfo {
                    retryable: false,
                    ..ExitInfo::default()
                })
            })
        }
        fn reap<'a>(&'a self, _: &'a Value) -> BoxFut<'a, bool> {
            Box::pin(async { true })
        }
    }
}
