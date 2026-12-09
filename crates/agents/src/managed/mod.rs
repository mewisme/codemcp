//! Managed subagents: delegated, unattended executions with their own identity, a one-time claim,
//! bounded MCP authority, progress, one canonical completion per turn and bounded retry.
//!
//! This is not the interactive chat task of the parent module. The module is sans-IO: it never
//! spawns a process or touches the network. The gateway runtime supplies a [`Clock`], executes the
//! [`Effect`]s the [`Manager`] returns and reports what happened (`attempt_started`,
//! `attempt_exited`).
//!
//! Guarantees:
//! * State is persisted before any effect is returned; raw secrets exist only inside
//!   [`Effect::SpawnAttempt`], the database holds SHA-256 hashes.
//! * A claim is consumed atomically exactly once; authority is re-derived from stored state on
//!   every call; a fenced or replaced attempt can never call anything again.
//! * A completion is child-attested, never "verified"; the checkpoint and the journal are
//!   advisory continuation hints, never proof of what changed.
//! * Cancellation is only reported once the physical end was confirmed; otherwise `unknown`.

pub mod error;
pub mod fanout;
pub mod journal;
pub mod manager;
pub mod model;
pub mod policy;
pub mod store;

pub use error::{AuthError, ClaimError, ClaimFailure, ClaimReason, ManagedError};
pub use fanout::{Advice, Conflict, FanoutMode, TaskSketch, advise};
pub use journal::{Fact, FactKind, JournalEntry, continuation_text, redact_secrets};
pub use manager::{
    Blocker, CallOutcome, CancelOutcome, ChildAuthority, ChildTransport, Clock, Effect, ExitInfo,
    ListFilter, Manager, ManualClock, OrphanResource, SpawnOutcome, SpawnRequest, SystemClock,
};
pub use model::{
    AgentId, AgentState, BackendInfo, BackendKind, CompleteInput, Completion, CompletionStatus,
    allowed_transition, sha256_hex,
};
pub use policy::{Limits, PolicyError, RecoveryPolicy};
pub use store::{Store, StoreError};
