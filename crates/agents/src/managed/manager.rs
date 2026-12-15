//! The managed agent manager: claims, authority, lifecycle, recovery. Sans-IO: it never spawns a
//! process or touches the network. Callers pass a [`Clock`] and execute the returned [`Effect`]s.

use super::error::{AuthError, ClaimError, ClaimFailure, ClaimReason, ManagedError};
use super::journal::{
    Fact, JournalEntry, clip_bytes, continuation_text, redact_secrets, sanitize_line,
};
use super::model::{
    AgentId, AgentState, AttemptPhase, BackendInfo, CompleteInput, Completion, CompletionStatus,
    MAX_CHECKPOINT_BYTES, MAX_COMPLETION_BODY_BYTES, MAX_COMPLETION_SUMMARY_BYTES,
    MAX_PROMPT_BYTES, MAX_REASONING_BYTES, MAX_SUMMARY_CHARS, PROVENANCE, REASONING_RING,
    ReasoningEntry, SessionKey, allowed_transition, normalize_scopes, random_secret, sha256_hex,
};
use super::policy::{Limits, RecoveryPolicy};
use super::store::{
    AgentRow, AttemptRow, Store, fence_live_attempts, find_attempt_by_session, find_tombstone,
    insert_agent, insert_attempt, load_agent, load_agents, load_attempt, load_attempts, load_facts,
    prune, push_fact, record_event, save_agent,
};
use codemcp_protocol::Category;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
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
    /// Backend to run on.
    pub backend: BackendInfo,
    /// Authority ceiling of the child.
    pub scopes: Vec<Category>,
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

