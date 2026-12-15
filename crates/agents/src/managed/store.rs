//! SQLite persistence of managed agents. Raw secrets never reach this file: only SHA-256 hashes.

use super::journal::{FactKind, JOURNAL_FACTS, JournalEntry};
use super::model::{AgentState, BackendInfo, Completion, ReasoningEntry, parse_scopes, scopes_csv};
use super::routing::{AgentPolicy, AttemptUsage, Route};
use codemcp_protocol::Category;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, named_params, params};
use std::path::Path;

/// Highest schema version this build understands.
pub const SCHEMA_VERSION: i64 = 3;
/// Terminal agents kept.
pub const KEEP_TERMINAL: usize = 200;
/// Longest retention of a terminal agent.
pub const KEEP_MS: i64 = 7 * 24 * 3600 * 1000;
/// Events kept per agent.
pub const EVENTS_PER_AGENT: i64 = 200;
/// Shortest time a tombstone of a pruned agent is kept.
pub const TOMBSTONE_KEEP_MS: i64 = 30 * 24 * 3600 * 1000;
/// Most tombstones of pruned agents kept (the oldest go first, and only beyond [`TOMBSTONE_KEEP_MS`]).
pub const TOMBSTONE_MAX: i64 = 100_000;

/// Session tombstones: one row per session ever bound to a managed child. They outlive the agent and its attempts, so a
/// pruned child's session never becomes an owner session. `IF NOT EXISTS` because the table is also created on
/// databases opened before it existed (the schema has not shipped).
macro_rules! tombstones_sql {
    () => {
        "CREATE TABLE IF NOT EXISTS session_tombstones (
    session_hash TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    ended_ms INTEGER NOT NULL
);
"
    };
}

/// The schema (version 1; it has never shipped in another shape, so it changes in place).
pub const SCHEMA_V1: &str = concat!(
    "
CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    root_id TEXT NOT NULL,
    depth INTEGER NOT NULL,
    controller TEXT NOT NULL,
    backend_id TEXT NOT NULL,
    backend_json TEXT NOT NULL,
    workspace_identity TEXT NOT NULL,
    generation INTEGER NOT NULL,
    scopes TEXT NOT NULL,
    task_prompt_hash TEXT NOT NULL,
    task_prompt TEXT NOT NULL,
    turn_message TEXT,
    summary TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL,
    turn INTEGER NOT NULL,
    turn_first_attempt INTEGER NOT NULL,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    state_since_ms INTEGER NOT NULL,
    last_activity_ms INTEGER NOT NULL,
    last_completed_response_ms INTEGER,
    status_reason TEXT,
    idempotency_key TEXT,
    completion_json TEXT,
    checkpoint TEXT,
    checkpoint_rev INTEGER NOT NULL DEFAULT 0,
    reasoning_json TEXT NOT NULL DEFAULT '[]',
    backoff_until_ms INTEGER,
    fence_next TEXT,
    parent_session_hash TEXT,
    completion_history_json TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX agents_idem ON agents(controller, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX agents_state ON agents(state);
CREATE INDEX agents_parent ON agents(parent_id);
CREATE TABLE attempts (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    claim_hash TEXT NOT NULL,
    claim_expires_ms INTEGER NOT NULL,
    claimed_ms INTEGER,
    session_hash TEXT,
    state TEXT NOT NULL,
    started_ms INTEGER NOT NULL,
    fenced_ms INTEGER,
    resource_json TEXT,
    end_reason TEXT,
    exit_json TEXT,
    PRIMARY KEY (agent_id, attempt)
);
CREATE UNIQUE INDEX attempts_session ON attempts(session_hash) WHERE session_hash IS NOT NULL;
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    note TEXT NOT NULL
);
CREATE INDEX events_agent ON events(agent_id, id);
CREATE TABLE journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL
);
CREATE INDEX journal_agent ON journal(agent_id, id);
",
    tombstones_sql!()
);

/// Version 2: the candidate backends and the policy of an agent, the backend and route of an
/// attempt, and the usage an attempt accumulated.
pub const SCHEMA_V2: &str = "
ALTER TABLE agents ADD COLUMN candidates_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agents ADD COLUMN policy_json TEXT;
ALTER TABLE attempts ADD COLUMN backend_id TEXT;
ALTER TABLE attempts ADD COLUMN route_json TEXT;
CREATE TABLE attempt_usage (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    usage_json TEXT NOT NULL,
    PRIMARY KEY (agent_id, attempt)
);
";

