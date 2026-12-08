//! Scheduler, persistence and the JSON method surface.

use crate::backend::{AgentBackend, Mode, TurnOutcome, TurnRequest};
use crate::isolation;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::sync::Notify;

/// Failure kinds, mapped to protocol codes by callers.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AgentError {
    /// Bad input.
    #[error("{0}")]
    Invalid(String),
    /// Unknown agent, or one owned by somebody else (indistinguishable on purpose).
    #[error("no such agent")]
    NotFound,
    /// The state does not allow this (stale revision, terminal agent, limits).
    #[error("{0}")]
    Conflict(String),
    /// Storage failure.
    #[error("agent storage error")]
    Storage,
}

impl AgentError {
    /// Protocol error code name.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) | Self::NotFound => "InvalidRequest",
            Self::Conflict(_) => "Conflict",
            Self::Storage => "Internal",
        }
    }
}

impl From<rusqlite::Error> for AgentError {
    fn from(_: rusqlite::Error) -> Self {
        AgentError::Storage
    }
}

/// Engine limits and backends.
pub struct Config {
    /// Agents running at once across all backends.
    pub max_parallel: usize,
    /// Agents running at once per backend.
    pub per_backend: usize,
    /// Agents waiting for a slot.
    pub max_queue: usize,
    /// Child levels below a root agent (1 = a root agent may have children, they may not).
    pub max_depth: i64,
    /// Default time limit of one turn.
    pub default_timeout: Duration,
    /// Terminal agents kept as history.
    pub history: usize,
    /// Backends by id.
    pub backends: Vec<Arc<dyn AgentBackend>>,
    /// Scratch directory (outside the project).
    pub scratch: PathBuf,
}

impl Config {
    /// Conservative defaults.
    pub fn new(backends: Vec<Arc<dyn AgentBackend>>, scratch: PathBuf) -> Self {
        Self {
            max_parallel: 4,
            per_backend: 2,
            max_queue: 16,
            max_depth: 1,
            default_timeout: Duration::from_secs(900),
            history: 100,
            backends,
            scratch,
        }
    }
}