impl Ctx<'_> {
    fn conn(&self) -> &Connection {
        self.tx
    }

    fn load(&self, id: &str) -> Result<AgentRow, ManagedError> {
        load_agent(self.conn(), id)?.ok_or(ManagedError::NotFound)
    }

    /// Cancel one agent: fence a live attempt first (the agent is `cancelled` once the runtime
    /// confirms the exit), cancel at once when nothing runs, and leave a terminal agent alone.
    fn cancel_row(&mut self, a: &mut AgentRow, why: &str) -> Result<(), ManagedError> {
        match a.state {
            s if s.is_terminal() => {}
            AgentState::Queued | AgentState::Backoff => {
                self.transition(a, AgentState::Cancelled, Some(why))?;
            }
            AgentState::Fencing => {
                a.fence_next = Some("cancelled".into());
                a.status_reason = Some(why.into());
                save_agent(self.tx, a, self.now)?;
            }
            _ => {
                let live = load_attempt(self.conn(), &a.id, a.attempt)?
                    .is_some_and(|att| att.state != "ended");
                if live {
                    self.begin_fence(a, why, "cancelled")?;
                } else {
                    self.transition(a, AgentState::Cancelled, Some(why))?;
                }
            }
        }
        Ok(())
    }

    /// Cancel every non-terminal child of `parent_id`.
    fn cancel_children(&mut self, parent_id: &str, why: &str) -> Result<(), ManagedError> {
        let children = load_agents(
            self.conn(),
            &format!("WHERE parent_id = ?1 AND state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
            &[&parent_id as &dyn rusqlite::ToSql],
        )?;
        for mut child in children {
            self.cancel_row(&mut child, why)?;
        }
        Ok(())
    }

    /// A child whose parent already ended has no one to report to: fence and cancel it.
    fn sweep_orphans(&mut self) -> Result<(), ManagedError> {
        let orphans = load_agents(
            self.conn(),
            &format!(
                "WHERE parent_id IS NOT NULL AND state NOT IN {TERMINAL_SQL}
                 AND parent_id IN (SELECT id FROM agents WHERE state IN {TERMINAL_SQL})
                 ORDER BY rowid"
            ),
            &[],
        )?;
        for mut child in orphans {
            self.cancel_row(&mut child, "parent_ended")?;
        }
        Ok(())
    }

    /// The only way a state changes: checked against the table, journaled, persisted.
    fn transition(
        &mut self,
        a: &mut AgentRow,
        to: AgentState,
        reason: Option<&str>,
    ) -> Result<(), ManagedError> {
        if !allowed_transition(a.state, to) {
            return Err(conflict("invalid_transition"));
        }
        let note = match reason {
            Some(r) => format!("{} -> {} ({r})", a.state.as_str(), to.as_str()),
            None => format!("{} -> {}", a.state.as_str(), to.as_str()),
        };
        record_event(self.tx, &a.id, self.now, "state", &note)?;
        a.state = to;
        a.state_since_ms = self.now;
        if let Some(r) = reason {
            a.status_reason = Some(r.to_string());
        }
        if to != AgentState::Backoff {
            a.backoff_until_ms = None;
        }
        if to != AgentState::Fencing {
            a.fence_next = None;
        }
        if to.is_terminal() {
            fence_live_attempts(self.tx, &a.id, self.now)?;
            self.mem.forget(&a.id);
        }
        save_agent(self.tx, a, self.now)?;
        Ok(())
    }

    fn occupying(&self, backend: Option<&str>) -> Result<usize, ManagedError> {
        const LIVE: &str =
            "state IN ('starting','working','completion_pending','fencing','backoff')";
        let n: i64 = match backend {
            Some(b) => self.conn().query_row(
                &format!("SELECT COUNT(*) FROM agents WHERE {LIVE} AND backend_id = ?1"),
                [b],
                |r| r.get(0),
            )?,
            None => self.conn().query_row(
                &format!("SELECT COUNT(*) FROM agents WHERE {LIVE}"),
                [],
                |r| r.get(0),
            )?,
        };
        Ok(usize::try_from(n).unwrap_or(usize::MAX))
    }

    fn has_capacity(&self, backend: &BackendInfo) -> Result<bool, ManagedError> {
        Ok(self.occupying(None)? < self.limits.max_total
            && self.occupying(Some(&backend.id))? < backend.capacity as usize)
    }

    /// Replace (or create) the attempt of an agent. The old attempt is fenced and the new row
    /// inserted in this one transaction, so there is no moment where both are valid.
    fn start_attempt(
        &mut self,
        a: &mut AgentRow,
        follow_up: Option<String>,
    ) -> Result<(), ManagedError> {
        let previous = if a.attempt > 0 {
            load_attempt(self.conn(), &a.id, a.attempt)?
        } else {
            None
        };
        fence_live_attempts(self.tx, &a.id, self.now)?;
        let session_hint = match (&follow_up, &previous) {
            (Some(_), Some(p)) if a.backend.supports_followup => parse_resource(p),
            _ => None,
        };
        if let Some(m) = &follow_up {
            a.archive_completion();
            a.turn += 1;
            a.turn_message = Some(m.clone());
        }
        a.attempt += 1;
        if follow_up.is_some() || a.attempt == 1 {
            a.turn_first_attempt = a.attempt;
        }
        let claim_secret = random_secret()?;
        let deadline = self.now + RecoveryPolicy::ms(self.policy.claim_deadline);
        insert_attempt(
            self.tx,
            &a.id,
            a.attempt,
            &sha256_hex(&claim_secret),
            deadline,
            self.now,
        )?;
        a.last_activity_ms = self.now;
        let retry = a.attempt > a.turn_first_attempt;
        let task_prompt = match (&session_hint, &follow_up) {
            (Some(_), Some(m)) => m.clone(),
            _ => {
                let (cp, facts): (Option<String>, Vec<JournalEntry>) = if retry || a.turn > 1 {
                    (a.checkpoint.clone(), load_facts(self.conn(), &a.id)?)
                } else {
                    (None, Vec::new())
                };
                continuation_text(
                    &a.task_prompt,
                    a.turn_message.as_deref(),
                    cp.as_deref(),
                    &facts,
                    retry,
                )
            }
        };
        let reason = if retry { Some("retry") } else { None };
        self.transition(a, AgentState::Starting, reason)?;
        self.effects.push(Effect::SpawnAttempt {
            agent_id: a.id.clone(),
            attempt: a.attempt,
            turn: a.turn,
            backend: a.backend.id.clone(),
            task_prompt,
            claim_secret,
            deadline_ms: deadline,
            session_hint,
            workspace_identity: a.workspace_identity.clone(),
            parent_id: a.parent_id.clone(),
            depth: a.depth,
        });
        Ok(())
    }

    fn kill_effect(&mut self, a: &AgentRow, reason: &str) -> Result<(), ManagedError> {
        if let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)?
            && att.state != "ended"
        {
            self.effects.push(Effect::KillAttempt {
                agent_id: a.id.clone(),
                attempt: a.attempt,
                resource: parse_resource(&att),
                reason: reason.to_string(),
            });
        }
        Ok(())
    }

    /// Revoke the current attempt and wait for the runtime to confirm it is gone.
    fn begin_fence(
        &mut self,
        a: &mut AgentRow,
        reason: &str,
        next: &str,
    ) -> Result<(), ManagedError> {
        fence_live_attempts(self.tx, &a.id, self.now)?;
        self.kill_effect(a, reason)?;
        self.mem.forget(&a.id);
        a.fence_next = Some(next.to_string());
        self.transition(a, AgentState::Fencing, Some(reason))
    }

    /// The fenced attempt is physically gone: do what the fence was for.
    fn resolve_fence(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        match a.fence_next.clone().as_deref() {
            Some("retry") => {
                let used = a.attempt - a.turn_first_attempt + 1;
                if used < a.max_attempts {
                    let delay = self
                        .policy
                        .backoff_delay(u32::try_from(used).unwrap_or(u32::MAX));
                    a.backoff_until_ms = Some(self.now + RecoveryPolicy::ms(delay));
                    self.transition(a, AgentState::Backoff, None)
                } else {
                    self.transition(a, AgentState::Failed, None)
                }
            }
            Some("cancelled") => {
                // A child fenced because its parent ended keeps saying so.
                let why = match a.status_reason.as_deref() {
                    Some(r @ ("cancelled_with_parent" | "parent_ended")) => r.to_owned(),
                    _ => "cancelled_by_owner".to_owned(),
                };
                self.transition(a, AgentState::Cancelled, Some(&why))
            }
            Some("interrupted") => self.transition(a, AgentState::Interrupted, None),
            _ => self.transition(a, AgentState::Failed, None),
        }
    }

    fn finish_completion(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        let Some(c) = a.completion.clone() else {
            return Err(conflict("no_completion"));
        };
        if a.backend.supports_followup {
            self.transition(a, AgentState::Idle, None)
        } else {
            self.kill_effect(a, "turn_complete")?;
            self.transition(a, c.status.terminal_state(), None)
        }
    }

    fn drain_queue(&mut self) -> Result<(), ManagedError> {
        let queued = load_agents(self.conn(), "WHERE state = 'queued' ORDER BY rowid", &[])?;
        for mut a in queued {
            if self.has_capacity(&a.backend)? {
                self.start_attempt(&mut a, None)?;
            }
        }
        Ok(())
    }

    fn tick_agent(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        let now = self.now;
        match a.state {
            AgentState::Starting => {
                if let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)?
                    && att.state == "issued"
                    && now > att.claim_expires_ms
                {
                    self.begin_fence(a, "claim_timeout", "retry")?;
                }
            }
            AgentState::Working => {
                let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)? else {
                    return Ok(());
                };
                // The absolute ceiling runs from the claim / start of the turn; no call of the child moves it.
                let turn_start = att
                    .claimed_ms
                    .unwrap_or(att.started_ms)
                    .max(a.state_since_ms);
                if now >= turn_start + RecoveryPolicy::ms(self.policy.absolute_ceiling) {
                    self.kill_effect(a, "ceiling")?;
                    return self.transition(a, AgentState::Failed, Some("ceiling"));
                }
                let silent_since = turn_start.max(a.last_completed_response_ms.unwrap_or(0));
                let busy = self
                    .mem
                    .inflight
                    .get(&(a.id.clone(), a.attempt))
                    .is_some_and(|s| !s.is_empty());
                let hint = self
                    .mem
                    .hints
                    .get(&a.id)
                    .filter(|(attempt, _)| *attempt == a.attempt)
                    .map_or(0, |(_, at)| *at);
                let base = silent_since.max(hint);
                if !busy && now >= base + RecoveryPolicy::ms(self.policy.inactivity) {
                    self.begin_fence(a, "inactivity", "retry")?;
                }
            }
            AgentState::CompletionPending => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.completion_drain) {
                    self.finish_completion(a)?;
                }
            }
            AgentState::Idle => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.idle_ttl) {
                    let to = a
                        .completion
                        .as_ref()
                        .map_or(AgentState::Completed, |c| c.status.terminal_state());
                    self.kill_effect(a, "idle_ttl")?;
                    self.transition(a, to, Some("idle_ttl"))?;
                }
            }
            AgentState::Fencing => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.cleanup_deadline) {
                    self.transition(a, AgentState::Unknown, Some("cleanup_unconfirmed"))?;
                }
            }
            AgentState::Backoff if a.backoff_until_ms.is_some_and(|t| now >= t) => {
                self.start_attempt(a, None)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// End every non-terminal agent matching `pick` as `interrupted`.
    fn interrupt_where(
        &mut self,
        reason: &str,
        note: &str,
        pick: impl Fn(&AgentRow) -> bool,
    ) -> Result<(), ManagedError> {
        let live = load_agents(
            self.conn(),
            &format!("WHERE state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
            &[],
        )?;
        for mut a in live.into_iter().filter(|a| pick(a)) {
            if a.state != AgentState::Fencing {
                // A fencing agent's attempt already got its kill; everything else gets one now.
                self.kill_effect(&a, reason)?;
            }
            record_event(self.tx, &a.id, self.now, "interrupted", note)?;
            self.transition(&mut a, AgentState::Interrupted, Some(reason))?;
        }
        Ok(())
    }
}

fn child_rows(conn: &Connection, key: &SessionKey) -> Result<(AgentRow, AttemptRow), AuthError> {
    let att = find_attempt_by_session(conn, key.hash())
        .map_err(|_| AuthError::Storage)?
        .ok_or(AuthError::Revoked)?;
    let a = load_agent(conn, &att.agent_id)
        .map_err(|_| AuthError::Storage)?
        .ok_or(AuthError::Revoked)?;
    if a.state.is_terminal() || a.attempt != att.attempt || att.state != "claimed" {
        return Err(AuthError::Revoked);
    }
    Ok((a, att))
}

fn authority_of(a: &AgentRow) -> ChildAuthority {
    ChildAuthority {
        agent_id: a.id.clone(),
        attempt: a.attempt,
        turn: a.turn,
        workspace_identity: a.workspace_identity.clone(),
        generation: a.generation,
        scopes: a.scopes.clone(),
        parent_controller: a.controller.clone(),
        backend: a.backend.id.clone(),
    }
}

fn completion_json(c: &Completion) -> Value {
    json!({
        "turn": c.turn,
        "status": c.status.as_str(),
        "summary": c.summary,
        "resultMarkdown": c.result_markdown,
        "provenance": c.provenance,
        "provenanceNote": "Reported by the delegated agent itself; the gateway has not verified it.",
        "attempt": c.attempt,
        "at": c.at,
    })
}

fn view(a: &AgentRow, owner: bool) -> Value {
    let recent: Vec<&str> = a
        .reasoning
        .iter()
        .rev()
        .take(5)
        .rev()
        .map(|r| r.text.as_str())
        .collect();
    let mut v = json!({
        "id": a.id,
        "parentId": a.parent_id,
        "rootId": a.root_id,
        "depth": a.depth,
        "backend": a.backend.id,
        "kind": a.backend.kind.as_str(),
        "state": a.state.as_str(),
        "attempt": a.attempt,
        "generation": a.generation,
        "attemptGeneration": a.attempt,
        "turn": a.turn,
        "revision": a.revision,
        "summary": a.summary,
        "scopes": a.scopes.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
        "progress": {
            "hasCheckpoint": a.checkpoint.is_some(),
            "checkpointRevision": a.checkpoint_rev,
            "reasoning": recent,
        },
        "lastCompletedResponseMs": a.last_completed_response_ms,
        "statusReason": a.status_reason,
        "result": a.completion.as_ref().map(completion_json),
        "resultHistory": a.completion_history.iter().map(completion_json).collect::<Vec<_>>(),
        "createdMs": a.created_ms,
        "updatedMs": a.updated_ms,
        "lastActivityMs": a.last_activity_ms,
    });
    if owner && let Some(o) = v.as_object_mut() {
        o.insert("controller".into(), json!(a.controller));
        o.insert("workspaceIdentity".into(), json!(a.workspace_identity));
    }
    v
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

    // ---- admission -------------------------------------------------------------------------

    /// Admit a managed agent. The agent is persisted before any effect is returned; it either
    /// starts (`SpawnAttempt` effect) or waits in the queue.
    pub fn spawn(&self, req: SpawnRequest) -> Result<SpawnOutcome, ManagedError> {
        let invalid = |m: &str| ManagedError::Invalid(m.to_string());
        if req.controller.trim().is_empty() {
            return Err(invalid("controller is required"));
        }
        if req.workspace_identity.trim().is_empty() {
            return Err(invalid("workspace identity is required"));
        }
        if req.task_prompt.trim().is_empty() {
            return Err(invalid("task prompt is required"));
        }
        if req.task_prompt.len() > MAX_PROMPT_BYTES {
            return Err(invalid("task prompt is too large"));
        }
        if let Some(k) = &req.idempotency_key
            && (k.is_empty() || k.len() > 128)
        {
            return Err(invalid("idempotency key must be 1..=128 bytes"));
        }
        if !req.backend.can_run_unattended {
            return Err(ManagedError::Unsupported(
                "backend cannot run unattended".into(),
            ));
        }
        if req.backend.capacity == 0 {
            return Err(ManagedError::Unsupported("backend has no capacity".into()));
        }
        let scopes = normalize_scopes(&req.scopes);
        let (outcome, effects) = self.run(true, |c| {
            if let Some(key) = &req.idempotency_key {
                let found = load_agents(
                    c.conn(),
                    "WHERE controller = ?1 AND idempotency_key = ?2",
                    &[&req.controller as &dyn rusqlite::ToSql, key],
                )?;
                if let Some(a) = found.into_iter().next() {
                    return Ok((a.id, a.state, false));
                }
            }
            let mut depth = 0;
            let mut root = String::new();
            if let Some(pid) = &req.parent_id {
                let parent = load_agent(c.conn(), pid)?
                    .filter(|p| p.controller == req.controller)
                    .ok_or(ManagedError::NotFound)?;
                if parent.state.is_terminal() {
                    return Err(conflict("parent_terminal"));
                }
                if parent.workspace_identity != req.workspace_identity {
                    return Err(invalid("child must share the parent's workspace"));
                }
                depth = parent.depth + 1;
                if scopes.iter().any(|s| !parent.scopes.contains(s)) {
                    return Err(ManagedError::ScopeEscalation);
                }
                if depth > c.limits.max_depth {
                    return Err(ManagedError::Limit("depth".into()));
                }
                let children: i64 = c.conn().query_row(
                    &format!(
                        "SELECT COUNT(*) FROM agents WHERE parent_id = ?1 AND state NOT IN {TERMINAL_SQL}"
                    ),
                    [pid],
                    |r| r.get(0),
                )?;
                if children as usize >= c.limits.max_children_per_parent {
                    return Err(ManagedError::Limit("children_per_parent".into()));
                }
                root = parent.root_id.clone();
            }
            let mine: i64 = c.conn().query_row(
                &format!(
                    "SELECT COUNT(*) FROM agents WHERE controller = ?1 AND state NOT IN {TERMINAL_SQL}"
                ),
                [&req.controller],
                |r| r.get(0),
            )?;
            if mine as usize >= c.limits.max_agents_per_controller {
                return Err(ManagedError::Limit("agents_per_controller".into()));
            }
            let waiting_same_backend: i64 = c.conn().query_row(
                "SELECT COUNT(*) FROM agents WHERE state = 'queued' AND backend_id = ?1",
                [&req.backend.id],
                |r| r.get(0),
            )?;
            let queued: i64 = c.conn().query_row(
                "SELECT COUNT(*) FROM agents WHERE state = 'queued'",
                [],
                |r| r.get(0),
            )?;
            let can_start = waiting_same_backend == 0 && c.has_capacity(&req.backend)?;
            if !can_start && queued as usize >= c.limits.max_queue {
                return Err(ManagedError::Limit("queue_full".into()));
            }
            let id = AgentId::generate()?.0;
            if root.is_empty() {
                root = id.clone();
            }
            let first_line = req
                .task_prompt
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("");
            let mut a = AgentRow {
                id: id.clone(),
                parent_id: req.parent_id.clone(),
                root_id: root,
                depth,
                controller: req.controller.clone(),
                backend: req.backend.clone(),
                workspace_identity: req.workspace_identity.clone(),
                generation: req.generation,
                scopes: scopes.clone(),
                task_prompt_hash: sha256_hex(&req.task_prompt),
                task_prompt: req.task_prompt.clone(),
                turn_message: None,
                summary: sanitize_line(first_line, MAX_SUMMARY_CHARS),
                state: AgentState::Queued,
                revision: 1,
                attempt: 0,
                max_attempts: i64::from(c.policy.max_attempts),
                turn: 1,
                turn_first_attempt: 1,
                created_ms: c.now,
                updated_ms: c.now,
                state_since_ms: c.now,
                last_activity_ms: c.now,
                last_completed_response_ms: None,
                status_reason: None,
                idempotency_key: req.idempotency_key.clone(),
                completion: None,
                checkpoint: None,
                checkpoint_rev: 0,
                reasoning: Vec::new(),
                backoff_until_ms: None,
                fence_next: None,
                parent_session_hash: req.parent_session.as_ref().map(|k| k.hash().to_string()),
                completion_history: Vec::new(),
            };
            insert_agent(c.tx, &a)?;
            record_event(c.tx, &a.id, c.now, "state", "admitted")?;
            if can_start {
                c.start_attempt(&mut a, None)?;
            }
            Ok::<_, ManagedError>((a.id, a.state, true))
        })?;
        Ok(SpawnOutcome {
            agent_id: outcome.0,
            state: outcome.1,
            created: outcome.2,
            effects,
        })
    }

    /// Owner sends a follow-up to an `idle` agent: starts turn + 1 as a new attempt.
    pub fn send(
        &self,
        controller: &str,
        agent_id: &str,
        message: &str,
        if_revision: Option<i64>,
    ) -> Result<Vec<Effect>, ManagedError> {
        if message.trim().is_empty() {
            return Err(ManagedError::Invalid("message is required".into()));
        }
        if message.len() > MAX_PROMPT_BYTES {
            return Err(ManagedError::Invalid("message is too large".into()));
        }
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if if_revision.is_some_and(|r| r != a.revision) {
                return Err(conflict("stale_revision"));
            }
            if a.state != AgentState::Idle {
                return Err(ManagedError::Conflict(format!(
                    "state_{}",
                    a.state.as_str()
                )));
            }
            if !a.backend.supports_followup {
                return Err(conflict("followup_unsupported"));
            }
            if !c.has_capacity(&a.backend)? {
                return Err(ManagedError::Limit("capacity".into()));
            }
            let bound = a.backend.supports_followup
                && load_attempt(c.conn(), &a.id, a.attempt)?
                    .is_some_and(|att| att.state == "claimed");
            if !bound {
                return c.start_attempt(&mut a, Some(message.to_string()));
            }
            // The chat and its MCP session live on: same attempt, same binding, next turn.
            a.archive_completion();
            a.turn += 1;
            a.turn_message = Some(message.to_string());
            a.turn_first_attempt = a.attempt;
            a.last_activity_ms = c.now;
            c.mem.hints.remove(&a.id);
            record_event(c.tx, &a.id, c.now, "followup", &format!("turn {}", a.turn))?;
            c.transition(&mut a, AgentState::Working, None)?;
            c.effects.push(Effect::FollowUp {
                agent_id: a.id.clone(),
                attempt: a.attempt,
                turn: a.turn,
                message: message.to_string(),
                backend: a.backend.id.clone(),
            });
            Ok(())
        })?;
        Ok(effects)
    }

    /// Owner cancels. A running attempt is fenced first and the agent only becomes `cancelled`
    /// once the runtime confirms the exit; past `cleanup_deadline` it becomes `unknown`.
    /// Live children of the agent are fenced and cancelled in the same transaction, so a
    /// cancelled parent never leaves a child with authority.
    pub fn cancel(&self, controller: &str, agent_id: &str) -> Result<CancelOutcome, ManagedError> {
        self.cancel_turn(controller, agent_id, None)
    }

    /// [`Manager::cancel`] that only applies to one turn of the agent: a holder of a stale
    /// handle (an earlier turn) is refused with `stale_turn` and nothing changes.
    pub fn cancel_turn(
        &self,
        controller: &str,
        agent_id: &str,
        expect_turn: Option<i64>,
    ) -> Result<CancelOutcome, ManagedError> {
        let (state, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if expect_turn.is_some_and(|t| t != a.turn) {
                return Err(conflict("stale_turn"));
            }
            c.cancel_row(&mut a, "cancelled_by_owner")?;
            c.cancel_children(&a.id, "cancelled_with_parent")?;
            Ok::<_, ManagedError>(a.state)
        })?;
        Ok(CancelOutcome { state, effects })
    }

    /// Owner removes an agent that never ran: no attempt was ever started (it is queued, or it
    /// ended while still queued) and it has no children. Anything that ran is a record of real
    /// work and is refused with `not_deletable`; an agent with children with `has_children`.
    pub fn delete_unrun(&self, controller: &str, agent_id: &str) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if a.attempt != 0 || !(a.state == AgentState::Queued || a.state.is_terminal()) {
                return Err(conflict("not_deletable"));
            }
            let children: i64 = c.tx.query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_id = ?1",
                params![agent_id],
                |r| r.get(0),
            )?;
            if children > 0 {
                return Err(conflict("has_children"));
            }
            for table in ["events", "journal", "attempts"] {
                c.tx.execute(
                    &format!("DELETE FROM {table} WHERE agent_id = ?1"),
                    params![agent_id],
                )?;
            }
            c.tx.execute("DELETE FROM agents WHERE id = ?1", params![agent_id])?;
            c.mem.forget(agent_id);
            Ok::<_, ManagedError>(())
        })?;
        Ok(())
    }

    // ---- runtime reports -------------------------------------------------------------------

    /// The runtime started the process of an attempt; `resource` is its opaque reference
    /// (never a secret), kept so a kill or a follow-up can find it.
    pub fn attempt_started(
        &self,
        agent_id: &str,
        attempt: i64,
        resource: Value,
    ) -> Result<(), ManagedError> {
        let text = serde_json::to_string(&resource)
            .map_err(|_| ManagedError::Invalid("resource is not JSON".into()))?;
        if text.len() > 4096 {
            return Err(ManagedError::Invalid("resource is too large".into()));
        }
        self.run(false, |c| {
            let n = c.tx.execute(
                "UPDATE attempts SET resource_json = ?3 WHERE agent_id = ?1 AND attempt = ?2
                 AND state != 'ended'",
                params![agent_id, attempt, text],
            )?;
            if n == 0 {
                return Err(ManagedError::NotFound);
            }
            Ok(())
        })
        .map(|_| ())
    }

    /// The runtime confirms an attempt's process is gone. An exit of the current attempt with no
    /// completion is a failure and follows the retry policy; an old attempt's exit only updates
    /// that attempt.
    pub fn attempt_exited(
        &self,
        agent_id: &str,
        attempt: i64,
        info: ExitInfo,
    ) -> Result<Vec<Effect>, ManagedError> {
        let reason = info.reason.as_deref().and_then(sanitize_reason);
        let exit = json!({
            "code": info.code,
            "killed": info.killed,
            "detail": info.detail.as_deref().map(|d| sanitize_line(d, 256)),
            "retryable": info.retryable,
            "ambiguousSubmission": info.ambiguous_submission,
            "reason": reason,
        })
        .to_string();
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            let att = load_attempt(c.conn(), agent_id, attempt)?.ok_or(ManagedError::NotFound)?;
            if att.state == "ended" {
                return Ok(());
            }
            c.tx.execute(
                "UPDATE attempts SET state = 'ended', end_reason = ?3, exit_json = ?4,
                    fenced_ms = COALESCE(fenced_ms, ?5)
                 WHERE agent_id = ?1 AND attempt = ?2",
                params![
                    agent_id,
                    attempt,
                    if info.killed { "killed" } else { "exited" },
                    exit,
                    c.now
                ],
            )?;
            if a.attempt != attempt {
                return Ok(());
            }
            c.mem.forget(&a.id);
            // The prompt may have been accepted: never resubmit. Otherwise a non-retryable exit
            // fails with its own reason. Only a retry-bound fence is overridden; a cancel or an
            // interruption in progress still ends as asked.
            let fail_reason = if info.ambiguous_submission {
                Some("submission_ambiguous".to_string())
            } else if !info.retryable {
                Some(reason.clone().unwrap_or_else(|| "not_retryable".into()))
            } else {
                None
            };
            match a.state {
                AgentState::Starting | AgentState::Working => {
                    let why = reason.as_deref().unwrap_or("backend_exit");
                    a.fence_next = Some("retry".into());
                    c.transition(&mut a, AgentState::Fencing, Some(why))?;
                    match fail_reason {
                        Some(r) => c.transition(&mut a, AgentState::Failed, Some(&r)),
                        None => c.resolve_fence(&mut a),
                    }
                }
                AgentState::Fencing => match fail_reason {
                    Some(r) if a.fence_next.as_deref() == Some("retry") => {
                        c.transition(&mut a, AgentState::Failed, Some(&r))
                    }
                    _ => c.resolve_fence(&mut a),
                },
                AgentState::CompletionPending => c.finish_completion(&mut a),
                _ => Ok(()),
            }
        })?;
        Ok(effects)
    }

    /// Start of the workspace-change fence: every non-terminal agent whose generation is not
    /// `current` (all of them for `None`) loses its authority and ends `interrupted` with reason
    /// `workspace_changed`. Nothing is retried or moved to another workspace.
    pub fn fence_workspace(&self, current: Option<i64>) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            c.interrupt_where("workspace_changed", "workspace changed", |a| {
                current != Some(a.generation)
            })
        })?;
        Ok(effects)
    }

    /// Crash recovery; call at gateway start before anything runs. Every non-terminal agent
    /// becomes `interrupted` (never resumed), every attempt is fenced and ended, claims are
    /// revoked. Committed completions are untouched. Returns the backend resources that may
    /// still be alive so the caller can reap them.
    pub fn recover(&self) -> Result<Vec<OrphanResource>, ManagedError> {
        let (orphans, _) = self.run(false, |c| {
            let mut orphans = Vec::new();
            let mut stmt = c.conn().prepare(
                "SELECT agent_id, attempt, resource_json FROM attempts
                 WHERE state != 'ended' AND resource_json IS NOT NULL ORDER BY agent_id, attempt",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (agent_id, attempt, json) = row?;
                if let Ok(resource) = serde_json::from_str(&json) {
                    orphans.push(OrphanResource {
                        agent_id,
                        attempt,
                        resource,
                    });
                }
            }
            drop(stmt);
            let live = load_agents(
                c.conn(),
                &format!("WHERE state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
                &[],
            )?;
            for mut a in live {
                record_event(
                    c.tx,
                    &a.id,
                    c.now,
                    "recover",
                    "gateway restarted; not resumed",
                )?;
                c.transition(&mut a, AgentState::Interrupted, Some("gateway_restart"))?;
            }
            c.tx.execute(
                "UPDATE attempts SET state = 'ended', end_reason = 'gateway_restart',
                    fenced_ms = COALESCE(fenced_ms, ?1) WHERE state != 'ended'",
                [c.now],
            )?;
            c.effects.clear();
            Ok::<_, ManagedError>(orphans)
        })?;
        Ok(orphans)
    }

    /// Deterministic timer pass: claim deadlines, inactivity, ceiling, cleanup deadline, backoff,
    /// idle TTL, completion drain, queue. Idempotent for a given instant.
    pub fn tick(&self) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            let live = load_agents(
                c.conn(),
                &format!("WHERE state NOT IN {TERMINAL_SQL} AND state != 'queued' ORDER BY rowid"),
                &[],
            )?;
            for mut a in live {
                c.tick_agent(&mut a)?;
            }
            c.sweep_orphans()?;
            prune(c.tx, c.now)?;
            Ok::<_, ManagedError>(())
        })?;
        Ok(effects)
    }

    /// Start queued agents that now fit, FIFO.
    pub fn drain_queue(&self) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |_| Ok::<_, ManagedError>(()))?;
        Ok(effects)
    }

    /// The runtime reports the in-flight operations of a completed turn are done.
    pub fn finish_completion(
        &self,
        agent_id: &str,
        attempt: i64,
    ) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.attempt == attempt && a.state == AgentState::CompletionPending {
                c.finish_completion(&mut a)?;
            }
            Ok::<_, ManagedError>(())
        })?;
        Ok(effects)
    }

    /// The provider showed activity (for example a streaming reply). Defers the inactivity
    /// timer, but never the absolute ceiling.
    pub fn hint_provider_activity(&self, agent_id: &str, attempt: i64) {
        let now = self.clock.now_ms();
        lock(&self.inner)
            .mem
            .hints
            .insert(agent_id.to_string(), (attempt, now));
    }

    /// The runtime reports how far the provider session of an attempt got. Recorded as one event
    /// line (a repeat of the previous phase is not recorded again, so the bounded event ring is
    /// not flooded). `generating` and `tool_active` are provider-activity hints that defer the
    /// inactivity timer; no phase ever counts as a completed MCP response or as a completion.
    pub fn attempt_progress(
        &self,
        agent_id: &str,
        attempt: i64,
        phase: AttemptPhase,
    ) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.state.is_terminal() || a.attempt != attempt {
                return Err(conflict("stale_attempt"));
            }
            let note = format!("attempt {attempt}: {}", phase.as_str());
            let last: Option<String> = c
                .conn()
                .query_row(
                    "SELECT note FROM events WHERE agent_id = ?1 AND kind = 'progress'
                     ORDER BY id DESC LIMIT 1",
                    [agent_id],
                    |r| r.get(0),
                )
                .optional()?;
            if last.as_deref() != Some(note.as_str()) {
                record_event(c.tx, agent_id, c.now, "progress", &note)?;
            }
            if phase.is_activity() {
                c.mem.hints.insert(agent_id.to_string(), (attempt, c.now));
            }
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    // ---- child side ------------------------------------------------------------------------

    /// The managed child a session is bound to (from a claim), whether the binding is still
    /// active, was fenced, or its agent has since been pruned (a tombstone remembers the session).
    /// A session that never claimed is `Ok(None)`. A storage failure is an error, never `None`: the
    /// gateway must deny the call then, because it cannot tell an owner session from a child's.
    pub fn session_binding(
        &self,
        key: &SessionKey,
    ) -> Result<Option<SessionBindingInfo>, ManagedError> {
        self.read(|conn, _| {
            let Some(att) = find_attempt_by_session(conn, key.hash())? else {
                return Ok(
                    find_tombstone(conn, key.hash())?.map(|agent_id| SessionBindingInfo {
                        agent_id,
                        attempt: 0,
                        active: false,
                    }),
                );
            };
            let Some(a) = load_agent(conn, &att.agent_id)? else {
                return Ok(Some(SessionBindingInfo {
                    agent_id: att.agent_id,
                    attempt: att.attempt,
                    active: false,
                }));
            };
            let active =
                att.state == "claimed" && a.attempt == att.attempt && !a.state.is_terminal();
            Ok(Some(SessionBindingInfo {
                agent_id: att.agent_id,
                attempt: att.attempt,
                active,
            }))
        })
    }

    /// Consume the one-time claim for the session that presents it. Atomic compare-and-consume;
    /// exactly one caller wins, and a session is bound at most once, ever.
    pub fn claim(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
    ) -> Result<ChildAuthority, ClaimError> {
        self.claim_diagnosed(key, agent_id, claim_secret)
            .map_err(|f| f.error)
    }

    /// [`Manager::claim`] with the private reason of a rejection, for privileged diagnostics only.
    pub fn claim_diagnosed(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
    ) -> Result<ChildAuthority, ClaimFailure> {
        self.claim_checked(key, agent_id, claim_secret, None)
    }

    /// [`Manager::claim_diagnosed`] for a claim that must come from one workspace: `expect` is the
    /// (workspace identity, generation) the claiming call runs in. A claim from anywhere else is
    /// rejected before the claim is consumed, inside the same transaction.
    pub fn claim_checked(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
        expect: Option<(&str, i64)>,
    ) -> Result<ChildAuthority, ClaimFailure> {
        let reject = |reason| ClaimFailure {
            error: ClaimError::Rejected,
            reason,
        };
        let hash = sha256_hex(claim_secret);
        let (auth, _) = self.run::<_, ClaimFailure>(false, |c| {
            let Some(mut a) =
                load_agent(c.conn(), agent_id).map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::UnknownAgent));
            };
            if let Some((workspace, generation)) = expect
                && (a.workspace_identity != workspace || a.generation != generation)
            {
                return Err(reject(ClaimReason::WorkspaceChanged));
            }
            if a.parent_session_hash.as_deref() == Some(key.hash()) {
                return Err(reject(ClaimReason::ParentSession));
            }
            let Some(att) = load_attempt(c.conn(), agent_id, a.attempt)
                .map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::WrongAttempt));
            };
            if let Some(bound) = find_attempt_by_session(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
            {
                let same = bound.agent_id == agent_id
                    && bound.attempt == a.attempt
                    && bound.state == "claimed";
                return Err(reject(if same {
                    ClaimReason::Reused
                } else {
                    ClaimReason::SessionBound
                }));
            }
            if find_tombstone(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
                .is_some()
            {
                return Err(reject(ClaimReason::SessionBound));
            }
            let n =
                c.tx.execute(
                    "UPDATE attempts SET state = 'claimed', claimed_ms = ?3, session_hash = ?4
                     WHERE agent_id = ?1 AND attempt = ?2 AND state = 'issued'
                       AND claim_hash = ?5 AND claim_expires_ms >= ?3
                       AND EXISTS (SELECT 1 FROM agents
                                   WHERE id = ?1 AND state = 'starting' AND attempt = ?2)",
                    params![agent_id, a.attempt, c.now, key.hash(), hash],
                )
                .map_err(|_| reject(ClaimReason::Storage))?;
            if n != 1 {
                let reason = if att.state == "claimed" {
                    ClaimReason::Reused
                } else if att.state != "issued" {
                    ClaimReason::Fenced
                } else if a.state != AgentState::Starting {
                    ClaimReason::State
                } else if att.claim_hash != hash {
                    ClaimReason::WrongSecret
                } else if c.now > att.claim_expires_ms {
                    ClaimReason::Expired
                } else {
                    ClaimReason::State
                };
                return Err(reject(reason));
            }
            c.tx.execute(
                "INSERT OR REPLACE INTO session_tombstones (session_hash, agent_id, ended_ms)
                 VALUES (?1, ?2, ?3)",
                params![key.hash(), agent_id, c.now],
            )
            .map_err(|_| reject(ClaimReason::Storage))?;
            a.last_activity_ms = c.now;
            c.transition(&mut a, AgentState::Working, None)
                .map_err(|_| reject(ClaimReason::Storage))?;
            Ok(authority_of(&a))
        })?;
        Ok(auth)
    }

    /// Authority of a child to make new calls, derived from stored state on every call: the
    /// session must be bound to the current claimed attempt and the agent `working`.
    pub fn authority(&self, key: &SessionKey) -> Result<ChildAuthority, AuthError> {
        let guard = lock(&self.inner);
        let (a, _) = child_rows(&guard.store.conn, key)?;
        if a.state != AgentState::Working {
            return Err(AuthError::NotWorking(a.state));
        }
        Ok(authority_of(&a))
    }

    /// Like [`Manager::authority`] but also valid while a completed turn drains (`completion_pending`), so operations
    /// already in flight can finish, and while the finished turn waits for a follow-up (`idle`), so an identical
    /// `agent_complete` retry that lands after the drain is still answered idempotently. The caller restricts what such a
    /// session may do to `agent_complete`.
    pub fn drain_authority(&self, key: &SessionKey) -> Result<ChildAuthority, AuthError> {
        let guard = lock(&self.inner);
        let (a, _) = child_rows(&guard.store.conn, key)?;
        let finished_turn = a.state == AgentState::Idle && a.completion.is_some();
        if !matches!(a.state, AgentState::Working | AgentState::CompletionPending) && !finished_turn
        {
            return Err(AuthError::NotWorking(a.state));
        }
        Ok(authority_of(&a))
    }

    /// Replace the checkpoint (<= 8 KiB). `if_revision` is the checkpoint revision the writer
    /// last saw. Returns the new checkpoint revision.
    pub fn checkpoint(
        &self,
        key: &SessionKey,
        text: &str,
        if_revision: Option<i64>,
    ) -> Result<i64, ManagedError> {
        if text.len() > MAX_CHECKPOINT_BYTES {
            return Err(ManagedError::Invalid("checkpoint is too large".into()));
        }
        let (rev, _) = self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            if if_revision.is_some_and(|r| r != a.checkpoint_rev) {
                return Err(conflict("stale_revision"));
            }
            a.checkpoint = Some(text.to_string());
            a.checkpoint_rev += 1;
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(a.checkpoint_rev)
        })?;
        Ok(rev)
    }

    /// Append a user-facing progress line (sanitized, secrets redacted, ring of 50).
    pub fn reasoning(&self, key: &SessionKey, text: &str) -> Result<(), ManagedError> {
        let clean = sanitize_line(text, MAX_REASONING_BYTES);
        if clean.is_empty() {
            return Err(ManagedError::Invalid("progress line is empty".into()));
        }
        self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            a.reasoning.push(ReasoningEntry {
                at: c.now,
                text: clean.clone(),
            });
            if a.reasoning.len() > REASONING_RING {
                let drop = a.reasoning.len() - REASONING_RING;
                a.reasoning.drain(..drop);
            }
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The one canonical completion of this turn, accepted only from the claimed session of the
    /// current attempt. Committed with the move to `completion_pending`; an identical repeat
    /// returns the stored completion, a different one conflicts.
    pub fn complete(
        &self,
        key: &SessionKey,
        input: CompleteInput,
    ) -> Result<Completion, ManagedError> {
        let status = CompletionStatus::parse(&input.status)
            .ok_or_else(|| ManagedError::Invalid("unknown completion status".into()))?;
        if input.summary.len() > MAX_COMPLETION_SUMMARY_BYTES {
            return Err(ManagedError::Invalid("summary is too large".into()));
        }
        if input.result_markdown.len() > MAX_COMPLETION_BODY_BYTES {
            return Err(ManagedError::Invalid("result is too large".into()));
        }
        // An empty report is not an outcome: the summary is always needed, and a `completed` turn
        // must carry the report itself (the other statuses may explain themselves in the summary).
        if input.summary.trim().is_empty() {
            return Err(ManagedError::Invalid("a completion needs a summary".into()));
        }
        if status == CompletionStatus::Completed && input.result_markdown.trim().is_empty() {
            return Err(ManagedError::Invalid(
                "a completed report needs resultMarkdown; use partial or blocked when there is none"
                    .into(),
            ));
        }
        let (done, _) = self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if let Some(existing) = &a.completion
                && existing.turn == a.turn
                && existing.attempt == a.attempt
            {
                let same = existing.status == status
                    && existing.summary == input.summary
                    && existing.result_markdown == input.result_markdown;
                return if same {
                    Ok(existing.clone())
                } else {
                    Err(conflict("completion_exists"))
                };
            }
            if a.completion.is_none()
                && a.completion_history.last().is_some_and(|prev| {
                    prev.status == status
                        && prev.summary == input.summary
                        && prev.result_markdown == input.result_markdown
                })
            {
                // verbatim repeat of the previous turn's answer for a turn that has none
                return Err(conflict("stale_completion"));
            }
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            let done = Completion {
                turn: a.turn,
                status,
                summary: input.summary.clone(),
                result_markdown: input.result_markdown.clone(),
                provenance: PROVENANCE.to_string(),
                attempt: a.attempt,
                at: c.now,
            };
            a.completion = Some(done.clone());
            a.last_activity_ms = c.now;
            c.transition(&mut a, AgentState::CompletionPending, None)?;
            Ok::<_, ManagedError>(done)
        })?;
        Ok(done)
    }

    /// A child's MCP call starts. Needs current (`working`) authority.
    pub fn call_started(&self, key: &SessionKey, op_id: &str) -> Result<(), ManagedError> {
        if op_id.is_empty() || op_id.len() > 64 {
            return Err(ManagedError::Invalid(
                "operation id must be 1..=64 bytes".into(),
            ));
        }
        self.read(|conn, mem| {
            let (a, _) = child_rows(conn, key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            mem.inflight
                .entry((a.id, a.attempt))
                .or_default()
                .insert(op_id.to_string());
            Ok(())
        })
    }

    /// A child's MCP call finished. Only this moves `last_completed_response`. Allowed while a
    /// completed turn drains.
    pub fn call_finished(
        &self,
        key: &SessionKey,
        op_id: &str,
        _outcome: CallOutcome,
    ) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if !matches!(a.state, AgentState::Working | AgentState::CompletionPending) {
                return Err(ManagedError::Unauthorized);
            }
            let slot = (a.id.clone(), a.attempt);
            if let Some(ops) = c.mem.inflight.get_mut(&slot) {
                ops.remove(op_id);
                if ops.is_empty() {
                    c.mem.inflight.remove(&slot);
                }
            }
            a.last_completed_response_ms = Some(c.now);
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// Calls of this session's attempt that started and have not finished.
    pub fn in_flight(&self, key: &SessionKey) -> usize {
        self.read(|conn, mem| {
            let (a, _) = child_rows(conn, key)?;
            Ok(mem.inflight.get(&(a.id, a.attempt)).map_or(0, HashSet::len))
        })
        .unwrap_or(0)
    }

    // ---- journal ---------------------------------------------------------------------------

    /// Record a fact the SERVER observed (never the child). Text is sanitized and clipped to
    /// 512 bytes; text that looks like a secret is refused.
    pub fn record_fact(
        &self,
        agent_id: &str,
        attempt: i64,
        fact: Fact,
    ) -> Result<(), ManagedError> {
        let trimmed = fact.text.trim();
        if trimmed.is_empty() {
            return Err(ManagedError::Invalid("fact is empty".into()));
        }
        if redact_secrets(trimmed) != trimmed {
            return Err(ManagedError::Invalid("fact looks like a secret".into()));
        }
        let flat = sanitize_line(trimmed, usize::MAX);
        let text = clip_bytes(&flat, super::journal::JOURNAL_FACT_BYTES).to_string();
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.state.is_terminal() || a.attempt != attempt {
                return Err(conflict("stale_attempt"));
            }
            push_fact(c.tx, agent_id, attempt, c.now, fact.kind, &text)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The facts kept for an agent, oldest first.
    pub fn facts(&self, agent_id: &str) -> Result<Vec<JournalEntry>, ManagedError> {
        self.read(|conn, _| Ok(load_facts(conn, agent_id)?))
    }

    // ---- views -----------------------------------------------------------------------------

    /// One agent as its controller sees it; a foreign or unknown id is `None`.
    pub fn get(&self, controller: &str, agent_id: &str) -> Option<Value> {
        self.read(|conn, _| Ok(load_agent(conn, agent_id)?))
            .ok()
            .flatten()
            .filter(|a| a.controller == controller)
            .map(|a| view(&a, false))
    }

    /// The controller's agents, oldest first.
    pub fn list(&self, controller: &str, filter: &ListFilter) -> Vec<Value> {
        self.list_rows(Some(controller), filter, false)
    }

    /// One agent for the local owner UI (any controller).
    pub fn owner_get(&self, agent_id: &str) -> Option<Value> {
        self.read(|conn, _| Ok(load_agent(conn, agent_id)?))
            .ok()
            .flatten()
            .map(|a| view(&a, true))
    }

    /// Every agent for the local owner UI.
    pub fn owner_list(&self, filter: &ListFilter) -> Vec<Value> {
        self.list_rows(None, filter, true)
    }

    fn list_rows(&self, controller: Option<&str>, filter: &ListFilter, owner: bool) -> Vec<Value> {
        self.read(|conn, _| Ok(load_agents(conn, "ORDER BY rowid", &[])?))
            .unwrap_or_default()
            .into_iter()
            .filter(|a| controller.is_none_or(|c| a.controller == c))
            .filter(|a| filter.state.is_none_or(|s| a.state == s))
            .filter(|a| {
                filter
                    .parent_id
                    .as_ref()
                    .is_none_or(|p| a.parent_id.as_ref() == Some(p))
            })
            .filter(|a| filter.root_id.as_ref().is_none_or(|r| &a.root_id == r))
            .filter(|a| !(filter.active_only && a.state.is_terminal()))
            .map(|a| view(&a, owner))
            .collect()
    }

    /// Agents that block deactivating the workspace: anything starting, working, completing,
    /// fencing or backing off, and `unknown` agents with a resource that was never confirmed gone.
    pub fn reconcile_blockers(&self) -> Result<Vec<Blocker>, ManagedError> {
        self.read(|conn, _| {
            let rows = load_agents(
                conn,
                "WHERE state IN ('starting','working','completion_pending','fencing','backoff','unknown')
                 ORDER BY rowid",
                &[],
            )?;
            let mut out = Vec::new();
            for a in rows {
                if a.state == AgentState::Unknown {
                    let live = load_attempts(conn, &a.id)?
                        .iter()
                        .any(|att| att.state != "ended" && att.resource_json.is_some());
                    if !live {
                        continue;
                    }
                }
                out.push(Blocker {
                    agent_id: a.id,
                    state: a.state,
                    backend: a.backend.id,
                    attempt: a.attempt,
                });
            }
            Ok(out)
        })
    }

    /// The state-change journal of an agent (bounded), oldest first, for diagnostics.
    pub fn events(&self, agent_id: &str) -> Result<Vec<(i64, String)>, ManagedError> {
        self.read(|conn, _| {
            let mut stmt =
                conn.prepare("SELECT at_ms, note FROM events WHERE agent_id = ?1 ORDER BY id")?;
            let rows = stmt.query_map([agent_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Record an owner-visible note for an agent (for example how its child connected). `kind` is a
    /// short lowercase code; the text is sanitized and clipped. Only the runtime calls this, never a child.
    pub fn record_note(&self, agent_id: &str, kind: &str, note: &str) -> Result<(), ManagedError> {
        let kind_ok = !kind.is_empty()
            && kind.len() <= 24
            && kind.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
        if !kind_ok {
            return Err(ManagedError::Invalid("note kind is not valid".into()));
        }
        let text = sanitize_line(note, 256);
        self.run(false, |c| {
            c.load(agent_id)?;
            record_event(c.tx, agent_id, c.now, kind, &text)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The newest journal line of `kind` for an agent, with its time.
    pub fn latest_event(
        &self,
        agent_id: &str,
        kind: &str,
    ) -> Result<Option<(i64, String)>, ManagedError> {
        self.read(|conn, _| {
            Ok(conn
                .query_row(
                    "SELECT at_ms, note FROM events WHERE agent_id = ?1 AND kind = ?2
                     ORDER BY id DESC LIMIT 1",
                    params![agent_id, kind],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?)
        })
    }
}
