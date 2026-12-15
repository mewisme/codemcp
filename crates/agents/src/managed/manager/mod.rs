//! The managed agent manager: claims, authority, lifecycle, recovery. Sans-IO: it never spawns a
//! process or touches the network. Callers pass a [`Clock`] and execute the returned [`Effect`]s.

use super::error::{AuthError, ClaimError, ClaimFailure, ClaimReason, ManagedError};
use super::journal::{
    Fact, JournalEntry, clip_bytes, continuation_text, redact_secrets, sanitize_line,
};
use super::model::{
    AgentId, AgentState, AttemptPhase, BackendInfo, CompleteInput, Completion, CompletionStatus,
    MAX_CHECKPOINT_BYTES, MAX_COMPLETION_BODY_BYTES, MAX_COMPLETION_SUMMARY_BYTES,
    MAX_OPTIONS_BYTES, MAX_PROMPT_BYTES, MAX_REASONING_BYTES, MAX_SUMMARY_CHARS, PROVENANCE,
    REASONING_RING, ReasoningEntry, SessionKey, allowed_transition, normalize_scopes,
    random_secret, sha256_hex,
};
use super::policy::{Limits, RecoveryPolicy};
use super::routing::{AgentPolicy, AttemptUsage, CapacityFn, Route};
use super::store::{
    AgentRow, AttemptRow, Store, add_attempt_usage, fence_live_attempts, find_attempt_by_session,
    find_tombstone, insert_agent, insert_attempt, load_agent, load_agents, load_attempt,
    load_attempt_usage, load_attempts, load_facts, prune, push_fact, record_event, save_agent,
    set_attempt_route,
};
use codemcp_protocol::Category;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;
use tokio::sync::Notify;

const TERMINAL_SQL: &str =
    "('completed','partial','blocked','cancelled','failed','interrupted','unknown')";

/// Source of time. Deterministic in tests.
pub trait Clock: Send + Sync {
    /// Milliseconds since the Unix epoch.
    fn now_ms(&self) -> i64;
}

/// The wall clock.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(0)
    }
}

/// A clock that only moves when told to.
#[derive(Debug, Default)]
pub struct ManualClock(AtomicI64);

impl ManualClock {
    /// Start at `ms`.
    pub fn new(ms: i64) -> Self {
        ManualClock(AtomicI64::new(ms))
    }

    /// Move forward.
    pub fn advance(&self, by: Duration) {
        self.0
            .fetch_add(i64::try_from(by.as_millis()).unwrap_or(0), Ordering::SeqCst);
    }

    /// Move forward by whole seconds.
    pub fn advance_secs(&self, secs: u64) {
        self.advance(Duration::from_secs(secs));
    }