/// Version 3: what a spawn asked of its backend (model, effort, workload, budget), as JSON.
pub const SCHEMA_V3: &str = "
ALTER TABLE agents ADD COLUMN options_json TEXT;
";

/// Migration `n` (1-based) upgrades a database from version `n-1`.
const MIGRATIONS: [&str; 3] = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3];

/// Why the store could not be opened or used.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum StoreError {
    /// The file is not a usable database; the caller quarantines it.
    #[error("managed agent database is damaged")]
    Corrupt,
    /// The database was written by a newer version; it is left untouched.
    #[error("managed agent database is newer than this build (schema {0})")]
    Newer(i64),
    /// Any other storage failure.
    #[error("managed agent storage error")]
    Storage,
}

fn map_open(e: rusqlite::Error) -> StoreError {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    match e.sqlite_error_code() {
        Some(NotADatabase | DatabaseCorrupt) => StoreError::Corrupt,
        _ => StoreError::Storage,
    }
}

/// The database.
pub struct Store {
    pub(crate) conn: Connection,
}

impl Store {
    /// Open (creating and migrating in place) the database at `path`.
    pub fn open(path: &Path) -> Result<Store, StoreError> {
        let conn = Connection::open(path).map_err(map_open)?;
        Store::init(conn)
    }

    /// An in-memory database, for tests that do not reopen.
    pub fn open_in_memory() -> Result<Store, StoreError> {
        Store::init(Connection::open_in_memory().map_err(map_open)?)
    }

    fn init(mut conn: Connection) -> Result<Store, StoreError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(map_open)?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(map_open)?;
        if version > SCHEMA_VERSION {
            return Err(StoreError::Newer(version));
        }
        let _: String = conn
            .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
            .map_err(map_open)?;
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(map_open)?;
        conn.pragma_update(None, "foreign_keys", true)
            .map_err(map_open)?;
        for (i, sql) in MIGRATIONS.iter().enumerate() {
            let target = i as i64 + 1;
            if version >= target {
                continue;
            }
            let tx = conn.transaction().map_err(map_open)?;
            tx.execute_batch(sql).map_err(map_open)?;
            tx.pragma_update(None, "user_version", target)
                .map_err(map_open)?;
            tx.commit().map_err(map_open)?;
        }
        conn.execute_batch(tombstones_sql!()).map_err(map_open)?;
        Ok(Store { conn })
    }
}

/// A persisted agent.
#[derive(Debug, Clone)]
pub(crate) struct AgentRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub root_id: String,
    pub depth: i64,
    pub controller: String,
    pub backend: BackendInfo,
    pub workspace_identity: String,
    pub generation: i64,
    pub scopes: Vec<Category>,
    pub task_prompt_hash: String,
    pub task_prompt: String,
    pub turn_message: Option<String>,
    pub summary: String,
    pub state: AgentState,
    pub revision: i64,
    pub attempt: i64,
    pub max_attempts: i64,
    pub turn: i64,
    pub turn_first_attempt: i64,
    pub created_ms: i64,
    pub updated_ms: i64,
    pub state_since_ms: i64,
    pub last_activity_ms: i64,
    pub last_completed_response_ms: Option<i64>,
    pub status_reason: Option<String>,
    pub idempotency_key: Option<String>,
    pub completion: Option<Completion>,
    pub checkpoint: Option<String>,
    pub checkpoint_rev: i64,
    pub reasoning: Vec<ReasoningEntry>,
    pub backoff_until_ms: Option<i64>,
    pub fence_next: Option<String>,
    pub parent_session_hash: Option<String>,
    pub completion_history: Vec<Completion>,
    /// Backends this agent may run on, in the owner's order; `backend` is always one of them.
    pub candidates: Vec<BackendInfo>,
    /// Extra restrictions beyond the scopes; fixed at spawn.
    pub policy: Option<AgentPolicy>,
    /// What the spawn asked of the backend; fixed at spawn.
    pub options: Option<serde_json::Value>,
}

/// A persisted attempt.
#[derive(Debug, Clone)]
pub(crate) struct AttemptRow {
    pub agent_id: String,
    pub attempt: i64,
    pub claim_hash: String,
    pub claim_expires_ms: i64,
    pub claimed_ms: Option<i64>,
    pub state: String,
    pub started_ms: i64,
    pub resource_json: Option<String>,
    pub backend_id: Option<String>,
    pub route: Option<Route>,
}

