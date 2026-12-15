//! Managed subagents: delegated, unattended executions with their own identity, a one-time claim,
//! bounded MCP authority, progress, one canonical completion per turn and bounded retry.
//!
//! This is not the interactive chat task of the parent module. The module is sans-IO: it never
//! spawns a process, drives a browser or touches the network. The gateway runtime supplies a
//! [`Clock`], executes the [`Effect`]s the [`Manager`] returns and reports what happened
//! (`attempt_started`, `attempt_progress`, `attempt_exited`).
//!
//! Guarantees:
//! * State is persisted before any effect is returned; the raw claim secret exists only inside
//!   [`Effect::SpawnAttempt`], the database holds SHA-256 hashes (of secrets and of sessions).
//! * A child has no credential of its own. It is an ordinary MCP session that proves itself once
//!   with the claim secret; the claim binds `(principal, session)` to the attempt. The bind is
//!   consumed atomically exactly once, a session is bound at most once ever, authority is
//!   re-derived from stored state on every call, and a fenced or replaced attempt's session can
//!   never call anything again.
//! * A completion is child-attested, never "verified", and only an accepted completion from the
//!   claimed session completes a turn; a final answer seen on a page completes nothing. The
//!   checkpoint and the journal are advisory continuation hints, never proof of what changed.
//! * An exit whose prompt may have been accepted is never retried.
//! * Cancellation is only reported once the physical end was confirmed; otherwise `unknown`.

pub mod error;
pub mod fanout;
pub mod journal;
pub mod manager;
pub mod model;
pub mod policy;
pub mod routing;
pub mod store;

pub use error::{AuthError, ClaimError, ClaimFailure, ClaimReason, ManagedError};
pub use fanout::{Advice, Conflict, FanoutMode, TaskSketch, advise};
pub use journal::{Fact, FactKind, JournalEntry, continuation_text, redact_secrets};
pub use manager::{
    Blocker, CallOutcome, CancelOutcome, ChildAuthority, Clock, Effect, ExitInfo, ListFilter,
    Manager, ManualClock, OrphanResource, SessionBindingInfo, SpawnOutcome, SpawnRequest,
    SystemClock,
};
pub use model::{
    AgentId, AgentState, AttemptPhase, BackendInfo, BackendKind, CompleteInput, Completion,
    CompletionStatus, MAX_OPTIONS_BYTES, SessionKey, allowed_transition, sha256_hex,
};
pub use policy::{Limits, PolicyError, RecoveryPolicy};
pub use routing::{AgentPolicy, AttemptUsage, CapacityFn, Route};
pub use store::{Store, StoreError};
