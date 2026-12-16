//! Managed agents: the gateway runtime that joins the sans-IO manager (`codemcp_agents::managed`) with the backends
//! an agent can run on.
//!
//! The core (this module, except [`backends`]) knows no provider: every backend is optional and plugs in through
//! [`backends::ManagedBackend`], and with none registered the runtime opens normally and refuses every spawn.
//!
//! * [`runtime`](ManagedRuntime): the store, the manager's timers, the gateway events;
//! * `attempts`: the manager's effects (start, follow up, end an attempt) executed through a backend;
//! * `readiness`: status, readiness per backend and the settings;
//! * `owner`: the editor's `managed.*` / `agents.managed.*` requests;
//! * [`tools`]: routing of `agent_*` calls, spawn, claim and the child tools; `view` and `fanout` read side and advice;
//! * [`config`]: the backend-neutral settings and the one-time migration of the single-backend layout.

mod attempts;
pub mod backends;
pub mod config;
mod fanout;
mod owner;
mod readiness;
mod runtime;
pub mod tools;
mod view;

pub use runtime::ManagedRuntime;
pub use view::{POLL_DEFAULT_MS, POLL_MAX_MS};

use codemcp_agents::managed::RecoveryPolicy;
use std::sync::Arc;

/// Hooks for tests. Empty (and unreachable from configuration or the environment) in production.
#[doc(hidden)]
#[derive(Clone, Default)]
pub struct Seams {
    /// Timers of the manager.
    pub policy: Option<RecoveryPolicy>,
    /// Hooks of the ChatGPT backend that production wiring always registers.
    pub chatgpt: backends::web::Seams,
    /// Hooks of the model-API backend.
    pub native: backends::native::Seams,
    /// Further backends registered after the default one.
    pub extra: Vec<Arc<dyn backends::ManagedBackend>>,
}