const AGENT_COLS: &str = "id, parent_id, root_id, depth, controller, backend_json, \
    workspace_identity, generation, scopes, task_prompt_hash, task_prompt, turn_message, summary, \
    state, revision, attempt, max_attempts, turn, turn_first_attempt, created_ms, updated_ms, \
    state_since_ms, last_activity_ms, last_completed_response_ms, status_reason, idempotency_key, \
    completion_json, checkpoint, checkpoint_rev, reasoning_json, backoff_until_ms, fence_next, \
    parent_session_hash, completion_history_json, candidates_json, policy_json, options_json";

const ATTEMPT_COLS: &str = "agent_id, attempt, claim_hash, claim_expires_ms, claimed_ms, state, \
    started_ms, resource_json, backend_id, route_json";

fn bad() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn agent_from_row(r: &Row<'_>) -> rusqlite::Result<AgentRow> {
    let backend_json: String = r.get(5)?;
    let scopes: String = r.get(8)?;
    let state: String = r.get(13)?;
    let completion_json: Option<String> = r.get(26)?;
    let reasoning_json: String = r.get(29)?;
    let history_json: String = r.get(33)?;
    let candidates_json: String = r.get(34)?;
    let policy_json: Option<String> = r.get(35)?;
    let options_json: Option<String> = r.get(36)?;
    let backend: BackendInfo = serde_json::from_str(&backend_json).map_err(|_| bad())?;
    let mut candidates: Vec<BackendInfo> =
        serde_json::from_str(&candidates_json).map_err(|_| bad())?;
    if candidates.is_empty() {
        candidates.push(backend.clone());
    }
    Ok(AgentRow {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        root_id: r.get(2)?,
        depth: r.get(3)?,
        controller: r.get(4)?,
        backend,
        workspace_identity: r.get(6)?,
        generation: r.get(7)?,
        scopes: parse_scopes(&scopes).ok_or_else(bad)?,
        task_prompt_hash: r.get(9)?,
        task_prompt: r.get(10)?,
        turn_message: r.get(11)?,
        summary: r.get(12)?,
        state: AgentState::parse(&state).ok_or_else(bad)?,
        revision: r.get(14)?,
        attempt: r.get(15)?,
        max_attempts: r.get(16)?,
        turn: r.get(17)?,
        turn_first_attempt: r.get(18)?,
        created_ms: r.get(19)?,
        updated_ms: r.get(20)?,
        state_since_ms: r.get(21)?,
        last_activity_ms: r.get(22)?,
        last_completed_response_ms: r.get(23)?,
        status_reason: r.get(24)?,
        idempotency_key: r.get(25)?,
        completion: match completion_json {
            Some(j) => Some(serde_json::from_str(&j).map_err(|_| bad())?),
            None => None,
        },
        checkpoint: r.get(27)?,
        checkpoint_rev: r.get(28)?,
        reasoning: serde_json::from_str(&reasoning_json).map_err(|_| bad())?,
        backoff_until_ms: r.get(30)?,
        fence_next: r.get(31)?,
        parent_session_hash: r.get(32)?,
        completion_history: serde_json::from_str(&history_json).map_err(|_| bad())?,
        candidates,
        policy: match policy_json {
            Some(j) => Some(serde_json::from_str(&j).map_err(|_| bad())?),
            None => None,
        },
        options: match options_json {
            Some(j) => Some(serde_json::from_str(&j).map_err(|_| bad())?),
            None => None,
        },
    })
}

fn attempt_from_row(r: &Row<'_>) -> rusqlite::Result<AttemptRow> {
    let route_json: Option<String> = r.get(9)?;
    Ok(AttemptRow {
        agent_id: r.get(0)?,
        attempt: r.get(1)?,
        claim_hash: r.get(2)?,
        claim_expires_ms: r.get(3)?,
        claimed_ms: r.get(4)?,
        state: r.get(5)?,
        started_ms: r.get(6)?,
        resource_json: r.get(7)?,
        backend_id: r.get(8)?,
        route: match route_json {
            Some(j) => Some(serde_json::from_str(&j).map_err(|_| bad())?),
            None => None,
        },
    })
}

pub(crate) fn load_agent(conn: &Connection, id: &str) -> rusqlite::Result<Option<AgentRow>> {
    conn.query_row(
        &format!("SELECT {AGENT_COLS} FROM agents WHERE id = ?1"),
        [id],
        agent_from_row,
    )
    .optional()
}