const SCHEMA: &str = "
CREATE TABLE agents(
  rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, parent_id TEXT, controller TEXT NOT NULL,
  backend TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('read','write')),
  state TEXT NOT NULL CHECK(state IN ('queued','starting','working','idle','completed','failed','cancelled','interrupted')),
  revision INTEGER NOT NULL, depth INTEGER NOT NULL, workspace_identity TEXT NOT NULL, generation INTEGER NOT NULL,
  root_index INTEGER NOT NULL DEFAULT 0, prompt_preview TEXT NOT NULL, prompt_hash TEXT NOT NULL, idempotency_key TEXT,
  claims TEXT NOT NULL DEFAULT '[]', session_ref TEXT, turn_count INTEGER NOT NULL DEFAULT 0, timeout_ms INTEGER NOT NULL,
  result TEXT, error TEXT, status_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1, output_schema TEXT, result_json TEXT,
  isolation TEXT NOT NULL DEFAULT 'none' CHECK(isolation IN ('none','worktree')),
  worktree_state TEXT NOT NULL DEFAULT 'none' CHECK(worktree_state IN ('none','active','ready','uncertain','integrated','discarded')),
  base_sha TEXT, baseline_tree TEXT, worktree_path TEXT, changes TEXT,
  UNIQUE(controller, idempotency_key)
);
CREATE INDEX agents_controller ON agents(controller, rowid);
CREATE TABLE events(rowid INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX events_agent ON events(agent_id, rowid);
";

const COLS: &str = "id, parent_id, controller, backend, mode, state, revision, depth, workspace_identity, generation, root_index, prompt_preview, idempotency_key, claims, session_ref, turn_count, timeout_ms, result, error, status_message, created_at, updated_at, attempt, result_json, isolation, worktree_state, base_sha, changes";
const MAX_PROMPT: usize = 16_384;
const MAX_RESULT: usize = 64 * 1024;
const MAX_EVENTS: i64 = 200;
const MAX_PENDING: usize = 10;
const TERMINAL: [&str; 4] = ["completed", "failed", "cancelled", "interrupted"];
const TTL_MS: i64 = 24 * 3600 * 1000;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    format!(
        "agent-{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    )
}

fn clip(s: &str, n: usize) -> String {
    if s.len() <= n {
        return s.to_owned();
    }
    let mut end = n;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

fn iso(ms: i64) -> String {
    // civil-from-days (Howard Hinnant); avoids a date dependency for one timestamp format
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Relative, forward-slash path claims; absolute paths, traversal and odd characters are refused.
fn valid_claim(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 512
        && !p.starts_with('/')
        && !p.contains('\\')
        && !p.contains(':')
        && !p.chars().any(char::is_control)
        && p.trim_end_matches('/')
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}

fn norm(p: &str) -> String {
    p.trim_end_matches('/').to_owned()
}

fn overlaps(a: &[String], b: &[String]) -> bool {
    a.iter().any(|x| {
        b.iter()
            .any(|y| x == y || x.starts_with(&format!("{y}/")) || y.starts_with(&format!("{x}/")))
    })
}

#[derive(Clone, Copy)]
enum Reason {
    Cancel = 1,
    Interrupt = 2,
}

struct Run {
    cancel: Arc<Notify>,
    reason: Arc<AtomicU8>,
    backend: String,
    generation: i64,
    mode: Mode,
    claims: Vec<String>,
}

struct Inner {
    db: Mutex<Connection>,
    cfg: Config,
    identity: String,
    handle: Handle,
    running: Mutex<HashMap<String, Run>>,
    /// Prompts waiting for their first turn and ordered follow-up messages. Memory only: never persisted, never replayed.
    prompts: Mutex<HashMap<String, String>>,
    pending: Mutex<HashMap<String, VecDeque<String>>>,
    /// Serializes scheduling: the capacity check and the start must be one atomic step, or two callers can both see a free slot.
    sched: Mutex<()>,
    /// Current binding set by the host for each call.
    ctx: Mutex<(i64, Vec<PathBuf>)>,
}

/// The agent engine for one workspace identity.
pub struct Engine {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Engine {
    /// Opens the database, marks anything that was running as interrupted (never resumed) and prunes old history.
    pub fn open(
        path: &Path,
        identity: &str,
        cfg: Config,
        handle: Handle,
    ) -> Result<Self, AgentError> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v > 1 {
            return Err(AgentError::Conflict(
                "the agent database was written by a newer version".into(),
            ));
        }
        if v == 0 {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(SCHEMA)?;
            tx.execute_batch("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
            tx.execute(
                "INSERT INTO meta VALUES('workspace_identity', ?1)",
                [identity],
            )?;
            tx.pragma_update(None, "user_version", 1)?;
            tx.commit()?;
        } else {
            let stored: Option<String> = conn
                .query_row(
                    "SELECT value FROM meta WHERE key='workspace_identity'",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            if stored.as_deref() != Some(identity) {
                return Err(AgentError::Invalid(
                    "this database belongs to a different workspace".into(),
                ));
            }
        }
        // A copy an interrupted agent was writing in may hold half-finished work: kept, but never presented as ready.
        conn.execute("UPDATE agents SET worktree_state='uncertain' WHERE worktree_state='active' AND state IN ('queued','starting','working')", [])?;
        // Crash recovery: the effects of whatever was running are unknown, so it is recorded as such and never replayed.
        conn.execute(
            "UPDATE agents SET state='interrupted', revision=revision+1, updated_at=?1, status_message='The editor stopped while this agent was running; its effects are unknown and it was not restarted.' WHERE state IN ('queued','starting','working')",
            [now_ms()],
        )?;
        let e = Self {
            inner: Arc::new(Inner {
                db: Mutex::new(conn),
                cfg,
                identity: identity.to_owned(),
                handle,
                running: Mutex::default(),
                prompts: Mutex::default(),
                pending: Mutex::default(),
                sched: Mutex::new(()),
                ctx: Mutex::new((-1, Vec::new())),
            }),
        };
        e.prune();
        Ok(e)
    }

    fn prune(&self) {
        let db = lock(&self.inner.db);
        let _ = db.execute("DELETE FROM agents WHERE state IN ('completed','failed','cancelled','interrupted') AND worktree_state NOT IN ('active','ready','uncertain') AND updated_at < ?1", [now_ms() - TTL_MS]);
        let _ = db.execute(
            "DELETE FROM agents WHERE state IN ('completed','failed','cancelled','interrupted') AND worktree_state NOT IN ('active','ready','uncertain') AND rowid NOT IN (SELECT rowid FROM agents WHERE state IN ('completed','failed','cancelled','interrupted') ORDER BY rowid DESC LIMIT ?1)",
            [i64::try_from(self.inner.cfg.history).unwrap_or(100)],
        );
        let _ = db.execute(
            "DELETE FROM events WHERE agent_id NOT IN (SELECT id FROM agents)",
            [],
        );
    }

    /// Sets the workspace binding for subsequent calls and interrupts running agents of any other generation.
    pub fn bind(&self, generation: i64, roots: Vec<PathBuf>) {
        let stale: Vec<String> = {
            *lock(&self.inner.ctx) = (generation, roots);
            lock(&self.inner.running)
                .iter()
                .filter(|(_, r)| r.generation != generation)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in stale {
            self.signal(&id, Reason::Interrupt);
        }
    }

    /// The workspace was deactivated: nothing may keep running for it.
    pub fn fence_all(&self) {
        *lock(&self.inner.ctx) = (-1, Vec::new());
        let ids: Vec<String> = lock(&self.inner.running).keys().cloned().collect();
        for id in ids {
            self.signal(&id, Reason::Interrupt);
        }
    }

    fn signal(&self, id: &str, why: Reason) {
        if let Some(r) = lock(&self.inner.running).get(id) {
            r.reason.store(why as u8, Ordering::SeqCst);
            r.cancel.notify_one();
        }
    }

    fn row(&self, id: &str) -> Result<Value, AgentError> {
        let db = lock(&self.inner.db);
        db.query_row(
            &format!("SELECT {COLS} FROM agents WHERE id=?1"),
            [id],
            agent_json,
        )
        .optional()?
        .ok_or(AgentError::NotFound)
    }

    fn owned(&self, principal: &str, id: &str) -> Result<Value, AgentError> {
        let a = self.row(id)?;
        if a["controller"] != principal {
            return Err(AgentError::NotFound);
        }
        Ok(a)
    }

    fn set_state(
        &self,
        id: &str,
        state: &str,
        message: Option<&str>,
        result: Option<&str>,
        error: Option<&str>,
        session: Option<&str>,
    ) {
        self.write_state(None, id, state, message, result, error, session);
    }

    /// Like `set_state`, but only for the attempt that owns the agent: a superseded attempt's late writes change nothing.
    #[allow(clippy::too_many_arguments)]
    fn set_state_at(
        &self,
        attempt: i64,
        id: &str,
        state: &str,
        message: Option<&str>,
        result: Option<&str>,
        error: Option<&str>,
        session: Option<&str>,
    ) {
        self.write_state(Some(attempt), id, state, message, result, error, session);
    }

    #[allow(clippy::too_many_arguments)]
    fn write_state(
        &self,
        attempt: Option<i64>,
        id: &str,
        state: &str,
        message: Option<&str>,
        result: Option<&str>,
        error: Option<&str>,
        session: Option<&str>,
    ) {
        let db = lock(&self.inner.db);
        let _ = db.execute(
            "UPDATE agents SET state=?2, revision=revision+1, updated_at=?3, status_message=COALESCE(?4, status_message), result=COALESCE(?5, result), error=COALESCE(?6, error), session_ref=COALESCE(?7, session_ref) WHERE id=?1 AND (?8 IS NULL OR attempt=?8)",
            params![id, state, now_ms(), message, result, error, session, attempt],
        );
    }

    fn event(&self, id: &str, kind: &str, text: &str) {
        event_row(&self.inner, id, kind, text);
    }

    /// Creates an agent. It is persisted as `queued` before anything starts; `idempotencyKey` makes retries safe.
    pub fn spawn(&self, principal: &str, args: &Value) -> Result<Value, AgentError> {
        let bad = |m: &str| AgentError::Invalid(m.to_owned());
        let prompt = args["prompt"]
            .as_str()
            .filter(|p| !p.trim().is_empty() && p.len() <= MAX_PROMPT)
            .ok_or_else(|| bad("prompt is required (at most 16 KiB)"))?;
        let backend = args["backend"].as_str().unwrap_or("codex");
        if !self.inner.cfg.backends.iter().any(|b| b.id() == backend) {
            return Err(bad("unknown backend"));
        }
        let mode = match args["mode"].as_str().unwrap_or("read") {
            "read" => Mode::Read,
            "write" => Mode::Write,
            _ => return Err(bad("mode must be read or write")),
        };
        let claims: Vec<String> = args["claims"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).map(norm).collect())
            .unwrap_or_default();
        if claims.iter().any(|c| !valid_claim(c)) || claims.len() > 20 {
            return Err(bad(
                "claims must be up to 20 relative paths without '..', backslashes or drive letters",
            ));
        }
        if mode == Mode::Write && claims.is_empty() {
            return Err(bad("write agents must claim the paths they may change"));
        }
        if mode == Mode::Read && !claims.is_empty() {
            return Err(bad("read agents do not claim paths"));
        }
        let timeout_ms = args["timeoutMs"].as_i64().unwrap_or_else(|| {
            i64::try_from(self.inner.cfg.default_timeout.as_millis()).unwrap_or(900_000)
        });
        if !(1000..=3_600_000).contains(&timeout_ms) {
            return Err(bad("timeoutMs must be between 1000 and 3600000"));
        }
        let (generation, roots) = lock(&self.inner.ctx).clone();
        if generation < 0 {
            return Err(AgentError::Conflict("the workspace is not active".into()));
        }
        let root_index = args["root"].as_i64().unwrap_or(0);
        if usize::try_from(root_index)
            .ok()
            .and_then(|i| roots.get(i))
            .is_none()
        {
            return Err(bad(
                "this workspace root is not available to agents (agents need a root on a real file system)",
            ));
        }
        let output_schema = match args.get("outputSchema") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let text = v.to_string();
                if !v.is_object() || text.len() > 16_384 {
                    return Err(bad(
                        "outputSchema must be a JSON Schema object of at most 16 KiB",
                    ));
                }
                jsonschema::validator_for(v)
                    .map_err(|_| bad("outputSchema is not a valid JSON Schema"))?;
                Some(text)
            }
        };
        let isolation = match args["isolation"].as_str().unwrap_or("none") {
            "none" => "none",
            "worktree" if mode == Mode::Write => "worktree",
            "worktree" => return Err(bad("only write agents need an isolated working copy")),
            _ => return Err(bad("isolation must be none or worktree")),
        };
        let key = args["idempotencyKey"]
            .as_str()
            .filter(|k| !k.is_empty() && k.len() <= 128);
        let mut depth = 0;
        let parent = args["parentId"].as_str();
        if let Some(p) = parent {
            let pa = self.owned(principal, p)?;
            depth = pa["depth"].as_i64().unwrap_or(0) + 1;
            if depth > self.inner.cfg.max_depth {
                return Err(AgentError::Conflict(
                    "the agent depth limit is reached".into(),
                ));
            }
        }
        let id = new_id();
        let hash: String = Sha256::digest(prompt.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        {
            let db = lock(&self.inner.db);
            let queued: i64 = db.query_row(
                "SELECT COUNT(*) FROM agents WHERE state='queued'",
                [],
                |r| r.get(0),
            )?;
            if usize::try_from(queued).unwrap_or(usize::MAX) >= self.inner.cfg.max_queue {
                return Err(AgentError::Conflict(
                    "too many agents are waiting; try again later".into(),
                ));
            }
            let t = now_ms();
            let inserted = db.execute(
                "INSERT INTO agents(id, parent_id, controller, backend, mode, state, revision, depth, workspace_identity, generation, root_index, prompt_preview, prompt_hash, idempotency_key, claims, timeout_ms, status_message, created_at, updated_at, output_schema, isolation)
                 VALUES (?1,?2,?3,?4,?5,'queued',1,?6,?7,?8,?9,?10,?11,?12,?13,?14,'Waiting for a free slot.',?15,?15,?16,?17)",
                params![id, parent, principal, backend, if mode == Mode::Write { "write" } else { "read" }, depth, self.inner.identity, generation, root_index, clip(prompt, 200), hash, key, serde_json::to_string(&claims).unwrap_or_default(), timeout_ms, t, output_schema, isolation],
            );
            match inserted {
                Ok(_) => {}
                Err(rusqlite::Error::SqliteFailure(e, _))
                    if e.code == rusqlite::ErrorCode::ConstraintViolation && key.is_some() =>
                {
                    drop(db);
                    let existing: String = lock(&self.inner.db).query_row(
                        "SELECT id FROM agents WHERE controller=?1 AND idempotency_key=?2",
                        params![principal, key],
                        |r| r.get(0),
                    )?;
                    let mut v = self.row(&existing)?;
                    v["deduplicated"] = json!(true);
                    return Ok(public(&v));
                }
                Err(e) => return Err(e.into()),
            }
        }
        lock(&self.inner.prompts).insert(id.clone(), prompt.to_owned());
        self.event(&id, "queued", "agent created");
        self.schedule();
        Ok(public(&self.row(&id)?))
    }

    /// Starts queued agents while capacity and write claims allow.
    fn schedule(&self) {
        let _one_at_a_time = lock(&self.inner.sched);
        loop {
            let (generation, roots) = lock(&self.inner.ctx).clone();
            let pick = {
                let running = lock(&self.inner.running);
                if running.len() >= self.inner.cfg.max_parallel {
                    return;
                }
                let db = lock(&self.inner.db);
                let Ok(mut stmt) = db.prepare("SELECT id, backend, mode, claims, generation, root_index, session_ref FROM agents WHERE state='queued' ORDER BY rowid") else { return };
                let rows: Vec<Row> = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                        ))
                    })
                    .map(|m| m.flatten().collect())
                    .unwrap_or_default();
                rows.into_iter()
                    .find(|(_, backend, mode, claims, _, _, _)| {
                        let per = running.values().filter(|r| &r.backend == backend).count();
                        if per >= self.inner.cfg.per_backend {
                            return false;
                        }
                        if mode == "write" {
                            let mine: Vec<String> =
                                serde_json::from_str(claims).unwrap_or_default();
                            return !running
                                .values()
                                .any(|r| r.mode == Mode::Write && overlaps(&r.claims, &mine));
                        }
                        true
                    })
            };
            let Some((id, backend, mode, claims, run_gen, root, session)) = pick else {
                return;
            };
            if run_gen != generation {
                // The workspace changed while it waited: it never starts (and is never moved to the new workspace).
                self.set_state(
                    &id,
                    "interrupted",
                    Some("The active workspace changed before this agent could start."),
                    None,
                    None,
                    None,
                );
                lock(&self.inner.prompts).remove(&id);
                lock(&self.inner.pending).remove(&id);
                continue;
            }
            let Some(cwd) = usize::try_from(root)
                .ok()
                .and_then(|i| roots.get(i))
                .cloned()
            else {
                self.set_state(
                    &id,
                    "failed",
                    Some("The workspace root is not available."),
                    None,
                    Some("root unavailable"),
                    None,
                );
                continue;
            };
            self.set_state(
                &id,
                "starting",
                Some("Starting the agent."),
                None,
                None,
                None,
            );
            let run = Run {
                cancel: Arc::new(Notify::new()),
                reason: Arc::new(AtomicU8::new(0)),
                backend: backend.clone(),
                generation: run_gen,
                mode: if mode == "write" {
                    Mode::Write
                } else {
                    Mode::Read
                },
                claims: serde_json::from_str(&claims).unwrap_or_default(),
            };
            let (cancel, reason) = (Arc::clone(&run.cancel), Arc::clone(&run.reason));
            lock(&self.inner.running).insert(id.clone(), run);
            let me = Engine {
                inner: Arc::clone(&self.inner),
            };
            let handle = self.inner.handle.clone();
            handle.spawn(async move { me.drive(id, cwd, session, cancel, reason).await });
        }
    }

    async fn drive(
        self,
        id: String,
        cwd: PathBuf,
        mut session: Option<String>,
        cancel: Arc<Notify>,
        reason: Arc<AtomicU8>,
    ) {
        let mut cwd = cwd;
        let (backend, attempt, isolated) = match self.row(&id) {
            Ok(a) => (
                a["backend"].as_str().unwrap_or("codex").to_owned(),
                a["attempt"].as_i64().unwrap_or(1),
                a["isolation"] == "worktree",
            ),
            Err(_) => return self.finish_run(&id),
        };
        if isolated {
            match self.ensure_worktree(&id, &cwd).await {
                Ok(p) => cwd = p,
                Err(m) => {
                    self.set_state_at(
                        attempt,
                        &id,
                        "failed",
                        Some(&clip(&m, 300)),
                        None,
                        Some(&clip(&m, 300)),
                        None,
                    );
                    return self.finish_run(&id);
                }
            }
        }
        let Some(b) = self
            .inner
            .cfg
            .backends
            .iter()
            .find(|b| b.id() == backend)
            .cloned()
        else {
            return self.finish_run(&id);
        };
        loop {
            let prompt = lock(&self.inner.prompts).remove(&id).or_else(|| {
                lock(&self.inner.pending)
                    .get_mut(&id)
                    .and_then(VecDeque::pop_front)
            });
            let Some(prompt) = prompt else {
                // nothing to run (e.g. restart): leave the agent idle rather than inventing work
                break;
            };
            let a = match self.row(&id) {
                Ok(a) => a,
                Err(_) => break,
            };
            let mode = if a["mode"] == "write" {
                Mode::Write
            } else {
                Mode::Read
            };
            let timeout = Duration::from_millis(
                u64::try_from(a["timeoutMs"].as_i64().unwrap_or(900_000)).unwrap_or(900_000),
            );
            let rdy = b.ready().await;
            if !rdy.ready {
                self.set_state_at(
                    attempt,
                    &id,
                    "failed",
                    Some(&rdy.detail),
                    None,
                    Some(&rdy.detail),
                    None,
                );
                break;
            }
            self.set_state_at(
                attempt,
                &id,
                "working",
                Some(if session.is_some() {
                    "Running a follow-up turn."
                } else {
                    "The agent is working."
                }),
                None,
                None,
                None,
            );
            {
                let db = lock(&self.inner.db);
                let _ = db.execute(
                    "UPDATE agents SET turn_count=turn_count+1 WHERE id=?1",
                    [&id],
                );
            }
            let me2 = Engine {
                inner: Arc::clone(&self.inner),
            };
            let idc = id.clone();
            let sink: crate::backend::ActivitySink = Arc::new(move |k, t| me2.event(&idc, k, t));
            let schema: Option<String> = lock(&self.inner.db)
                .query_row("SELECT output_schema FROM agents WHERE id=?1", [&id], |r| {
                    r.get(0)
                })
                .ok()
                .flatten();
            let typed_note = schema
                .as_ref()
                .map(|s| format!("When you finish, reply with ONLY a JSON value, no prose and no code fence, that matches this JSON Schema: {s}\n\n"))
                .unwrap_or_default();
            let full = if mode == Mode::Read {
                format!(
                    "You are a read-only sub-agent working for an MCP client through CodeMCP. Do not modify files. Report findings concisely.\n\n{typed_note}{prompt}"
                )
            } else {
                let claims = a["claims"].to_string();
                format!(
                    "You are a sub-agent working for an MCP client through CodeMCP. Change only files under these paths: {claims}. Other agents own the rest of the workspace. Report what you changed.\n\n{typed_note}{prompt}"
                )
            };
            let req = TurnRequest {
                agent_id: id.clone(),
                cwd: cwd.clone(),
                prompt: full,
                mode,
                session: session.clone(),
                timeout,
                scratch: self.inner.cfg.scratch.clone(),
            };
            let outcome = b.run_turn(req, sink, Arc::clone(&cancel)).await;
            let interrupted = reason.load(Ordering::SeqCst) == Reason::Interrupt as u8;
            if isolated {
                let ready = matches!(outcome, TurnOutcome::Done { .. }) && !interrupted;
                self.capture_worktree(&id, attempt, ready).await;
            }
            match outcome {
                TurnOutcome::Done {
                    message,
                    session: s,
                } => {
                    let more = lock(&self.inner.pending)
                        .get(&id)
                        .is_some_and(|q| !q.is_empty());
                    session = s.or(session);
                    let m = clip(&message, MAX_RESULT);
                    if interrupted {
                        self.set_state_at(attempt, &id, "interrupted", Some("The workspace changed while the agent ran; its result is kept but may be incomplete."), Some(&m), None, session.as_deref());
                        break;
                    }
                    if more && session.is_some() {
                        self.set_state_at(
                            attempt,
                            &id,
                            "working",
                            Some("Turn finished; delivering the next queued message."),
                            Some(&m),
                            None,
                            session.as_deref(),
                        );
                        continue;
                    }
                    let checked = match schema.as_deref().map(|sch| typed_result(sch, &message)) {
                        Some(Ok(v)) => Some(v.to_string()),
                        Some(Err(e)) => {
                            let why = clip(
                                &format!("The answer does not match the output schema: {e}"),
                                300,
                            );
                            self.set_state_at(
                                attempt,
                                &id,
                                "failed",
                                Some(&why),
                                Some(&m),
                                Some(&why),
                                session.as_deref(),
                            );
                            break;
                        }
                        None => None,
                    };
                    {
                        let db = lock(&self.inner.db);
                        let _ = db.execute(
                            "UPDATE agents SET result_json=?2 WHERE id=?1 AND attempt=?3",
                            params![id, checked, attempt],
                        );
                    }
                    let (state, msg) = if session.is_some() {
                        ("idle", "Finished; the agent can receive further messages.")
                    } else {
                        ("completed", "Finished.")
                    };
                    self.set_state_at(
                        attempt,
                        &id,
                        state,
                        Some(msg),
                        Some(&m),
                        None,
                        session.as_deref(),
                    );
                }
                TurnOutcome::Cancelled => {
                    if interrupted {
                        self.set_state_at(attempt, &id, "interrupted", Some("The workspace was deactivated or changed; the agent was stopped. Side effects of write agents are unknown."), None, None, None);
                    } else {
                        self.set_state_at(
                            attempt,
                            &id,
                            "cancelled",
                            Some("Cancelled; the agent process tree was killed."),
                            None,
                            None,
                            None,
                        );
                    }
                }
                TurnOutcome::TimedOut => self.set_state_at(
                    attempt,
                    &id,
                    "failed",
                    Some("The agent exceeded its time limit and was killed."),
                    None,
                    Some("timed out"),
                    None,
                ),
                TurnOutcome::Failed(m) => self.set_state_at(
                    attempt,
                    &id,
                    "failed",
                    Some(&clip(&m, 300)),
                    None,
                    Some(&clip(&m, 300)),
                    None,
                ),
            }
            break;
        }
        self.finish_run(&id);
    }

    fn finish_run(&self, id: &str) {
        lock(&self.inner.running).remove(id);
        lock(&self.inner.prompts).remove(id);
        let terminal = self
            .row(id)
            .ok()
            .is_some_and(|a| TERMINAL.contains(&a["state"].as_str().unwrap_or("")));
        if terminal {
            lock(&self.inner.pending).remove(id);
        }
        self.prune();
        self.schedule();
    }

    /// The working copy of an isolated agent: reused when it exists, created from the live workspace otherwise.
    async fn ensure_worktree(&self, id: &str, root: &Path) -> Result<PathBuf, String> {
        let (state, path): (String, Option<String>) = lock(&self.inner.db)
            .query_row(
                "SELECT worktree_state, worktree_path FROM agents WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| "the agent is gone".to_owned())?;
        match (state.as_str(), path) {
            ("active" | "ready" | "uncertain", Some(p)) if Path::new(&p).is_dir() => {
                let _ = lock(&self.inner.db).execute(
                    "UPDATE agents SET worktree_state='active' WHERE id=?1",
                    [id],
                );
                Ok(PathBuf::from(p))
            }
            ("none", _) => {
                let (root, scratch, agent) = (
                    root.to_path_buf(),
                    self.inner.cfg.scratch.clone(),
                    id.to_owned(),
                );
                let created =
                    tokio::task::spawn_blocking(move || isolation::create(&root, &scratch, &agent))
                        .await
                        .map_err(|_| "the isolated copy could not be created".to_owned())??;
                let notes = serde_json::to_string(&json!({"files": [], "notes": created.notes}))
                    .unwrap_or_default();
                let _ = lock(&self.inner.db).execute(
                    "UPDATE agents SET worktree_state='active', worktree_path=?2, base_sha=?3, baseline_tree=?4, changes=?5 WHERE id=?1",
                    params![id, created.path.to_string_lossy(), created.base_sha, created.baseline_tree, notes],
                );
                self.event(
                    id,
                    "isolation",
                    "working copy created from the current workspace",
                );
                Ok(created.path)
            }
            _ => Err("the isolated working copy of this agent no longer exists".into()),
        }
    }

    /// Records what the agent changed in its copy. `ready` only after a turn that ended normally.
    async fn capture_worktree(&self, id: &str, attempt: i64, ready: bool) {
        let row: Option<(Option<String>, Option<String>, Option<String>)> = lock(&self.inner.db)
            .query_row(
                "SELECT worktree_path, baseline_tree, changes FROM agents WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        let Some((Some(path), Some(base), old)) = row else {
            return;
        };
        let scratch = self.inner.cfg.scratch.clone();
        let wt = PathBuf::from(&path);
        let notes = old
            .and_then(|o| serde_json::from_str::<Value>(&o).ok())
            .map_or(json!([]), |v| v["notes"].clone());
        let captured =
            tokio::task::spawn_blocking(move || isolation::capture(&wt, &scratch, &base)).await;
        let (changes, ok) = match captured {
            Ok(Ok(mut c)) => {
                c["notes"] = notes;
                (c, true)
            }
            _ => (
                json!({"files": [], "notes": notes, "error": "the changes could not be read back"}),
                false,
            ),
        };
        let state = if ready && ok { "ready" } else { "uncertain" };
        let _ = lock(&self.inner.db).execute(
            "UPDATE agents SET worktree_state=?2, changes=?3 WHERE id=?1 AND attempt=?4",
            params![id, state, changes.to_string(), attempt],
        );
    }

    fn root_of(&self, a: &Value) -> Result<PathBuf, AgentError> {
        let (_, roots) = lock(&self.inner.ctx).clone();
        usize::try_from(a["root"].as_i64().unwrap_or(-1))
            .ok()
            .and_then(|i| roots.get(i).cloned())
            .ok_or_else(|| AgentError::Conflict("the workspace is not active".into()))
    }

    /// A finished isolated agent whose changes can be integrated: its copy and baseline.
    pub fn integration_info(&self, principal: &str, id: &str) -> Result<Value, AgentError> {
        let a = self.owned(principal, id)?;
        let conflict = |m: &str| AgentError::Conflict(m.to_owned());
        if a["isolation"] != "worktree" {
            return Err(conflict("this agent did not work in an isolated copy"));
        }
        if !matches!(a["state"].as_str(), Some("idle" | "completed")) {
            return Err(conflict(
                "the agent has not finished normally; its changes are not safe to integrate",
            ));
        }
        match a["worktree"]["state"].as_str() {
            Some("ready") => {}
            Some("integrated") => return Err(conflict("these changes were already integrated")),
            Some("discarded") => return Err(conflict("the isolated copy was discarded")),
            _ => return Err(conflict("the isolated copy is not in a verified state")),
        }
        let (path, tree): (String, String) = lock(&self.inner.db).query_row(
            "SELECT worktree_path, baseline_tree FROM agents WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        self.root_of(&a)?;
        Ok(
            json!({"agentId": id, "path": path, "rootIndex": a["root"], "baselineTree": tree, "baseSha": a["worktree"]["baseSha"], "changes": a["worktree"]["changes"], "attempt": a["attempt"]}),
        )
    }

    /// The changes were applied to the workspace: the copy is no longer needed and is removed.
    pub fn mark_integrated(&self, principal: &str, id: &str) -> Result<Value, AgentError> {
        let info = self.integration_info(principal, id)?;
        let a = self.owned(principal, id)?;
        let root = self.root_of(&a)?;
        let path = PathBuf::from(info["path"].as_str().unwrap_or_default());
        let _ = isolation::remove(&root, &path, &self.inner.cfg.scratch);
        let _ = lock(&self.inner.db).execute("UPDATE agents SET worktree_state='integrated', revision=revision+1, updated_at=?2 WHERE id=?1", params![id, now_ms()]);
        self.event(id, "isolation", "changes integrated; working copy removed");
        Ok(public(&self.row(id)?))
    }

    /// Deletes the isolated copy. Work that was not integrated is only deleted with `force`.
    pub fn discard_worktree(
        &self,
        principal: &str,
        id: &str,
        force: bool,
    ) -> Result<Value, AgentError> {
        let a = self.owned(principal, id)?;
        let conflict = |m: &str| AgentError::Conflict(m.to_owned());
        if a["isolation"] != "worktree" {
            return Err(conflict("this agent did not work in an isolated copy"));
        }
        if matches!(a["state"].as_str(), Some("queued" | "starting" | "working")) {
            return Err(conflict("the agent is still running; cancel it first"));
        }
        match a["worktree"]["state"].as_str() {
            Some("ready" | "uncertain" | "active") => {
                if !force {
                    let n = a["worktree"]["changes"]["total"].as_u64().unwrap_or(0);
                    return Err(AgentError::Conflict(format!(
                        "the copy holds {n} change(s) that were not integrated; pass force to delete them"
                    )));
                }
            }
            _ => return Err(conflict("there is no isolated copy to discard")),
        }
        let root = self.root_of(&a)?;
        let path: Option<String> = lock(&self.inner.db).query_row(
            "SELECT worktree_path FROM agents WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        if let Some(p) = path {
            isolation::remove(&root, Path::new(&p), &self.inner.cfg.scratch)
                .map_err(AgentError::Conflict)?;
        }
        let _ = lock(&self.inner.db).execute("UPDATE agents SET worktree_state='discarded', revision=revision+1, updated_at=?2 WHERE id=?1", params![id, now_ms()]);
        self.event(id, "isolation", "working copy discarded");
        Ok(public(&self.row(id)?))
    }

    /// Continues an agent whose last attempt was interrupted or failed, as a NEW attempt in the current activation.
    /// The previous attempt's effects are unknown and are not repeated: the agent resumes its session with the caller's
    /// message and is told to inspect the files first.
    pub fn revive(&self, principal: &str, id: &str, message: &str) -> Result<Value, AgentError> {
        let a = self.owned(principal, id)?;
        let conflict = |m: &str| AgentError::Conflict(m.to_owned());
        if message.trim().is_empty() || message.len() > MAX_PROMPT {
            return Err(AgentError::Invalid(
                "message is required (at most 16 KiB)".into(),
            ));
        }
        let state = a["state"].as_str().unwrap_or("").to_owned();
        if !matches!(state.as_str(), "interrupted" | "failed") {
            return Err(AgentError::Conflict(format!(
                "the agent is {state}; only an interrupted or failed agent can be revived"
            )));
        }
        if a["sessionRef"].is_null() {
            return Err(conflict(
                "the agent has no session to resume; start a new agent",
            ));
        }
        let resumable = self
            .inner
            .cfg
            .backends
            .iter()
            .any(|b| Some(b.id()) == a["backend"].as_str() && b.can_resume());
        if !resumable {
            return Err(conflict("this backend cannot resume a session"));
        }
        if lock(&self.inner.running).contains_key(id) {
            return Err(conflict(
                "the previous attempt is still stopping; try again in a moment",
            ));
        }
        let (generation, roots) = lock(&self.inner.ctx).clone();
        if generation < 0
            || usize::try_from(a["root"].as_i64().unwrap_or(-1))
                .ok()
                .and_then(|i| roots.get(i))
                .is_none()
        {
            return Err(conflict("the workspace is not active"));
        }
        let attempt = a["attempt"].as_i64().unwrap_or(1) + 1;
        let changed = lock(&self.inner.db).execute(
            "UPDATE agents SET attempt=?2, generation=?3, state='queued', revision=revision+1, updated_at=?4, error=NULL, status_message='Revived; waiting for a free slot.' WHERE id=?1 AND state=?5 AND attempt=?6",
            params![id, attempt, generation, now_ms(), state, attempt - 1],
        )?;
        if changed == 0 {
            return Err(conflict("the agent changed; read it again"));
        }
        let note = format!(
            "This is a continuation after the previous attempt ended as {state}. Its side effects are unknown and were not repeated. Inspect the current state of the files before acting and do not assume earlier steps finished.\n\n{message}"
        );
        lock(&self.inner.pending)
            .entry(id.to_owned())
            .or_default()
            .push_back(note);
        self.event(
            id,
            "revive",
            &format!(
                "attempt {attempt} started; attempt {} ended as {state}",
                attempt - 1
            ),
        );
        self.schedule();
        Ok(public(&self.row(id)?))
    }

    /// An owned agent.
    pub fn get(&self, principal: &str, id: &str, with_activity: bool) -> Result<Value, AgentError> {
        let mut a = self.owned(principal, id)?;
        if with_activity {
            a["activity"] = self.activity(id)?;
        }
        Ok(public(&a))
    }

    fn activity(&self, id: &str) -> Result<Value, AgentError> {
        let db = lock(&self.inner.db);
        let mut stmt = db.prepare(
            "SELECT kind, text, at FROM events WHERE agent_id=?1 ORDER BY rowid DESC LIMIT 30",
        )?;
        let rows = stmt.query_map([id], |r| Ok(json!({"kind": r.get::<_, String>(0)?, "text": r.get::<_, String>(1)?, "atUnixMs": r.get::<_, i64>(2)?})))?.collect::<Result<Vec<_>, _>>()?;
        Ok(Value::Array(rows))
    }

    /// The caller's agents, newest first, optionally filtered by state or parent.
    pub fn list(
        &self,
        principal: &str,
        state: Option<&str>,
        parent: Option<&str>,
        limit: usize,
    ) -> Result<Value, AgentError> {
        let db = lock(&self.inner.db);
        let mut stmt = db.prepare(&format!("SELECT {COLS} FROM agents WHERE controller=?1 AND (?2 IS NULL OR state=?2) AND (?3 IS NULL OR parent_id=?3) ORDER BY rowid DESC LIMIT ?4"))?;
        let rows = stmt
            .query_map(
                params![
                    principal,
                    state,
                    parent,
                    i64::try_from(limit.clamp(1, 100)).unwrap_or(100)
                ],
                agent_json,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let agents: Vec<Value> = rows.iter().map(public).collect();
        Ok(
            json!({"agents": agents, "limits": {"maxParallel": self.inner.cfg.max_parallel, "perBackend": self.inner.cfg.per_backend, "maxQueue": self.inner.cfg.max_queue, "maxDepth": self.inner.cfg.max_depth}}),
        )
    }

    /// Parent-child tree of the caller's agents.
    pub fn tree(&self, principal: &str) -> Result<Value, AgentError> {
        let all = self.list(principal, None, None, 100)?;
        let agents = all["agents"].as_array().cloned().unwrap_or_default();
        fn build(id: Option<&str>, agents: &[Value]) -> Vec<Value> {
            agents
                .iter()
                .filter(|a| a["parentId"].as_str() == id)
                .map(|a| {
                    let mut n = a.clone();
                    n["children"] = Value::Array(build(a["agentId"].as_str(), agents));
                    n
                })
                .collect()
        }
        Ok(json!({"tree": build(None, &agents)}))
    }

    /// Delivers a message: starts a new turn when the agent is idle, queues it in order while a turn runs.
    pub fn send(
        &self,
        principal: &str,
        id: &str,
        message: &str,
        if_revision: Option<i64>,
    ) -> Result<Value, AgentError> {
        let a = self.owned(principal, id)?;
        if message.trim().is_empty() || message.len() > MAX_PROMPT {
            return Err(AgentError::Invalid(
                "message is required (at most 16 KiB)".into(),
            ));
        }
        if let Some(r) = if_revision
            && a["revision"].as_i64() != Some(r)
        {
            return Err(AgentError::Conflict(format!(
                "the agent is at revision {}, not {r}; read it again",
                a["revision"]
            )));
        }
        match a["state"].as_str().unwrap_or("") {
            "idle" => {
                if a["sessionRef"].is_null() {
                    return Err(AgentError::Conflict(
                        "this agent has no resumable session".into(),
                    ));
                }
                let (generation, _) = lock(&self.inner.ctx).clone();
                if a["generation"].as_i64() != Some(generation) {
                    return Err(AgentError::Conflict("this agent belongs to an earlier activation of the workspace and cannot continue".into()));
                }
                lock(&self.inner.pending)
                    .entry(id.to_owned())
                    .or_default()
                    .push_back(message.to_owned());
                self.set_state(
                    id,
                    "queued",
                    Some("Follow-up message queued."),
                    None,
                    None,
                    None,
                );
                self.event(id, "message", "follow-up queued");
                self.schedule();
            }
            "queued" | "starting" | "working" => {
                let mut p = lock(&self.inner.pending);
                let q = p.entry(id.to_owned()).or_default();
                if q.len() >= MAX_PENDING {
                    return Err(AgentError::Conflict("too many queued messages".into()));
                }
                q.push_back(message.to_owned());
                drop(p);
                self.event(id, "message", "queued behind the running turn");
            }
            other => {
                return Err(AgentError::Conflict(format!(
                    "the agent is {other} and cannot receive messages"
                )));
            }
        }
        Ok(public(&self.row(id)?))
    }

    /// Cancels an owned agent. A queued agent is cancelled at once; a running one has its process tree killed.
    pub fn cancel(&self, principal: &str, id: &str) -> Result<Value, AgentError> {
        self.owned(principal, id)?;
        self.cancel_any(id)
    }

    /// All agents of every controller with their tree: for the editor user's monitor, never for MCP callers.
    pub fn monitor(&self) -> Result<Value, AgentError> {
        let db = lock(&self.inner.db);
        let mut stmt = db.prepare(&format!(
            "SELECT {COLS} FROM agents ORDER BY rowid DESC LIMIT 200"
        ))?;
        let rows = stmt
            .query_map([], agent_json)?
            .collect::<Result<Vec<_>, _>>()?;
        let agents: Vec<Value> = rows
            .into_iter()
            .map(|mut a| {
                let mut p = public(&a);
                p["resumable"] = json!(self.resumable(&a));
                p["controller"] = a["controller"].take();
                p
            })
            .collect();
        Ok(json!({"agents": agents}))
    }

    /// Whether a new attempt could continue this agent: it ended without a result it can stand on, it has a session and
    /// its backend can resume sessions. The editor offers "Revive" only when this is true.
    fn resumable(&self, a: &Value) -> bool {
        matches!(a["state"].as_str(), Some("interrupted" | "failed"))
            && !a["sessionRef"].is_null()
            && self
                .inner
                .cfg
                .backends
                .iter()
                .any(|b| Some(b.id()) == a["backend"].as_str() && b.can_resume())
    }

    /// Revives any agent (editor user only).
    pub fn monitor_revive(&self, id: &str, message: &str) -> Result<Value, AgentError> {
        let controller = self.row(id)?["controller"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        self.revive(&controller, id, message)
    }

    /// Discards the isolated copy of any agent (editor user only).
    pub fn monitor_discard(&self, id: &str, force: bool) -> Result<Value, AgentError> {
        let controller = self.row(id)?["controller"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        self.discard_worktree(&controller, id, force)
    }

    /// The copy and baseline of any agent's isolated working copy, for the editor's diff view (editor user only).
    pub fn monitor_worktree(&self, id: &str) -> Result<Value, AgentError> {
        let a = self.row(id)?;
        if a["isolation"] != "worktree"
            || !matches!(
                a["worktree"]["state"].as_str(),
                Some("ready" | "uncertain" | "active")
            )
        {
            return Err(AgentError::Conflict(
                "there is no isolated copy to show".into(),
            ));
        }
        let (path, tree): (Option<String>, Option<String>) = lock(&self.inner.db).query_row(
            "SELECT worktree_path, baseline_tree FROM agents WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        match (path, tree) {
            (Some(p), Some(t)) if Path::new(&p).is_dir() => Ok(
                json!({"path": p, "baselineTree": t, "changes": a["worktree"]["changes"], "state": a["worktree"]["state"]}),
            ),
            _ => Err(AgentError::Conflict(
                "the isolated copy no longer exists".into(),
            )),
        }
    }

    /// Cancels any agent (editor user only).
    pub fn monitor_cancel(&self, id: &str) -> Result<Value, AgentError> {
        self.cancel_any(id)
    }

    fn cancel_any(&self, id: &str) -> Result<Value, AgentError> {
        let a = self.row(id)?;
        match a["state"].as_str().unwrap_or("") {
            "queued" => {
                lock(&self.inner.prompts).remove(id);
                lock(&self.inner.pending).remove(id);
                self.set_state(
                    id,
                    "cancelled",
                    Some("Cancelled before it started."),
                    None,
                    None,
                    None,
                );
            }
            "starting" | "working" => self.signal(id, Reason::Cancel),
            "idle" => {
                lock(&self.inner.pending).remove(id);
                self.set_state(
                    id,
                    "cancelled",
                    Some("Closed by the caller."),
                    None,
                    None,
                    None,
                );
            }
            _ => {}
        }
        Ok(public(&self.row(id)?))
    }

    /// Backend readiness (for status UIs and `agent_spawn` diagnostics).
    pub async fn readiness(&self) -> Value {
        let mut out = Vec::new();
        for b in &self.inner.cfg.backends {
            let r = b.ready().await;
            out.push(json!({"backend": b.id(), "ready": r.ready, "detail": r.detail}));
        }
        json!({"backends": out})
    }

    /// Number of agents currently executing.
    pub fn running_count(&self) -> usize {
        lock(&self.inner.running).len()
    }

    /// Stops every running agent (shutdown); they are recorded as interrupted.
    pub fn shutdown(&self) {
        self.fence_all();
    }
}

/// Parses the agent's answer (a bare JSON value or one in a code fence) and checks it against the caller's schema.
fn typed_result(schema: &str, answer: &str) -> Result<Value, String> {
    let schema: Value =
        serde_json::from_str(schema).map_err(|_| "the stored schema is unreadable".to_owned())?;
    let mut text = answer.trim();
    if let Some(rest) = text.strip_prefix("```") {
        let body = rest.split_once('\n').map_or("", |(_, b)| b);
        text = body.trim_end().strip_suffix("```").unwrap_or(body).trim();
    }
    let value: Value =
        serde_json::from_str(text).map_err(|_| "it is not a single JSON value".to_owned())?;
    let validator = jsonschema::validator_for(&schema)
        .map_err(|_| "the stored schema is invalid".to_owned())?;
    if let Some(e) = validator.iter_errors(&value).next() {
        return Err(clip(&e.to_string(), 160));
    }
    Ok(value)
}

fn event_row(inner: &Inner, id: &str, kind: &str, text: &str) {
    let clean: String = text
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(300)
        .collect();
    let db = lock(&inner.db);
    let _ = db.execute(
        "INSERT INTO events(agent_id, kind, text, at) VALUES (?1,?2,?3,?4)",
        params![id, kind, clean, now_ms()],
    );
    let _ = db.execute("DELETE FROM events WHERE agent_id=?1 AND rowid NOT IN (SELECT rowid FROM events WHERE agent_id=?1 ORDER BY rowid DESC LIMIT ?2)", params![id, MAX_EVENTS]);
}

fn agent_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let claims: String = r.get(13)?;
    let isolation: String = r.get(24)?;
    let wstate: String = r.get(25)?;
    let worktree = if isolation == "worktree" {
        let changes: Option<String> = r.get(27)?;
        json!({"state": wstate, "baseSha": r.get::<_, Option<String>>(26)?, "changes": changes.and_then(|c| serde_json::from_str::<Value>(&c).ok())})
    } else {
        Value::Null
    };
    Ok(json!({
        "agentId": r.get::<_, String>(0)?, "parentId": r.get::<_, Option<String>>(1)?, "controller": r.get::<_, String>(2)?,
        "backend": r.get::<_, String>(3)?, "mode": r.get::<_, String>(4)?, "state": r.get::<_, String>(5)?,
        "revision": r.get::<_, i64>(6)?, "depth": r.get::<_, i64>(7)?, "workspaceIdentity": r.get::<_, String>(8)?,
        "generation": r.get::<_, i64>(9)?, "root": r.get::<_, i64>(10)?, "promptPreview": r.get::<_, String>(11)?,
        "idempotencyKey": r.get::<_, Option<String>>(12)?, "claims": serde_json::from_str::<Value>(&claims).unwrap_or(json!([])),
        "sessionRef": r.get::<_, Option<String>>(14)?, "turnCount": r.get::<_, i64>(15)?, "timeoutMs": r.get::<_, i64>(16)?,
        "result": r.get::<_, Option<String>>(17)?, "error": r.get::<_, Option<String>>(18)?, "statusMessage": r.get::<_, Option<String>>(19)?,
        "createdAtUnixMs": r.get::<_, i64>(20)?, "updatedAtUnixMs": r.get::<_, i64>(21)?,
        "attempt": r.get::<_, i64>(22)?,
        "resultJson": r.get::<_, Option<String>>(23)?.and_then(|j| serde_json::from_str::<Value>(&j).ok()),
        "isolation": isolation, "worktree": worktree,
    }))
}

/// MCP-facing status for an internal state (internal-only states do not leak into the protocol).
fn task_status(state: &str) -> &'static str {
    match state {
        "queued" | "starting" | "working" => "working",
        "idle" | "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    }
}

/// Public view of an agent: no controller, no session reference.
fn public(a: &Value) -> Value {
    let mut v = a.clone();
    if let Some(o) = v.as_object_mut() {
        for k in [
            "controller",
            "sessionRef",
            "workspaceIdentity",
            "idempotencyKey",
        ] {
            o.remove(k);
        }
    }
    v["taskId"] = a["agentId"].clone();
    v["status"] = json!(task_status(a["state"].as_str().unwrap_or("")));
    v
}

/// MCP `Task` object (Tasks extension) for an agent.
pub fn task_view(a: &Value) -> Value {
    let state = a["state"].as_str().unwrap_or("");
    let status = task_status(state);
    let created = a["createdAtUnixMs"].as_i64().unwrap_or(0);
    let updated = a["updatedAtUnixMs"].as_i64().unwrap_or(0);
    let mut t = json!({
        "taskId": a["agentId"], "status": status, "createdAt": iso(created), "lastUpdatedAt": iso(updated),
        "ttlMs": TTL_MS, "pollIntervalMs": if status == "working" { 2000 } else { 10_000 },
    });
    if let Some(m) = a["statusMessage"].as_str() {
        t["statusMessage"] = json!(m);
    }
    match status {
        "completed" => {
            let text = a["result"].as_str().unwrap_or("(no result)");
            t["result"] = json!({"content": [{"type": "text", "text": text}], "structuredContent": {"agentId": a["agentId"], "state": state, "turnCount": a["turnCount"]}, "isError": false});
        }
        "failed" => {
            let msg = if state == "interrupted" {
                a["statusMessage"].as_str().unwrap_or("interrupted")
            } else {
                a["error"].as_str().unwrap_or("the agent failed")
            };
            t["error"] = json!({"code": -32603, "message": msg, "data": {"state": state}});
        }
        _ => {}
    }
    t
}

/// JSON method surface used by the NAPI module and tests.
pub fn dispatch(
    e: &Engine,
    method: &str,
    args: &Value,
    principal: &str,
) -> Result<Value, AgentError> {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    let id = || {
        s("agentId")
            .or_else(|| s("taskId"))
            .ok_or_else(|| AgentError::Invalid("agentId is required".into()))
    };
    match method {
        "spawn" => e.spawn(principal, args),
        "get" => e.get(principal, id()?, true),
        "list" => e.list(
            principal,
            s("state"),
            s("parentId"),
            usize::try_from(args.get("limit").and_then(Value::as_u64).unwrap_or(50)).unwrap_or(50),
        ),
        "tree" => e.tree(principal),
        "send" => e.send(
            principal,
            id()?,
            s("message").ok_or_else(|| AgentError::Invalid("message is required".into()))?,
            args.get("ifRevision").and_then(Value::as_i64),
        ),
        "cancel" => e.cancel(principal, id()?),
        "revive" => e.revive(
            principal,
            id()?,
            s("message").ok_or_else(|| AgentError::Invalid("message is required".into()))?,
        ),
        "integration_info" => e.integration_info(principal, id()?),
        "integrated" => e.mark_integrated(principal, id()?),
        "discard_worktree" => e.discard_worktree(
            principal,
            id()?,
            args.get("force").and_then(Value::as_bool).unwrap_or(false),
        ),
        "task_get" => e.owned(principal, id()?).map(|a| task_view(&a)),
        "task_cancel" => e.cancel(principal, id()?).map(|_| json!({})),
        "task_update" => e.owned(principal, id()?).map(|_| json!({})),
        "task_create" => e.owned(principal, id()?).map(|a| task_view(&a)),
        "running" => Ok(json!({"running": e.running_count()})),
        "monitor" => e.monitor(),
        "monitor_cancel" => e.monitor_cancel(id()?),
        "monitor_revive" => e.monitor_revive(
            id()?,
            s("message").ok_or_else(|| AgentError::Invalid("message is required".into()))?,
        ),
        "monitor_discard" => e.monitor_discard(
            id()?,
            args.get("force").and_then(Value::as_bool).unwrap_or(false),
        ),
        "monitor_worktree" => e.monitor_worktree(id()?),
        _ => Err(AgentError::Invalid("unknown agent method".into())),
    }
}

/// One recovered agent row: id, controller, state, backend, revision, generation, session.
type Row = (String, String, String, String, i64, i64, Option<String>);