    /// Jump to `ms`.
    pub fn set(&self, ms: i64) {
        self.0.store(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// Something the caller must do after the manager committed a change.
#[derive(Clone, PartialEq)]
pub enum Effect {
    /// Start the provider session of this attempt. The only place the claim secret exists.
    SpawnAttempt {
        /// Agent.
        agent_id: String,
        /// Attempt number (the claim secret belongs to it alone).
        attempt: i64,
        /// Turn it serves.
        turn: i64,
        /// Backend to run it on.
        backend: String,
        /// What to tell the child (the original task, plus hints on a retry).
        task_prompt: String,
        /// One-time secret the child consumes with `agent_claim`, from the MCP session its
        /// connector opened.
        claim_secret: String,
        /// Claim deadline (epoch ms).
        deadline_ms: i64,
        /// The backend's resume token of the previous attempt, for a follow-up.
        session_hint: Option<Value>,
        /// Workspace the agent is bound to.
        workspace_identity: String,
        /// Managed parent, when there is one.
        parent_id: Option<String>,
        /// Depth in the agent tree (0 for a root).
        depth: i64,
        /// What the spawn asked of the backend (model, effort, workload, budget): opaque to the manager, fixed
        /// at spawn, at most [`MAX_OPTIONS_BYTES`] of JSON.
        options: Option<Value>,
    },
    /// Continue the SAME provider chat of a bound attempt with a follow-up message. The attempt,
    /// its session binding and claim stay; only the turn changed.
    FollowUp {
        /// Agent.
        agent_id: String,
        /// The (unchanged) attempt whose chat continues.
        attempt: i64,
        /// The new turn.
        turn: i64,
        /// What to say (<= 16 KiB).
        message: String,
        /// Backend id.
        backend: String,
    },
    /// Kill the physical attempt, then report `attempt_exited`.
    KillAttempt {
        /// Agent.
        agent_id: String,
        /// Attempt to kill.
        attempt: i64,
        /// Backend resource reference reported by `attempt_started`.
        resource: Option<Value>,
        /// Stable reason code.
        reason: String,
    },
}

impl std::fmt::Debug for Effect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Effect::SpawnAttempt {
                agent_id,
                attempt,
                turn,
                backend,
                deadline_ms,
                workspace_identity,
                parent_id,
                depth,
                ..
            } => f
                .debug_struct("SpawnAttempt")
                .field("agent_id", agent_id)
                .field("attempt", attempt)
                .field("turn", turn)
                .field("backend", backend)
                .field("deadline_ms", deadline_ms)
                .field("workspace_identity", workspace_identity)
                .field("parent_id", parent_id)
                .field("depth", depth)
                .field("claim_secret", &"<redacted>")
                .finish(),
            Effect::FollowUp {
                agent_id,
                attempt,
                turn,
                message,
                backend,
            } => f
                .debug_struct("FollowUp")
                .field("agent_id", agent_id)
                .field("attempt", attempt)
                .field("turn", turn)
                .field("backend", backend)
                .field("message_len", &message.len())
                .finish(),
            Effect::KillAttempt {
                agent_id,
                attempt,
                reason,
                ..
            } => f
                .debug_struct("KillAttempt")
                .field("agent_id", agent_id)
                .field("attempt", attempt)
                .field("reason", reason)
                .finish(),
        }
    }
}

/// The managed child a session belongs to, active or fenced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionBindingInfo {
    /// Agent the session was claimed for.
    pub agent_id: String,
    /// Attempt it was claimed for.
    pub attempt: i64,
    /// The binding still carries authority (claimed, current attempt, agent not finished).
    pub active: bool,
}

/// What a child may do right now, derived from stored state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildAuthority {
    /// Agent.
    pub agent_id: String,
    /// Attempt.
    pub attempt: i64,
    /// Turn.
    pub turn: i64,
    /// Workspace the agent is bound to.
    pub workspace_identity: String,
    /// Activation generation it was admitted under.
    pub generation: i64,
    /// Tool categories the child may use (the ceiling).
    pub scopes: Vec<Category>,
    /// The principal that owns the agent.
    pub parent_controller: String,
    /// Backend id.
    pub backend: String,
    /// Restrictions beyond the scopes (tools and paths); `None` when the agent has none.
    pub policy: Option<AgentPolicy>,
}

/// Input of [`Manager::spawn`].
#[derive(Debug, Clone)]
pub struct SpawnRequest {
    /// Authenticated principal that owns the agent.
    pub controller: String,
    /// Workspace identity it is bound to.
    pub workspace_identity: String,
    /// Activation generation at admission.
    pub generation: i64,
    /// Managed parent, when this is a child of one.
    pub parent_id: Option<String>,
    /// The MCP session of the caller that spawns the agent. A claim from exactly this session
    /// is rejected: a parent can never become its own child.
    pub parent_session: Option<SessionKey>,
    /// Preferred backend: the first candidate.
    pub backend: BackendInfo,
    /// Further backends, in order. A retry after a failed attempt moves to the next candidate
    /// that has capacity, wrapping around; every attempt runs on exactly one backend.
    pub fallbacks: Vec<BackendInfo>,
    /// Authority ceiling of the child.
    pub scopes: Vec<Category>,
    /// Extra restrictions (tools, paths), fixed for the life of the agent. A child agent's
    /// effective policy is this one narrowed by its parent's.
    pub policy: Option<AgentPolicy>,
    /// What the spawn asks of the backend (model, effort, workload, budget). Opaque to the manager; fixed for the
    /// life of the agent and handed to every attempt. At most [`MAX_OPTIONS_BYTES`] of JSON.
    pub options: Option<Value>,
    /// The task (<= 16 KiB).
    pub task_prompt: String,
    /// Same key from the same controller returns the same agent.
    pub idempotency_key: Option<String>,
}