pub(crate) fn load_agents(
    conn: &Connection,
    where_sql: &str,
    args: &[&dyn rusqlite::ToSql],
) -> rusqlite::Result<Vec<AgentRow>> {
    let mut stmt = conn.prepare(&format!("SELECT {AGENT_COLS} FROM agents {where_sql}"))?;
    let rows = stmt.query_map(args, agent_from_row)?;
    rows.collect()
}

pub(crate) fn insert_agent(tx: &Transaction<'_>, a: &AgentRow) -> rusqlite::Result<()> {
    let backend_json = serde_json::to_string(&a.backend).map_err(|_| bad())?;
    let candidates_json = serde_json::to_string(&a.candidates).map_err(|_| bad())?;
    let policy_json = match &a.policy {
        Some(p) => Some(serde_json::to_string(p).map_err(|_| bad())?),
        None => None,
    };
    let options_json = match &a.options {
        Some(o) => Some(serde_json::to_string(o).map_err(|_| bad())?),
        None => None,
    };
    tx.execute(
        "INSERT INTO agents (id, parent_id, root_id, depth, controller, backend_id, backend_json,
            workspace_identity, generation, scopes, task_prompt_hash, task_prompt, turn_message,
            summary, state, revision, attempt, max_attempts, turn, turn_first_attempt, created_ms,
            updated_ms, state_since_ms, last_activity_ms, idempotency_key, parent_session_hash,
            candidates_json, policy_json, options_json)
         VALUES (:id, :parent_id, :root_id, :depth, :controller, :backend_id, :backend_json,
            :workspace, :generation, :scopes, :hash, :prompt, :turn_message, :summary, :state,
            :revision, :attempt, :max_attempts, :turn, :turn_first, :created, :updated, :since,
            :activity, :idem, :parent_session, :candidates, :policy, :options)",
        named_params! {
            ":id": a.id, ":parent_id": a.parent_id, ":root_id": a.root_id, ":depth": a.depth,
            ":controller": a.controller, ":backend_id": a.backend.id, ":backend_json": backend_json,
            ":workspace": a.workspace_identity, ":generation": a.generation,
            ":scopes": scopes_csv(&a.scopes), ":hash": a.task_prompt_hash,
            ":prompt": a.task_prompt, ":turn_message": a.turn_message, ":summary": a.summary,
            ":state": a.state.as_str(), ":revision": a.revision, ":attempt": a.attempt,
            ":max_attempts": a.max_attempts, ":turn": a.turn, ":turn_first": a.turn_first_attempt,
            ":created": a.created_ms, ":updated": a.updated_ms, ":since": a.state_since_ms,
            ":activity": a.last_activity_ms, ":idem": a.idempotency_key,
            ":parent_session": a.parent_session_hash,
            ":candidates": candidates_json, ":policy": policy_json, ":options": options_json,
        },
    )?;
    Ok(())
}

/// Write every mutable column and bump the revision.
pub(crate) fn save_agent(tx: &Transaction<'_>, a: &mut AgentRow, now: i64) -> rusqlite::Result<()> {
    a.revision += 1;
    a.updated_ms = now;
    let completion = match &a.completion {
        Some(c) => Some(serde_json::to_string(c).map_err(|_| bad())?),
        None => None,
    };
    let reasoning = serde_json::to_string(&a.reasoning).map_err(|_| bad())?;
    let history = serde_json::to_string(&a.completion_history).map_err(|_| bad())?;
    let backend_json = serde_json::to_string(&a.backend).map_err(|_| bad())?;
    tx.execute(
        "UPDATE agents SET backend_id = :backend_id, backend_json = :backend_json,
            turn_message = :turn_message, state = :state, revision = :revision,
            attempt = :attempt, turn = :turn, turn_first_attempt = :turn_first,
            updated_ms = :updated, state_since_ms = :since, last_activity_ms = :activity,
            last_completed_response_ms = :last_resp, status_reason = :reason,
            completion_json = :completion, checkpoint = :checkpoint, checkpoint_rev = :cp_rev,
            reasoning_json = :reasoning, backoff_until_ms = :backoff, fence_next = :fence_next,
            completion_history_json = :history
         WHERE id = :id",
        named_params! {
            ":id": a.id, ":turn_message": a.turn_message, ":state": a.state.as_str(),
            ":revision": a.revision, ":attempt": a.attempt, ":turn": a.turn,
            ":turn_first": a.turn_first_attempt, ":updated": a.updated_ms,
            ":since": a.state_since_ms, ":activity": a.last_activity_ms,
            ":last_resp": a.last_completed_response_ms, ":reason": a.status_reason,
            ":completion": completion, ":checkpoint": a.checkpoint, ":cp_rev": a.checkpoint_rev,
            ":reasoning": reasoning, ":backoff": a.backoff_until_ms,
            ":fence_next": a.fence_next, ":history": history,
            ":backend_id": a.backend.id, ":backend_json": backend_json,
        },
    )?;
    Ok(())
}

pub(crate) fn load_attempt(
    conn: &Connection,
    agent_id: &str,
    attempt: i64,
) -> rusqlite::Result<Option<AttemptRow>> {
    conn.query_row(
        &format!("SELECT {ATTEMPT_COLS} FROM attempts WHERE agent_id = ?1 AND attempt = ?2"),
        params![agent_id, attempt],
        attempt_from_row,
    )
    .optional()
}

pub(crate) fn load_attempts(
    conn: &Connection,
    agent_id: &str,
) -> rusqlite::Result<Vec<AttemptRow>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {ATTEMPT_COLS} FROM attempts WHERE agent_id = ?1 ORDER BY attempt"
    ))?;
    let rows = stmt.query_map([agent_id], attempt_from_row)?;
    rows.collect()
}

/// The attempt a session was bound to, if any (live, fenced or ended).
pub(crate) fn find_attempt_by_session(
    conn: &Connection,
    session_hash: &str,
) -> rusqlite::Result<Option<AttemptRow>> {
    conn.query_row(
        &format!("SELECT {ATTEMPT_COLS} FROM attempts WHERE session_hash = ?1"),
        [session_hash],
        attempt_from_row,
    )
    .optional()
}

pub(crate) fn insert_attempt(
    tx: &Transaction<'_>,
    agent_id: &str,
    attempt: i64,
    claim_hash: &str,
    claim_expires_ms: i64,
    started_ms: i64,
    backend_id: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO attempts (agent_id, attempt, claim_hash, claim_expires_ms, state, started_ms,
            backend_id)
         VALUES (?1, ?2, ?3, ?4, 'issued', ?5, ?6)",
        params![
            agent_id,
            attempt,
            claim_hash,
            claim_expires_ms,
            started_ms,
            backend_id
        ],
    )?;
    Ok(())
}

/// Record where an attempt ran. `false` when the attempt does not exist.
pub(crate) fn set_attempt_route(
    tx: &Transaction<'_>,
    agent_id: &str,
    attempt: i64,
    route: &Route,
) -> rusqlite::Result<bool> {
    let json = serde_json::to_string(route).map_err(|_| bad())?;
    Ok(tx.execute(
        "UPDATE attempts SET route_json = ?3 WHERE agent_id = ?1 AND attempt = ?2",
        params![agent_id, attempt, json],
    )? > 0)
}

/// Usage accumulated by an attempt (zero when none was reported).
pub(crate) fn load_attempt_usage(
    conn: &Connection,
    agent_id: &str,
    attempt: i64,
) -> rusqlite::Result<AttemptUsage> {
    let json: Option<String> = conn
        .query_row(
            "SELECT usage_json FROM attempt_usage WHERE agent_id = ?1 AND attempt = ?2",
            params![agent_id, attempt],
            |r| r.get(0),
        )
        .optional()?;
    match json {
        Some(j) => serde_json::from_str(&j).map_err(|_| bad()),
        None => Ok(AttemptUsage::default()),
    }
}

/// Add a usage report to an attempt.
pub(crate) fn add_attempt_usage(
    tx: &Transaction<'_>,
    agent_id: &str,
    attempt: i64,
    usage: &AttemptUsage,
) -> rusqlite::Result<()> {
    let mut total = load_attempt_usage(tx, agent_id, attempt)?;
    total.add(usage);
    let json = serde_json::to_string(&total).map_err(|_| bad())?;
    tx.execute(
        "INSERT INTO attempt_usage (agent_id, attempt, usage_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(agent_id, attempt) DO UPDATE SET usage_json = excluded.usage_json",
        params![agent_id, attempt, json],
    )?;
    Ok(())
}

/// Revoke every live attempt of an agent (`issued|claimed` -> `fenced`).
pub(crate) fn fence_live_attempts(
    tx: &Transaction<'_>,
    agent_id: &str,
    now: i64,
) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE attempts SET state = 'fenced', fenced_ms = ?2
         WHERE agent_id = ?1 AND state IN ('issued', 'claimed')",
        params![agent_id, now],
    )
}