/// Result of [`Manager::spawn`].
#[derive(Debug, Clone)]
pub struct SpawnOutcome {
    /// The agent.
    pub agent_id: String,
    /// Its state after admission (`starting` or `queued`).
    pub state: AgentState,
    /// False when an idempotent repeat returned an existing agent.
    pub created: bool,
    /// Everything to execute (may include attempts of other queued agents that started).
    pub effects: Vec<Effect>,
}

/// Result of [`Manager::cancel`].
#[derive(Debug, Clone)]
pub struct CancelOutcome {
    /// State after the call (`fencing` until the runtime confirms the exit).
    pub state: AgentState,
    /// Everything to execute.
    pub effects: Vec<Effect>,
}

/// How an attempt's provider session ended, as the runtime saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitInfo {
    /// Exit code, when there was one.
    pub code: Option<i32>,
    /// It was killed by the runtime.
    pub killed: bool,
    /// Short sanitized note.
    pub detail: Option<String>,
    /// Another attempt may be started. When false the agent fails with `reason`.
    pub retryable: bool,
    /// The prompt may already have been accepted by the provider. Never retried: the agent
    /// fails with `submission_ambiguous`, because a resubmission could repeat side effects.
    pub ambiguous_submission: bool,
    /// Stable lowercase reason code (sanitized to `[a-z_]{1,40}`), for example `no_completion`.
    pub reason: Option<String>,
}

impl Default for ExitInfo {
    fn default() -> Self {
        ExitInfo {
            code: None,
            killed: false,
            detail: None,
            retryable: true,
            ambiguous_submission: false,
            reason: None,
        }
    }
}

fn sanitize_reason(raw: &str) -> Option<String> {
    let s: String = raw
        .chars()
        .take(40)
        .map(|c| match c {
            'a'..='z' | '_' => c,
            'A'..='Z' => c.to_ascii_lowercase(),
            _ => '_',
        })
        .collect();
    (!s.is_empty()).then_some(s)
}

/// A backend resource that may outlive a gateway restart.
#[derive(Debug, Clone, PartialEq)]
pub struct OrphanResource {
    /// Agent.
    pub agent_id: String,
    /// Attempt.
    pub attempt: i64,
    /// The resource reference reported by `attempt_started`.
    pub resource: Value,
}

/// A non-terminal agent that blocks deactivation of the workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blocker {
    /// Agent.
    pub agent_id: String,
    /// State.
    pub state: AgentState,
    /// Backend id.
    pub backend: String,
    /// Current attempt.
    pub attempt: i64,
}

/// Filter of [`Manager::list`].
#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    /// Only this state.
    pub state: Option<AgentState>,
    /// Only children of this agent.
    pub parent_id: Option<String>,
    /// Only agents of this tree.
    pub root_id: Option<String>,
    /// Hide terminal agents.
    pub active_only: bool,
}

/// Outcome of a child's MCP call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallOutcome {
    /// The call returned a result.
    Completed,
    /// The call returned an error.
    Failed,
}

#[derive(Default)]
struct Mem {
    inflight: HashMap<(String, i64), HashSet<String>>,
    hints: HashMap<String, (i64, i64)>,
}