pub(crate) fn record_event(
    tx: &Transaction<'_>,
    agent_id: &str,
    now: i64,
    kind: &str,
    note: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO events (agent_id, at_ms, kind, note) VALUES (?1, ?2, ?3, ?4)",
        params![agent_id, now, kind, note],
    )?;
    tx.execute(
        "DELETE FROM events WHERE agent_id = ?1 AND id <= (
            SELECT id FROM events WHERE agent_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)",
        params![agent_id, EVENTS_PER_AGENT],
    )?;
    Ok(())
}

pub(crate) fn push_fact(
    tx: &Transaction<'_>,
    agent_id: &str,
    attempt: i64,
    now: i64,
    kind: FactKind,
    text: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO journal (agent_id, attempt, at_ms, kind, text) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![agent_id, attempt, now, kind.as_str(), text],
    )?;
    tx.execute(
        "DELETE FROM journal WHERE agent_id = ?1 AND id <= (
            SELECT id FROM journal WHERE agent_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)",
        params![agent_id, JOURNAL_FACTS as i64],
    )?;
    Ok(())
}

pub(crate) fn load_facts(conn: &Connection, agent_id: &str) -> rusqlite::Result<Vec<JournalEntry>> {
    let mut stmt = conn.prepare(
        "SELECT kind, text, attempt, at_ms FROM journal WHERE agent_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([agent_id], |r| {
        let kind: String = r.get(0)?;
        Ok(JournalEntry {
            kind: FactKind::parse(&kind).ok_or_else(bad)?,
            text: r.get(1)?,
            attempt: r.get(2)?,
            at: r.get(3)?,
        })
    })?;
    rows.collect()
}

/// Delete terminal agents past the retention age or beyond the newest [`KEEP_TERMINAL`]. The sessions that were bound
/// to a deleted agent stay as tombstones (their clock restarts now); tombstones of agents that no longer exist are
/// dropped once older than [`TOMBSTONE_KEEP_MS`] and beyond the newest [`TOMBSTONE_MAX`].
pub(crate) fn prune(tx: &Transaction<'_>, now: i64) -> rusqlite::Result<()> {
    const TERMINAL: &str =
        "('completed','partial','blocked','cancelled','failed','interrupted','unknown')";
    let victims: Vec<String> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT id FROM agents WHERE state IN {TERMINAL} AND (updated_ms < ?1 OR id NOT IN (
                SELECT id FROM agents WHERE state IN {TERMINAL}
                ORDER BY updated_ms DESC, rowid DESC LIMIT ?2))"
        ))?;
        stmt.query_map(params![now - KEEP_MS, KEEP_TERMINAL as i64], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    for id in &victims {
        tx.execute(
            "INSERT INTO session_tombstones (session_hash, agent_id, ended_ms)
             SELECT session_hash, agent_id, ?2 FROM attempts
             WHERE agent_id = ?1 AND session_hash IS NOT NULL
             ON CONFLICT(session_hash) DO UPDATE SET ended_ms = excluded.ended_ms",
            params![id, now],
        )?;
        tx.execute("DELETE FROM agents WHERE id = ?1", [id])?;
    }
    tx.execute(
        "DELETE FROM session_tombstones
         WHERE ended_ms < ?1 AND agent_id NOT IN (SELECT id FROM agents)",
        [now - TOMBSTONE_KEEP_MS],
    )?;
    tx.execute(
        "DELETE FROM session_tombstones
         WHERE agent_id NOT IN (SELECT id FROM agents) AND ended_ms < ?1 AND session_hash NOT IN (
            SELECT session_hash FROM session_tombstones ORDER BY ended_ms DESC, rowid DESC LIMIT ?2)",
        params![now - TOMBSTONE_KEEP_MS, TOMBSTONE_MAX],
    )?;
    Ok(())
}

/// The agent a session was ever bound to, if any (survives pruning of the agent).
pub(crate) fn find_tombstone(
    conn: &Connection,
    session_hash: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT agent_id FROM session_tombstones WHERE session_hash = ?1",
        [session_hash],
        |r| r.get(0),
    )
    .optional()
}

/// Completions of earlier turns kept per agent.
const HISTORY_KEPT: usize = 20;

impl AgentRow {
    /// A new turn begins: the finished turn's completion moves into the bounded history.
    pub(crate) fn archive_completion(&mut self) {
        if let Some(done) = self.completion.take() {
            self.completion_history.push(done);
            if self.completion_history.len() > HISTORY_KEPT {
                let drop = self.completion_history.len() - HISTORY_KEPT;
                self.completion_history.drain(..drop);
            }
        }
    }
}