impl Mem {
    fn forget(&mut self, agent_id: &str) {
        self.inflight.retain(|(id, _), _| id != agent_id);
        self.hints.remove(agent_id);
    }
}

struct Inner {
    store: Store,
    mem: Mem,
}

/// Working context of one transaction.
struct Ctx<'a> {
    tx: &'a Transaction<'a>,
    now: i64,
    policy: &'a RecoveryPolicy,
    limits: &'a Limits,
    capacity: Option<CapacityFn>,
    mem: &'a mut Mem,
    effects: Vec<Effect>,
}

fn parse_resource(att: &AttemptRow) -> Option<Value> {
    att.resource_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
}

fn conflict(code: &str) -> ManagedError {
    ManagedError::Conflict(code.to_string())
}

fn lock(m: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The authoritative domain of managed agents. Cheap to share behind an `Arc`.
pub struct Manager {
    inner: Mutex<Inner>,
    clock: Arc<dyn Clock>,
    policy: RecoveryPolicy,
    limits: Limits,
    notify: Arc<Notify>,
    capacity: RwLock<Option<CapacityFn>>,
}

impl Manager {
    /// Build a manager over an opened store. Refuses an invalid policy or limits; prunes old
    /// terminal agents.
    pub fn new(
        store: Store,
        clock: Arc<dyn Clock>,
        policy: RecoveryPolicy,
        limits: Limits,
    ) -> Result<Manager, ManagedError> {
        policy.validate()?;
        limits.validate()?;
        let m = Manager {
            inner: Mutex::new(Inner {
                store,
                mem: Mem::default(),
            }),
            clock,
            policy,
            limits,
            notify: Arc::new(Notify::new()),
            capacity: RwLock::new(None),
        };
        m.run(false, |c| prune(c.tx, c.now).map_err(ManagedError::from))?;
        Ok(m)
    }

    /// The policy in force.
    pub fn policy(&self) -> &RecoveryPolicy {
        &self.policy
    }

    /// The limits in force.
    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// Install the live capacity lookup. From then on a backend's capacity is whatever the
    /// resolver says (falling back to the capacity stored with the agent when it answers `None`),
    /// so queued agents follow a backend that was disabled or resized after they were admitted.
    pub fn set_capacity_resolver(&self, f: CapacityFn) {
        *self
            .capacity
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(f);
        self.notify.notify_waiters();
    }

    /// Fired after every committed change; a long poll waits on it (create `notified()` before
    /// checking state).
    pub fn subscribe(&self) -> Arc<Notify> {
        self.notify.clone()
    }

    fn run<T, E>(
        &self,
        drain: bool,
        f: impl FnOnce(&mut Ctx<'_>) -> Result<T, E>,
    ) -> Result<(T, Vec<Effect>), E>
    where
        E: From<rusqlite::Error> + From<ManagedError>,
    {
        let now = self.clock.now_ms();
        let mut guard = lock(&self.inner);
        let Inner { store, mem } = &mut *guard;
        let tx = store
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut ctx = Ctx {
            tx: &tx,
            now,
            policy: &self.policy,
            limits: &self.limits,
            capacity: self
                .capacity
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
            mem,
            effects: Vec::new(),
        };
        let out = f(&mut ctx)?;
        if drain {
            ctx.drain_queue()?;
        }
        let effects = std::mem::take(&mut ctx.effects);
        drop(ctx);
        tx.commit()?;
        drop(guard);
        self.notify.notify_waiters();
        Ok((out, effects))
    }

    fn read<T>(
        &self,
        f: impl FnOnce(&Connection, &mut Mem) -> Result<T, ManagedError>,
    ) -> Result<T, ManagedError> {
        let mut guard = lock(&self.inner);
        let Inner { store, mem } = &mut *guard;
        f(&store.conn, mem)
    }
}

mod admission;
mod claim;
mod ctx;
mod runtime;
mod views;

use views::{authority_of, child_rows};
