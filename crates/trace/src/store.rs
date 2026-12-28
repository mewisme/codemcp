//! The trace store: schema, the writer thread, queries, retention, clearing and export.

use crate::redact::{cap_text, redact_text, redact_value};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{
    Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError, sync_channel,
};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Version of the persisted schema and of the private IPC shapes built from it.
pub const SCHEMA_VERSION: u32 = 1;
const QUEUE: usize = 4096;
const BATCH: usize = 128;
const SWEEP_EVERY: u64 = 500;
/// Most payload text waiting for the writer. Past it a call keeps its record and loses that payload.
const QUEUE_BYTES: usize = 32 * 1024 * 1024;
/// The files of the store: what is set aside when it is damaged.
const DB_FILES: [&str; 6] = [
    "trace.db",
    "trace.db-wal",
    "trace.db-shm",
    "trace-payload.db",
    "trace-payload.db-wal",
    "trace-payload.db-shm",
];
/// Left by a failed integrity check: the next start sets the database aside.
const DAMAGED_MARKER: &str = "damaged";
/// Encoded size of the calls in one export page: with its envelope it stays well below a protocol frame (1 MiB).
const EXPORT_PAGE_BYTES: usize = 512 * 1024;
const STATES_OPEN: &str = "'received','awaiting_approval','dispatched','running'";
const CALL_COLS: &str = "first_seq, span_id, trace_id, parent_span_id, parent_operation_id, operation_id, tool, category, principal, ingress, workspace, generation, agent_id, attempt, started_ms, finished_ms, status, outcome, approval, mode, duration_ms, summary, input_state, input_bytes, output_state, output_bytes, delivery, last_seq, epoch, resource_id";

/// Failure of the trace store. Messages never carry paths or payload text.
#[derive(Debug, thiserror::Error)]
pub enum TraceError {
    /// SQLite refused.
    #[error("trace database error: {0}")]
    Sqlite(String),
    /// The private directory could not be prepared.
    #[error("trace storage error: {0}")]
    Io(String),
    /// A request was malformed.
    #[error("invalid trace request: {0}")]
    Invalid(String),
    /// The store cannot be used (newer schema, closed writer).
    #[error("trace store unavailable: {0}")]
    Unavailable(String),
}

impl From<rusqlite::Error> for TraceError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sqlite(
            e.sqlite_error_code()
                .map_or_else(|| "error".to_owned(), |c| format!("{c:?}")),
        )
    }
}

/// What is known about one captured field. Never "full" unless it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureState {
    /// Stored as seen.
    Captured,
    /// Part of the content is stored.
    PartiallyCaptured,
    /// Stored with secrets masked.
    Redacted,
    /// Not stored: the content is credential material.
    OmittedSensitive,
    /// Not stored: the capture mode is metadata only.
    DisabledByPolicy,
    /// Never available (not produced, or never reached the gateway).
    Unavailable,
    /// Stored up to the per-payload cap.
    Capped,
    /// Lost because the writer queue was full.
    DroppedBackpressure,
    /// Lost because storage failed.
    StorageFailure,
    /// The call has no such field.
    NotApplicable,
}

impl CaptureState {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Captured => "captured",
            Self::PartiallyCaptured => "partially_captured",
            Self::Redacted => "redacted",
            Self::OmittedSensitive => "omitted_sensitive",
            Self::DisabledByPolicy => "disabled_by_policy",
            Self::Unavailable => "unavailable",
            Self::Capped => "capped",
            Self::DroppedBackpressure => "dropped_backpressure",
            Self::StorageFailure => "storage_failure",
            Self::NotApplicable => "not_applicable",
        }
    }
}

/// How much content is captured.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyMode {
    /// Metadata only: no input and no output text.
    MetadataOnly,
    /// Eligible content, with credentials masked or excluded (the default).
    SafeFull,
    /// Like `SafeFull` with larger caps, until it expires. Never overrides the hard exclusions.
    Debug,
}

/// User-set capture, retention and quota policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    /// Capture mode.
    pub mode: PolicyMode,
    /// End of a debug period (Unix ms); the mode reverts to safe-full after it.
    pub debug_expires_ms: Option<u64>,
    /// Days a finished call is kept.
    pub ttl_days: u32,
    /// Store-wide disk quota (both files).
    pub max_bytes: u64,
    /// Most calls kept.
    pub max_calls: u64,
    /// Cap of one captured payload in safe-full mode.
    pub max_payload_bytes: usize,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            mode: PolicyMode::SafeFull,
            debug_expires_ms: None,
            ttl_days: 30,
            max_bytes: 256 * 1024 * 1024,
            max_calls: 50_000,
            max_payload_bytes: 256 * 1024,
        }
    }
}

const DEBUG_CAP: usize = 4 * 1024 * 1024;
const DEBUG_MAX_MS: u64 = 24 * 60 * 60 * 1000;

impl Policy {
    /// Applies a patch from the trusted UI. Unknown keys and out-of-range values are rejected.
    pub fn patched(&self, patch: &Value, now: u64) -> Result<Policy, TraceError> {
        let o = patch
            .as_object()
            .ok_or_else(|| TraceError::Invalid("policy patch must be an object".into()))?;
        let mut p = self.clone();
        for (k, v) in o {
            let bad = || TraceError::Invalid(format!("bad value for {k}"));
            match k.as_str() {
                "mode" => {
                    p.mode = serde_json::from_value(v.clone()).map_err(|_| bad())?;
                    if p.mode == PolicyMode::Debug {
                        p.debug_expires_ms = Some(
                            now + o
                                .get("debugMinutes")
                                .and_then(Value::as_u64)
                                .unwrap_or(30)
                                .clamp(1, DEBUG_MAX_MS / 60_000)
                                * 60_000,
                        );
                    } else {
                        p.debug_expires_ms = None;
                    }
                }
                "debugMinutes" => {}
                "ttlDays" => {
                    p.ttl_days = u32::try_from(v.as_u64().ok_or_else(bad)?)
                        .map_err(|_| bad())?
                        .clamp(1, 365)
                }
                "maxBytes" => {
                    p.max_bytes = v
                        .as_u64()
                        .ok_or_else(bad)?
                        .clamp(8 * 1024 * 1024, 4 * 1024 * 1024 * 1024)
                }
                "maxCalls" => p.max_calls = v.as_u64().ok_or_else(bad)?.clamp(100, 1_000_000),
                "maxPayloadBytes" => {
                    p.max_payload_bytes = usize::try_from(v.as_u64().ok_or_else(bad)?)
                        .map_err(|_| bad())?
                        .clamp(1024, 1024 * 1024)
                }
                other => return Err(TraceError::Invalid(format!("unknown policy field {other}"))),
            }
        }
        Ok(p)
    }

    fn effective(&self, now: u64) -> (PolicyMode, usize) {
        match (self.mode, self.debug_expires_ms) {
            (PolicyMode::Debug, Some(t)) if t > now => (PolicyMode::Debug, DEBUG_CAP),
            (PolicyMode::Debug, _) => (PolicyMode::SafeFull, self.max_payload_bytes),
            (PolicyMode::MetadataOnly, _) => (PolicyMode::MetadataOnly, 0),
            (m, _) => (m, self.max_payload_bytes),
        }
    }
}

/// Start of a call.
#[derive(Debug, Clone, Default)]
pub struct BeginInfo {
    /// Tool name.
    pub tool: String,
    /// Privilege category.
    pub category: String,
    /// Authenticated caller.
    pub principal: String,
    /// Ingress label.
    pub ingress: String,
    /// Managed agent that made the call.
    pub agent_id: Option<String>,
    /// Attempt of that agent.
    pub attempt: Option<u64>,
    /// The `eval` operation whose code made the call.
    pub parent_operation_id: Option<String>,
    /// Safe short description (no arguments).
    pub summary: String,
    /// Trace to join (an eval child shares its parent's trace); a new one otherwise.
    pub trace_id: Option<String>,
    /// The arguments hold a path to a credential file: nothing of this call's content is captured.
    pub sensitive: bool,
}

/// A progress step of a call: every `Some` field is written, the rest is kept.
#[derive(Debug, Clone, Default)]
pub struct Mark {
    /// Event type (`call.bound`, `approval.requested`, `call.dispatched`, ...).
    pub event: &'static str,
    /// New status.
    pub status: Option<String>,
    /// Coordinator operation id.
    pub operation_id: Option<String>,
    /// Workspace identity the call was bound to.
    pub workspace: Option<String>,
    /// Activation generation.
    pub generation: Option<u64>,
    /// Approval result.
    pub approval: Option<String>,
    /// Permission mode in force.
    pub mode: Option<String>,
    /// Managed agent.
    pub agent_id: Option<String>,
    /// Attempt of that agent.
    pub attempt: Option<u64>,
    /// Trace this call belongs to (an eval and its children share one).
    pub trace_id: Option<String>,
    /// Small non-sensitive detail shown in the timeline.
    pub detail: Value,
}

/// End of a call.
#[derive(Debug, Clone)]
pub struct FinishInfo {
    /// `completed`, `failed`, `denied`, `cancelled` or `unknown`.
    pub status: String,
    /// `ok` or the error code.
    pub outcome: String,
    /// Wall time.
    pub duration_ms: u64,
    /// The result carries credential material (sensitive path): output is not captured.
    pub sensitive: bool,
    /// A long-lived resource this call started (a process, test run, debug or browser session). The resource has its own
    /// lifetime: the call ending says nothing about it ending.
    pub resource_id: Option<String>,
}

/// Filters of `list`, `export` and replay.
#[derive(Debug, Clone, Default)]
pub struct CallFilter {
    /// Substring of tool, principal, operation id, agent or summary.
    pub text: Option<String>,
    /// Callers that also match `text`: those whose display name, which the store does not keep, contains it.
    pub text_principals: Vec<String>,
    /// `running` (any open state), `failed`, `denied` or an exact status.
    pub status: Option<String>,
    /// Category.
    pub category: Option<String>,
    /// Exact tool.
    pub tool: Option<String>,
    /// Exact principal.
    pub principal: Option<String>,
    /// Ingress label.
    pub ingress: Option<String>,
    /// Workspace identity; calls with no workspace (rejected before binding) are included.
    pub workspace: Option<String>,
    /// Managed agent.
    pub agent_id: Option<String>,
    /// Parent operation (children of an eval).
    pub parent_operation_id: Option<String>,
    /// Operation id.
    pub operation_id: Option<String>,
    /// Earliest start.
    pub since_ms: Option<u64>,
    /// Latest start.
    pub until_ms: Option<u64>,
    /// Page cursor: only calls with `first_seq` below this.
    pub before_seq: Option<u64>,
    /// Page size (1..=200).
    pub limit: usize,
}

/// Where an export goes on. Only the store reads it: the caller passes back what the last page gave it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportCursor {
    epoch: u64,
    before_seq: Option<u64>,
    /// Calls exported completely so far.
    count: u64,
    part: Option<ExportPart>,
}

/// The payload an export page ended in.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportPart {
    seq: u64,
    kind: String,
    offset: usize,
}

/// What `clear` removes.
#[derive(Debug, Clone)]
pub enum ClearScope {
    /// Everything finished; bumps the epoch.
    All,
    /// Finished calls of one workspace.
    Workspace(String),
    /// Finished calls of one managed agent.
    Agent(String),
    /// One call.
    Span(String),
}

/// Store health.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    /// `ok` or `degraded`.
    pub state: &'static str,
    /// Messages waiting for the writer.
    pub queue_depth: usize,
    /// Messages lost because the queue was full or storage failed.
    pub dropped: u64,
    /// Last storage failure (no paths).
    pub last_error: Option<String>,
}

type Reply = SyncSender<Result<Value, TraceError>>;
type Listener = Arc<dyn Fn(Vec<Value>) + Send + Sync>;

/// Settings of [`TraceStore::open`].
pub struct Config {
    /// Private directory of the two database files.
    pub dir: PathBuf,
}

struct Shared {
    policy: RwLock<Policy>,
    epoch: AtomicU64,
    head: AtomicU64,
    dropped: AtomicU64,
    /// Ends of calls the writer never stored, kept beside the queue so that those calls do not stay open.
    lost_ends: Mutex<Vec<LostEnd>>,
    queued: AtomicUsize,
    /// Payload text held by messages the writer has not finished with.
    queued_bytes: AtomicUsize,
    dir: PathBuf,
    /// The integrity check found damage.
    damaged: AtomicBool,
    last_error: Mutex<Option<String>>,
    reader: Mutex<Connection>,
    listener: Mutex<Option<Listener>>,
    store_id: String,
    recovered_from_corruption: bool,
}

enum Msg {
    Begin(Box<BeginMsg>),
    Mark(Box<MarkMsg>),
    Finish(Box<FinishMsg>),
    Admin(Box<AdminOp>, Reply),
    Flush(SyncSender<()>),
}

struct Payload {
    text: String,
    state: CaptureState,
    original_bytes: u64,
    redactions: u32,
}

struct BeginMsg {
    at: u64,
    span_id: String,
    trace_id: String,
    epoch: u64,
    info: BeginInfo,
    input_state: CaptureState,
    input: Option<Payload>,
}

struct MarkMsg {
    at: u64,
    span_id: String,
    m: Mark,
}

struct FinishMsg {
    at: u64,
    span_id: String,
    info: FinishInfo,
    output_state: CaptureState,
    output: Option<Payload>,
    error: Option<Payload>,
}

/// The end of a call without its result, which was lost.
struct LostEnd {
    at: u64,
    span_id: String,
    info: FinishInfo,
}

/// Most ends remembered: beyond it the store has failed for so long that the next start closes the calls.
const MAX_LOST_ENDS: usize = 4096;
/// How soon ends that could not be stored are tried again when no other message comes.
const RETRY_ENDS: std::time::Duration = std::time::Duration::from_secs(2);

impl From<LostEnd> for Msg {
    fn from(e: LostEnd) -> Self {
        Self::Finish(Box::new(FinishMsg {
            at: e.at,
            span_id: e.span_id,
            info: e.info,
            output_state: CaptureState::DroppedBackpressure,
            output: None,
            error: None,
        }))
    }
}

impl Msg {
    fn payload_bytes(&self) -> usize {
        let len = |p: &Option<Payload>| p.as_ref().map_or(0, |p| p.text.len());
        match self {
            Self::Begin(b) => len(&b.input),
            Self::Finish(f) => len(&f.output) + len(&f.error),
            _ => 0,
        }
    }
}

impl Shared {
    /// Takes `payload` into the queue's byte budget, or drops it and says so in the state.
    fn admit_payload(
        &self,
        state: CaptureState,
        payload: Option<Payload>,
    ) -> (CaptureState, Option<Payload>) {
        let Some(p) = payload else {
            return (state, None);
        };
        let n = p.text.len();
        if self.queued_bytes.fetch_add(n, Ordering::Relaxed) + n > QUEUE_BYTES {
            self.queued_bytes.fetch_sub(n, Ordering::Relaxed);
            return (CaptureState::DroppedBackpressure, None);
        }
        (state, Some(p))
    }

    fn lose_ends(&self, ends: impl IntoIterator<Item = LostEnd>) {
        let mut lost = lock(&self.lost_ends);
        let room = MAX_LOST_ENDS.saturating_sub(lost.len());
        lost.extend(ends.into_iter().take(room));
    }
}

enum AdminOp {
    Clear(ClearScope),
    SetPolicy(Policy),
    Sweep,
    Record(&'static str, Value),
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn rand_id(prefix: &str) -> String {
    static N: AtomicU64 = AtomicU64::new(0);
    let mut h = RandomState::new().build_hasher();
    h.write_u64(N.fetch_add(1, Ordering::Relaxed));
    h.write_u64(now_ms());
    let a = h.finish();
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(a);
    format!("{prefix}{a:016x}{:016x}", h2.finish())
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The durable trace.
pub struct TraceStore {
    tx: SyncSender<Msg>,
    shared: Arc<Shared>,
}

fn harden(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if path.is_dir() { 0o700 } else { 0o600 };
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn prepare_dir(dir: &Path) -> Result<(), TraceError> {
    if let Ok(m) = std::fs::symlink_metadata(dir)
        && m.file_type().is_symlink()
    {
        return Err(TraceError::Io("the trace directory is a link".into()));
    }
    std::fs::create_dir_all(dir)
        .map_err(|_| TraceError::Io("cannot create the trace directory".into()))?;
    if std::fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_symlink() || !m.is_dir()) {
        return Err(TraceError::Io(
            "the trace directory is not a plain directory".into(),
        ));
    }
    harden(dir);
    Ok(())
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, epoch INTEGER NOT NULL, span_id TEXT NOT NULL, type TEXT NOT NULL,
  at_ms INTEGER NOT NULL, status TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS events_span ON events(span_id);
CREATE TABLE IF NOT EXISTS calls(
  first_seq INTEGER PRIMARY KEY, span_id TEXT NOT NULL UNIQUE, trace_id TEXT NOT NULL, parent_span_id TEXT,
  parent_operation_id TEXT, operation_id TEXT, tool TEXT NOT NULL, category TEXT NOT NULL, principal TEXT NOT NULL,
  ingress TEXT NOT NULL, workspace TEXT, generation INTEGER, agent_id TEXT, attempt INTEGER,
  started_ms INTEGER NOT NULL, finished_ms INTEGER, status TEXT NOT NULL, outcome TEXT, approval TEXT, mode TEXT,
  duration_ms INTEGER, summary TEXT NOT NULL, input_state TEXT NOT NULL, input_bytes INTEGER,
  output_state TEXT NOT NULL, output_bytes INTEGER, delivery TEXT NOT NULL, last_seq INTEGER NOT NULL, epoch INTEGER NOT NULL, resource_id TEXT);
CREATE INDEX IF NOT EXISTS calls_workspace ON calls(workspace, first_seq);
CREATE INDEX IF NOT EXISTS calls_op ON calls(operation_id);
CREATE INDEX IF NOT EXISTS calls_parent ON calls(parent_operation_id);
CREATE INDEX IF NOT EXISTS calls_finished ON calls(finished_ms);
CREATE TABLE IF NOT EXISTS p.payloads(
  id TEXT PRIMARY KEY, span_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, bytes INTEGER NOT NULL,
  original_bytes INTEGER NOT NULL, redactions INTEGER NOT NULL, created_ms INTEGER NOT NULL, content TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS p.payloads_span ON payloads(span_id);
";

fn connect(dir: &Path) -> Result<Connection, TraceError> {
    let c = Connection::open(dir.join("trace.db"))?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;",
    )?;
    c.execute(
        "ATTACH DATABASE ?1 AS p",
        [dir.join("trace-payload.db").to_string_lossy().as_ref()],
    )?;
    c.execute_batch(
        "PRAGMA p.journal_mode=WAL; PRAGMA p.synchronous=NORMAL; PRAGMA p.secure_delete=ON;",
    )?;
    Ok(c)
}

/// The file itself is bad. Every other failure (locked, full disk, I/O) leaves the history where it is.
fn is_damage(e: &TraceError) -> bool {
    matches!(e, TraceError::Sqlite(code) if code == "DatabaseCorrupt" || code == "NotADatabase")
}

/// Sets the database files aside (never deletes them). `false` when one could not be renamed.
fn quarantine(dir: &Path) -> bool {
    let stamp = now_ms();
    let mut all = true;
    for name in DB_FILES {
        let from = dir.join(name);
        if from.exists() {
            all &= std::fs::rename(&from, dir.join(format!("{name}.corrupt-{stamp}"))).is_ok();
        }
    }
    if all {
        let _ = std::fs::remove_file(dir.join(DAMAGED_MARKER));
    }
    all
}

/// Deletes set-aside copies, all of them or those stamped before `before`. Returns how many went and how many could not.
fn remove_set_aside(dir: &Path, before: Option<u64>) -> (u64, u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 1);
    };
    let (mut removed, mut kept) = (0, 0);
    for entry in entries {
        let Ok(entry) = entry else {
            kept += 1;
            continue;
        };
        let name = entry.file_name();
        let Some(stamp) = name
            .to_str()
            .and_then(|n| n.split_once(".corrupt-"))
            .filter(|(base, _)| DB_FILES.contains(base))
            .and_then(|(_, stamp)| stamp.parse::<u64>().ok())
        else {
            continue;
        };
        if before.is_some_and(|b| stamp >= b) {
            continue;
        }
        if std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        } else {
            kept += 1;
        }
    }
    (removed, kept)
}

/// Reads every page, so it runs beside the store and not before it: a large history must not delay the start.
fn check_integrity(dir: &Path, shared: &Shared) {
    let check = || -> Result<bool, TraceError> {
        let c = connect(dir)?;
        c.execute_batch("PRAGMA query_only=ON;")?;
        for sql in ["PRAGMA quick_check", "PRAGMA p.quick_check"] {
            if c.query_row(sql, [], |r| r.get::<_, String>(0))? != "ok" {
                return Ok(false);
            }
        }
        Ok(true)
    };
    if match check() {
        Ok(ok) => !ok,
        Err(e) => is_damage(&e),
    } {
        shared.damaged.store(true, Ordering::Release);
        if std::fs::write(dir.join(DAMAGED_MARKER), []).is_err() {
            *lock(&shared.last_error) = Some("cannot mark the damaged database".into());
        }
    }
}

/// Opens the schema and closes what the last process left open.
fn prepare(dir: &Path) -> Result<Connection, TraceError> {
    let c = connect(dir)?;
    c.execute_batch(SCHEMA)?;
    // A store created before `resource_id` existed gets the column once (additive; nothing is rewritten).
    let has: bool = c
        .prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name='resource_id'")?
        .exists([])?;
    if !has {
        c.execute_batch("ALTER TABLE calls ADD COLUMN resource_id TEXT;")?;
    }
    if let Some(v) = meta_get(&c, "schema_version").and_then(|s| s.parse::<u32>().ok())
        && v > SCHEMA_VERSION
    {
        return Err(TraceError::Unavailable(
            "the trace store was written by a newer version".into(),
        ));
    }
    let epoch = meta_get(&c, "epoch")
        .and_then(|s| s.parse().ok())
        .unwrap_or(1u64);
    // A call that was open when the process ended has no known outcome.
    let open: Vec<String> = {
        let mut st = c.prepare(&format!(
            "SELECT span_id FROM calls WHERE status IN ({STATES_OPEN})"
        ))?;
        st.query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?
    };
    for span in open {
        let seq = insert_event(
            &c,
            epoch,
            &span,
            "call.recovered",
            now_ms(),
            Some("unknown"),
            &json!({"reason": "gateway restarted while the call was open"}),
        )?;
        c.execute("UPDATE calls SET status='unknown', outcome='interrupted', last_seq=?1, finished_ms=?2 WHERE span_id=?3", params![seq, now_ms() as i64, span])?;
    }
    Ok(c)
}

fn open_writer(dir: &Path) -> Result<(Connection, bool), TraceError> {
    let marked = dir.join(DAMAGED_MARKER).exists() && quarantine(dir);
    match prepare(dir) {
        Ok(c) => Ok((c, marked)),
        Err(e) if is_damage(&e) => {
            quarantine(dir);
            prepare(dir).map(|c| (c, true))
        }
        Err(e) => Err(e),
    }
}

/// Highest sequence ever assigned (survives deletion of every row).
fn seq_head(c: &Connection) -> u64 {
    let a = c
        .query_row(
            "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0)",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0);
    let b = c
        .query_row("SELECT COALESCE(MAX(seq),0) FROM events", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap_or(0);
    u64::try_from(a.max(b)).unwrap_or(0)
}

fn meta_get(c: &Connection, k: &str) -> Option<String> {
    c.query_row("SELECT value FROM meta WHERE key=?1", [k], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}

fn meta_set(c: &Connection, k: &str, v: &str) -> Result<(), TraceError> {
    c.execute("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [k, v])?;
    Ok(())
}

fn project(
    v: &Value,
    max: usize,
    sensitive: bool,
    mode: PolicyMode,
) -> (CaptureState, Option<Payload>) {
    if mode == PolicyMode::MetadataOnly {
        return (CaptureState::DisabledByPolicy, None);
    }
    if sensitive {
        return (CaptureState::OmittedSensitive, None);
    }
    let original = u64::try_from(v.to_string().len()).unwrap_or(u64::MAX);
    let (safe, n) = redact_value(v);
    let text = match &safe {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    let (text, cut) = cap_text(text, max);
    let state = if cut {
        CaptureState::Capped
    } else if n > 0 {
        CaptureState::Redacted
    } else {
        CaptureState::Captured
    };
    (
        state,
        Some(Payload {
            text,
            state,
            original_bytes: original,
            redactions: n,
        }),
    )
}

impl TraceStore {
    /// Opens (creating) the store in `cfg.dir`, recovers calls left open by a crash to `unknown`, and starts the writer.
    pub fn open(cfg: &Config) -> Result<Arc<TraceStore>, TraceError> {
        prepare_dir(&cfg.dir)?;
        let (conn, recovered) = open_writer(&cfg.dir)?;
        harden(&cfg.dir.join("trace.db"));
        harden(&cfg.dir.join("trace-payload.db"));
        meta_set(&conn, "schema_version", &SCHEMA_VERSION.to_string())?;
        let store_id = match meta_get(&conn, "store_id") {
            Some(s) => s,
            None => {
                let s = rand_id("ts-");
                meta_set(&conn, "store_id", &s)?;
                s
            }
        };
        let epoch = meta_get(&conn, "epoch")
            .and_then(|s| s.parse().ok())
            .unwrap_or(1u64);
        meta_set(&conn, "epoch", &epoch.to_string())?;
        let policy: Policy = meta_get(&conn, "policy")
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let head = seq_head(&conn);
        let reader = connect(&cfg.dir)?;
        reader.execute_batch("PRAGMA query_only=ON;")?;
        let shared = Arc::new(Shared {
            policy: RwLock::new(policy),
            epoch: AtomicU64::new(epoch),
            head: AtomicU64::new(head),
            dropped: AtomicU64::new(0),
            lost_ends: Mutex::default(),
            queued: AtomicUsize::new(0),
            queued_bytes: AtomicUsize::new(0),
            dir: cfg.dir.clone(),
            damaged: AtomicBool::new(false),
            last_error: Mutex::new(None),
            reader: Mutex::new(reader),
            listener: Mutex::new(None),
            store_id,
            recovered_from_corruption: recovered,
        });
        let (tx, rx) = sync_channel(QUEUE);
        let w = Arc::clone(&shared);
        std::thread::Builder::new()
            .name("codemcp-trace-writer".into())
            .spawn(move || writer_loop(conn, &rx, &w))
            .map_err(|_| TraceError::Unavailable("cannot start the trace writer".into()))?;
        let (check_dir, checked) = (cfg.dir.clone(), Arc::clone(&shared));
        std::thread::Builder::new()
            .name("codemcp-trace-check".into())
            .spawn(move || check_integrity(&check_dir, &checked))
            .map_err(|_| TraceError::Unavailable("cannot start the integrity check".into()))?;
        Ok(Arc::new(TraceStore { tx, shared }))
    }

    /// Registers the live-event listener (called from the writer thread after each commit, with small JSON events).
    pub fn set_listener(&self, f: Listener) {
        *lock(&self.shared.listener) = Some(f);
    }

    fn send(&self, m: Msg) {
        self.shared.queued.fetch_add(1, Ordering::Relaxed);
        if let Err(TrySendError::Full(m) | TrySendError::Disconnected(m)) = self.tx.try_send(m) {
            self.shared.queued.fetch_sub(1, Ordering::Relaxed);
            self.shared
                .queued_bytes
                .fetch_sub(m.payload_bytes(), Ordering::Relaxed);
            self.shared.dropped.fetch_add(1, Ordering::Relaxed);
            if let Msg::Finish(f) = m {
                self.shared.lose_ends([LostEnd {
                    at: f.at,
                    span_id: f.span_id,
                    info: f.info,
                }]);
                // The writer may have emptied the queue meanwhile; when it is still full, it comes back by itself.
                self.shared.queued.fetch_add(1, Ordering::Relaxed);
                if self.tx.try_send(Msg::Flush(sync_channel(1).0)).is_err() {
                    self.shared.queued.fetch_sub(1, Ordering::Relaxed);
                }
            }
        }
    }

    /// Current policy (an expired debug period already reads as safe-full).
    pub fn policy(&self) -> Policy {
        let mut p = self
            .shared
            .policy
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if p.mode == PolicyMode::Debug && p.debug_expires_ms.is_none_or(|t| t <= now_ms()) {
            p.mode = PolicyMode::SafeFull;
            p.debug_expires_ms = None;
        }
        p
    }

    /// Starts a call: classifies and redacts the input BEFORE it is queued. Never blocks, never fails the call.
    pub fn begin(&self, info: BeginInfo, args: &Value) -> String {
        let span_id = rand_id("sp-");
        let at = now_ms();
        let (mode, cap) = self.policy().effective(at);
        let (input_state, input) = project(args, cap, info.sensitive, mode);
        let (input_state, input) = self.shared.admit_payload(input_state, input);
        let m = BeginMsg {
            at,
            trace_id: info.trace_id.clone().unwrap_or_else(|| rand_id("tr-")),
            span_id: span_id.clone(),
            epoch: self.shared.epoch.load(Ordering::Relaxed),
            info,
            input_state,
            input,
        };
        self.send(Msg::Begin(Box::new(m)));
        span_id
    }

    /// Records progress of a call (binding, approval, dispatch). Only set fields change the call.
    pub fn mark(&self, span: &str, m: Mark) {
        self.send(Msg::Mark(Box::new(MarkMsg {
            at: now_ms(),
            span_id: span.to_owned(),
            m,
        })));
    }

    /// Ends a call with the result exactly as the gateway returned it (or its error).
    pub fn finish(&self, span: &str, info: FinishInfo, result: Result<&Value, (&str, &str)>) {
        let at = now_ms();
        let (mode, cap) = self.policy().effective(at);
        let (output_state, output, error) = match result {
            Ok(v) => {
                let (s, p) = project(v, cap, info.sensitive, mode);
                (s, p, None)
            }
            Err((code, message)) => {
                // A message can quote content (a page's exception, a file name): a call whose content is not
                // kept records the code alone.
                let withheld = info.sensitive || mode == PolicyMode::MetadataOnly;
                let error = if withheld {
                    json!({"code": code})
                } else {
                    json!({"code": code, "message": message})
                };
                let (s, p) = project(&error, cap.max(4096), false, PolicyMode::SafeFull);
                (
                    if s == CaptureState::Captured {
                        CaptureState::NotApplicable
                    } else {
                        s
                    },
                    None,
                    p,
                )
            }
        };
        let (output_state, output) = self.shared.admit_payload(output_state, output);
        let (output_state, error) = self.shared.admit_payload(output_state, error);
        self.send(Msg::Finish(Box::new(FinishMsg {
            at,
            span_id: span.to_owned(),
            info,
            output_state,
            output,
            error,
        })));
    }

    fn admin(&self, op: AdminOp) -> Result<Value, TraceError> {
        let (rtx, rrx) = sync_channel(1);
        self.shared.queued.fetch_add(1, Ordering::Relaxed);
        self.tx
            .send(Msg::Admin(Box::new(op), rtx))
            .map_err(|_| TraceError::Unavailable("writer stopped".into()))?;
        rrx.recv()
            .map_err(|_| TraceError::Unavailable("writer stopped".into()))?
    }

    /// Waits until everything queued so far is committed.
    pub fn flush(&self) {
        let (rtx, rrx) = sync_channel(1);
        self.shared.queued.fetch_add(1, Ordering::Relaxed);
        if self.tx.send(Msg::Flush(rtx)).is_ok() {
            let _ = rrx.recv();
        }
    }

    /// Replaces the policy (trusted UI only) and records an admin event.
    pub fn set_policy(&self, patch: &Value) -> Result<Policy, TraceError> {
        let next = self.policy().patched(patch, now_ms())?;
        self.admin(AdminOp::SetPolicy(next))?;
        Ok(self.policy())
    }

    /// Records an administrative action (export, view of settings) without payload.
    pub fn record_admin(&self, kind: &'static str, detail: Value) {
        let _ = self.admin(AdminOp::Record(kind, detail));
    }

    /// Runs retention now.
    pub fn sweep(&self) -> Result<Value, TraceError> {
        self.admin(AdminOp::Sweep)
    }

    /// Removes finished calls in `scope`. Running calls are never stopped and never touched.
    pub fn clear(&self, scope: ClearScope) -> Result<Value, TraceError> {
        self.admin(AdminOp::Clear(scope))
    }

    /// Highest committed sequence.
    pub fn head(&self) -> u64 {
        self.shared.head.load(Ordering::Acquire)
    }

    /// Store epoch: bumped when everything is cleared.
    pub fn epoch(&self) -> u64 {
        self.shared.epoch.load(Ordering::Acquire)
    }

    /// Writer health.
    pub fn health(&self) -> Value {
        let last_error = if self.shared.damaged.load(Ordering::Acquire) {
            Some("the history database is damaged; it is set aside at the next start".to_owned())
        } else {
            lock(&self.shared.last_error).clone()
        };
        let h = Health {
            state: if last_error.is_some() || self.shared.dropped.load(Ordering::Relaxed) > 0 {
                "degraded"
            } else {
                "ok"
            },
            queue_depth: self.shared.queued.load(Ordering::Relaxed),
            dropped: self.shared.dropped.load(Ordering::Relaxed),
            last_error,
        };
        let r = lock(&self.shared.reader);
        let pages = |db: &str| -> u64 { used_bytes(&r, db) };
        let count = |sql: &str| -> u64 {
            r.query_row(sql, [], |x| x.get::<_, i64>(0))
                .ok()
                .and_then(|v| u64::try_from(v).ok())
                .unwrap_or(0)
        };
        let mut v = serde_json::to_value(&h).unwrap_or(Value::Null);
        v["schemaVersion"] = json!(SCHEMA_VERSION);
        v["storeId"] = json!(self.shared.store_id);
        v["epoch"] = json!(self.epoch());
        v["head"] = json!(self.head());
        v["calls"] = json!(count("SELECT COUNT(*) FROM calls"));
        v["events"] = json!(count("SELECT COUNT(*) FROM events"));
        v["indexBytes"] = json!(pages("main"));
        v["payloadBytes"] = json!(pages("p"));
        v["policy"] = serde_json::to_value(self.policy()).unwrap_or(Value::Null);
        v["recoveredFromCorruption"] = json!(self.shared.recovered_from_corruption);
        // Unix modes are set and checked at creation; on Windows the directory inherits the per-user state ACL and
        // CodeMCP does not verify the DACL itself.
        v["aclVerified"] = json!(cfg!(unix));
        v
    }

    /// One page of calls, newest first, with the total for the filter and overall counts.
    pub fn list(&self, f: &CallFilter) -> Result<Value, TraceError> {
        let r = lock(&self.shared.reader);
        let (wh, args) = where_clause(f, true);
        let limit = f.limit.clamp(1, 200);
        let sql = format!(
            "SELECT {CALL_COLS} FROM calls {wh} ORDER BY first_seq DESC LIMIT {}",
            limit + 1
        );
        let mut st = r.prepare(&sql)?;
        let mut rows: Vec<Value> = st
            .query_map(rusqlite::params_from_iter(args.iter()), |row| {
                Ok(call_json(row))
            })?
            .collect::<Result<_, _>>()?;
        let next = if rows.len() > limit {
            rows.truncate(limit);
            rows.last().and_then(|c| c["firstSeq"].as_u64())
        } else {
            None
        };
        let (wh_total, args_total) = where_clause(f, false);
        let total: i64 = r.query_row(
            &format!("SELECT COUNT(*) FROM calls {wh_total}"),
            rusqlite::params_from_iter(args_total.iter()),
            |x| x.get(0),
        )?;
        let scope = CallFilter {
            workspace: f.workspace.clone(),
            ..CallFilter::default()
        };
        let (ws, wargs) = where_clause(&scope, false);
        let cnt = |extra: &str| -> i64 {
            let sql = if ws.is_empty() {
                format!("SELECT COUNT(*) FROM calls WHERE {extra}")
            } else {
                format!("SELECT COUNT(*) FROM calls {ws} AND {extra}")
            };
            r.query_row(&sql, rusqlite::params_from_iter(wargs.iter()), |x| x.get(0))
                .unwrap_or(0)
        };
        Ok(json!({
            "calls": rows,
            "nextCursor": next,
            "total": total,
            "counts": {
                "all": cnt("1=1"),
                "running": cnt(&format!("status IN ({STATES_OPEN})")),
                "failed": cnt("status IN ('failed','unknown')"),
                "denied": cnt("status='denied'"),
            },
            "head": self.head(),
            "epoch": self.epoch(),
        }))
    }

    /// One call with its events, payload descriptors and child calls.
    pub fn get(&self, span: &str) -> Result<Option<Value>, TraceError> {
        let r = lock(&self.shared.reader);
        let call = r
            .query_row(
                &format!("SELECT {CALL_COLS} FROM calls WHERE span_id=?1"),
                [span],
                |row| Ok(call_json(row)),
            )
            .optional()?;
        let Some(call) = call else { return Ok(None) };
        let mut st = r.prepare(
            "SELECT seq, type, at_ms, status, detail FROM events WHERE span_id=?1 ORDER BY seq",
        )?;
        let events: Vec<Value> = st
            .query_map([span], |x| {
                let d: Option<String> = x.get(4)?;
                Ok(json!({"seq": x.get::<_, i64>(0)?, "type": x.get::<_, String>(1)?, "atMs": x.get::<_, i64>(2)?, "status": x.get::<_, Option<String>>(3)?, "detail": d.and_then(|s| serde_json::from_str::<Value>(&s).ok())}))
            })?
            .collect::<Result<_, _>>()?;
        let mut st = r.prepare("SELECT kind, state, bytes, original_bytes, redactions FROM p.payloads WHERE span_id=?1 ORDER BY kind")?;
        let payloads: Vec<Value> = st
            .query_map([span], |x| Ok(json!({"kind": x.get::<_, String>(0)?, "state": x.get::<_, String>(1)?, "bytes": x.get::<_, i64>(2)?, "originalBytes": x.get::<_, i64>(3)?, "redactions": x.get::<_, i64>(4)?})))?
            .collect::<Result<_, _>>()?;
        let mut children = Vec::new();
        if let Some(op) = call["operationId"].as_str() {
            let mut st = r.prepare(&format!("SELECT {CALL_COLS} FROM calls WHERE parent_operation_id=?1 ORDER BY first_seq LIMIT 200"))?;
            children = st
                .query_map([op], |row| Ok(call_json(row)))?
                .collect::<Result<_, _>>()?;
        }
        Ok(Some(
            json!({"call": call, "events": events, "payloads": payloads, "children": children, "epoch": self.epoch()}),
        ))
    }

    /// A byte-range page of one payload (valid UTF-8 only; `nextOffset` always makes progress).
    pub fn payload_page(
        &self,
        span: &str,
        kind: &str,
        offset: u64,
        max: usize,
        epoch: Option<u64>,
    ) -> Result<Option<Value>, TraceError> {
        if epoch.is_some_and(|e| e != self.epoch()) {
            return Err(TraceError::Invalid(
                "the trace was cleared since this view was loaded".into(),
            ));
        }
        let r = lock(&self.shared.reader);
        let row: Option<(String, i64, i64, i64)> = r
            .query_row("SELECT state, bytes, original_bytes, redactions FROM p.payloads WHERE span_id=?1 AND kind=?2", [span, kind], |x| Ok((x.get(0)?, x.get(1)?, x.get(2)?, x.get(3)?)))
            .optional()?;
        let Some((state, bytes, original, redactions)) = row else {
            return Ok(None);
        };
        let total = u64::try_from(bytes).unwrap_or(0);
        let max = max.clamp(1, 256 * 1024);
        let blob: Vec<u8> = r.query_row(
            "SELECT substr(CAST(content AS BLOB), ?3, ?4) FROM p.payloads WHERE span_id=?1 AND kind=?2",
            params![span, kind, i64::try_from(offset).unwrap_or(i64::MAX).saturating_add(1), i64::try_from(max).unwrap_or(0)],
            |x| x.get(0),
        )?;
        let (text, used) = match std::str::from_utf8(&blob) {
            Ok(s) => (s.to_owned(), blob.len()),
            Err(e) if e.valid_up_to() > 0 || (offset + blob.len() as u64) < total => {
                let n = e.valid_up_to();
                (
                    String::from_utf8_lossy(&blob[..n]).into_owned(),
                    n.max(usize::from(n == 0)),
                )
            }
            Err(e) => (
                String::from_utf8_lossy(&blob).into_owned(),
                blob.len().max(e.valid_up_to()),
            ),
        };
        let next = offset + used as u64;
        Ok(Some(
            json!({"text": text, "offset": offset, "nextOffset": next, "totalBytes": total, "eof": next >= total, "state": state, "originalBytes": original, "redactions": redactions, "epoch": self.epoch()}),
        ))
    }

    /// Events after `after` visible to `workspace` (or all), oldest first, with a small call summary each.
    /// `gap` is set when `after` is no longer retained.
    pub fn events_after(
        &self,
        after: u64,
        limit: usize,
        workspace: Option<&str>,
    ) -> Result<(Vec<Value>, u64, Option<Value>), TraceError> {
        let r = lock(&self.shared.reader);
        let head = seq_head(&r);
        let min: Option<u64> = r
            .query_row("SELECT MIN(seq) FROM events", [], |x| {
                x.get::<_, Option<i64>>(0)
            })
            .optional()?
            .flatten()
            .and_then(|v| u64::try_from(v).ok());
        let mut gap = None;
        let mut from = after;
        if after > head {
            gap = Some(json!({"reason": "ahead_of_store", "nextAvailable": head}));
            from = head;
        } else if let Some(m) = min
            && after + 1 < m
            && after != 0
        {
            gap = Some(json!({"reason": "retention", "nextAvailable": m - 1}));
            from = m - 1;
        }
        let limit = limit.clamp(1, 500);
        let (cond, ws): (&str, Vec<String>) = match workspace {
            Some(w) => (
                "AND (e.span_id='' OR c.workspace IS NULL OR c.workspace=?2)",
                vec![w.to_owned()],
            ),
            None => ("", vec![]),
        };
        let sql = format!(
            "SELECT e.seq, e.type, e.at_ms, e.span_id, e.status, c.first_seq, c.span_id, c.trace_id, c.parent_span_id, c.parent_operation_id, c.operation_id, c.tool, c.category, c.principal, c.ingress, c.workspace, c.generation, c.agent_id, c.attempt, c.started_ms, c.finished_ms, c.status, c.outcome, c.approval, c.mode, c.duration_ms, c.summary, c.input_state, c.input_bytes, c.output_state, c.output_bytes, c.delivery, c.last_seq, c.epoch, c.resource_id FROM events e LEFT JOIN calls c ON c.span_id=e.span_id WHERE e.seq>?1 {cond} ORDER BY e.seq LIMIT {limit}"
        );
        let mut st = r.prepare(&sql)?;
        let mut p: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Integer(
            i64::try_from(from).unwrap_or(0),
        )];
        p.extend(ws.into_iter().map(rusqlite::types::Value::Text));
        let rows: Vec<Value> = st
            .query_map(rusqlite::params_from_iter(p.iter()), |row| {
                let call = if row.get::<_, Option<i64>>(5)?.is_some() {
                    Some(call_json_at(row, 5))
                } else {
                    None
                };
                Ok(event_json(
                    row.get(0)?,
                    &row.get::<_, String>(1)?,
                    row.get(2)?,
                    &row.get::<_, String>(3)?,
                    row.get(4)?,
                    call,
                ))
            })?
            .collect::<Result<_, _>>()?;
        Ok((rows, head, gap))
    }

    /// One page of a reviewable export, newest call first. `nextCursor` is what the next request passes back as `from`; the
    /// last page has none and carries the manifest. A payload too long for the page ends it, and the next page starts with
    /// the same call and the rest of that payload. Payload text is passed through the redactor again.
    pub fn export(
        &self,
        f: &CallFilter,
        payloads: bool,
        from: Option<ExportCursor>,
    ) -> Result<Value, TraceError> {
        let epoch = self.epoch();
        let mut cursor = from.unwrap_or(ExportCursor {
            epoch,
            before_seq: f.before_seq,
            count: 0,
            part: None,
        });
        if cursor.epoch != epoch {
            return Err(TraceError::Invalid(
                "the trace was cleared while it was exported".into(),
            ));
        }
        let mut f = f.clone();
        f.before_seq = cursor.before_seq;
        let (wh, args) = where_clause(&f, true);
        let r = lock(&self.shared.reader);
        let mut st = r.prepare(&format!(
            "SELECT {CALL_COLS} FROM calls {wh} ORDER BY first_seq DESC"
        ))?;
        let mut rows = st.query(rusqlite::params_from_iter(args.iter()))?;
        let mut stored = r.prepare(
            "SELECT kind, state, content FROM p.payloads WHERE span_id=?1 AND kind>=?2 ORDER BY kind",
        )?;
        let mut calls: Vec<Value> = Vec::new();
        let mut room = EXPORT_PAGE_BYTES;
        while let Some(row) = rows.next()? {
            let mut entry = call_json(row);
            let seq = entry["firstSeq"].as_u64().unwrap_or(0);
            let size = entry.to_string().len();
            if !calls.is_empty() && size > room {
                return Ok(json!({"calls": calls, "nextCursor": cursor}));
            }
            room = room.saturating_sub(size);
            if payloads {
                let part = cursor.part.take().filter(|p| p.seq == seq);
                let (first, mut offset) = part.map_or((String::new(), 0), |p| (p.kind, p.offset));
                let span = entry["spanId"].as_str().unwrap_or_default();
                let mut items = Vec::new();
                let mut texts = stored.query([span, first.as_str()])?;
                while let Some(x) = texts.next()? {
                    let (kind, state): (String, String) = (x.get(0)?, x.get(1)?);
                    let (safe, _) = redact_text(&x.get::<_, String>(2)?);
                    let skip = if kind == first {
                        std::mem::take(&mut offset)
                    } else {
                        0
                    };
                    let text = safe.get(skip..).unwrap_or_default();
                    let (fits, size) = json_prefix(text, room);
                    room -= size;
                    if fits < text.len() {
                        cursor.part = Some(ExportPart {
                            seq,
                            kind: kind.clone(),
                            offset: skip + fits,
                        });
                    }
                    items.push(json!({"kind": kind, "state": state, "text": &text[..fits]}));
                    if cursor.part.is_some() {
                        break;
                    }
                }
                entry["payloads"] = Value::Array(items);
            }
            calls.push(entry);
            if cursor.part.is_some() {
                cursor.before_seq = Some(seq + 1);
                return Ok(json!({"calls": calls, "nextCursor": cursor}));
            }
            cursor.before_seq = Some(seq);
            cursor.count += 1;
        }
        Ok(json!({
            "calls": calls,
            "nextCursor": null,
            "manifest": {
                "schemaVersion": SCHEMA_VERSION,
                "exportedAtMs": now_ms(),
                "storeId": self.shared.store_id,
                "epoch": epoch,
                "count": cursor.count,
                "includesPayloads": payloads,
                "redaction": "applied at capture and again at export; credential files and image data are never included",
                "notes": "Heuristic redaction cannot detect every secret. Review before sharing.",
            },
        }))
    }
}

/// How much of `text` fits in `room` bytes as part of a JSON string: the byte length, and what it takes there.
fn json_prefix(text: &str, room: usize) -> (usize, usize) {
    let mut size = 0;
    for (i, c) in text.char_indices() {
        let n = match c {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
            '\0'..='\u{1f}' => 6,
            _ => c.len_utf8(),
        };
        if size + n > room {
            return (i, size);
        }
        size += n;
    }
    (text.len(), size)
}

fn where_clause(f: &CallFilter, cursor: bool) -> (String, Vec<rusqlite::types::Value>) {
    use rusqlite::types::Value as V;
    let mut c: Vec<String> = Vec::new();
    let mut a: Vec<V> = Vec::new();
    let eq = |col: &str, v: &Option<String>, c: &mut Vec<String>, a: &mut Vec<V>| {
        if let Some(v) = v {
            a.push(V::Text(v.clone()));
            c.push(format!("{col}=?{}", a.len()));
        }
    };
    eq("category", &f.category, &mut c, &mut a);
    eq("tool", &f.tool, &mut c, &mut a);
    eq("principal", &f.principal, &mut c, &mut a);
    eq("ingress", &f.ingress, &mut c, &mut a);
    eq("agent_id", &f.agent_id, &mut c, &mut a);
    eq(
        "parent_operation_id",
        &f.parent_operation_id,
        &mut c,
        &mut a,
    );
    eq("operation_id", &f.operation_id, &mut c, &mut a);
    if let Some(w) = &f.workspace {
        a.push(V::Text(w.clone()));
        c.push(format!("(workspace IS NULL OR workspace=?{})", a.len()));
    }
    match f.status.as_deref() {
        Some("running") => c.push(format!("status IN ({STATES_OPEN})")),
        Some("failed") => c.push("status IN ('failed','unknown')".into()),
        Some(s) if !s.is_empty() => {
            a.push(V::Text(s.to_owned()));
            c.push(format!("status=?{}", a.len()));
        }
        _ => {}
    }
    if let Some(t) = f.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        let like = format!(
            "%{}%",
            t.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        a.push(V::Text(like));
        let n = a.len();
        let mut any = format!(
            "tool LIKE ?{n} ESCAPE '\\' OR principal LIKE ?{n} ESCAPE '\\' OR operation_id LIKE ?{n} ESCAPE '\\' OR agent_id LIKE ?{n} ESCAPE '\\' OR summary LIKE ?{n} ESCAPE '\\'"
        );
        for principal in &f.text_principals {
            a.push(V::Text(principal.clone()));
            any.push_str(&format!(" OR principal=?{}", a.len()));
        }
        c.push(format!("({any})"));
    }
    if let Some(s) = f.since_ms {
        a.push(V::Integer(i64::try_from(s).unwrap_or(i64::MAX)));
        c.push(format!("started_ms>=?{}", a.len()));
    }
    if let Some(s) = f.until_ms {
        a.push(V::Integer(i64::try_from(s).unwrap_or(i64::MAX)));
        c.push(format!("started_ms<=?{}", a.len()));
    }
    if cursor && let Some(s) = f.before_seq {
        a.push(V::Integer(i64::try_from(s).unwrap_or(i64::MAX)));
        c.push(format!("first_seq<?{}", a.len()));
    }
    if c.is_empty() {
        (String::new(), a)
    } else {
        (format!("WHERE {}", c.join(" AND ")), a)
    }
}

fn call_json(row: &rusqlite::Row<'_>) -> Value {
    call_json_at(row, 0)
}

fn call_json_at(row: &rusqlite::Row<'_>, o: usize) -> Value {
    let s = |i: usize| row.get::<_, Option<String>>(o + i).ok().flatten();
    let n = |i: usize| row.get::<_, Option<i64>>(o + i).ok().flatten();
    json!({
        "firstSeq": n(0), "spanId": s(1), "traceId": s(2), "parentSpanId": s(3), "parentOperationId": s(4), "operationId": s(5),
        "tool": s(6), "category": s(7), "principal": s(8), "ingress": s(9), "workspace": s(10), "generation": n(11),
        "agentId": s(12), "attempt": n(13), "startedMs": n(14), "finishedMs": n(15), "status": s(16), "outcome": s(17),
        "approval": s(18), "mode": s(19), "durationMs": n(20), "summary": s(21),
        "input": {"state": s(22), "bytes": n(23)}, "output": {"state": s(24), "bytes": n(25)},
        "delivery": s(26), "lastSeq": n(27), "epoch": n(28), "resourceId": s(29),
    })
}

fn event_json(
    seq: i64,
    ty: &str,
    at: i64,
    span: &str,
    status: Option<String>,
    call: Option<Value>,
) -> Value {
    json!({"seq": seq, "type": ty, "atMs": at, "spanId": span, "status": status, "call": call})
}

fn insert_event(
    c: &Connection,
    epoch: u64,
    span: &str,
    ty: &str,
    at: u64,
    status: Option<&str>,
    detail: &Value,
) -> Result<i64, TraceError> {
    c.execute(
        "INSERT INTO events(epoch, span_id, type, at_ms, status, detail) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            epoch as i64,
            span,
            ty,
            at as i64,
            status,
            detail.to_string()
        ],
    )?;
    Ok(c.last_insert_rowid())
}

fn new_payload_id() -> String {
    rand_id("pl-")
}

fn insert_payload(
    c: &Connection,
    span: &str,
    kind: &str,
    p: &Payload,
    at: u64,
) -> Result<(), TraceError> {
    c.execute(
        "INSERT INTO p.payloads(id, span_id, kind, state, bytes, original_bytes, redactions, created_ms, content) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![new_payload_id(), span, kind, p.state.as_str(), p.text.len() as i64, p.original_bytes as i64, i64::from(p.redactions), at as i64, p.text],
    )?;
    Ok(())
}

fn writer_loop(conn: Connection, rx: &Receiver<Msg>, sh: &Arc<Shared>) {
    let mut since_sweep = 0u64;
    let mut bytes_since_sweep = 0u64;
    let mut reported_drops = 0u64;
    // Retention does not wait for traffic: once at start and then at least hourly while the gateway is idle.
    let _ = sweep(&conn, sh);
    loop {
        let retry = !lock(&sh.lost_ends).is_empty();
        let wait = if retry {
            RETRY_ENDS
        } else {
            std::time::Duration::from_secs(3600)
        };
        let mut batch = match rx.recv_timeout(wait) {
            Ok(m) => vec![m],
            Err(RecvTimeoutError::Timeout) if retry => Vec::new(),
            Err(RecvTimeoutError::Timeout) => {
                let _ = sweep(&conn, sh);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        };
        // Taken before the queue is emptied: the beginning of each of these calls is stored, in this batch, or was lost.
        let mut lost = std::mem::take(&mut *lock(&sh.lost_ends));
        let mut emptied = false;
        while batch.len() < BATCH {
            match rx.try_recv() {
                Ok(m) => batch.push(m),
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => {
                    emptied = true;
                    break;
                }
            }
        }
        sh.queued.fetch_sub(batch.len(), Ordering::Relaxed);
        let n = batch.len() as u64;
        let bytes: usize = batch.iter().map(Msg::payload_bytes).sum();
        if emptied {
            batch.extend(lost.drain(..).map(Msg::from));
        } else {
            sh.lose_ends(lost);
        }
        // Kept in case the batch fails.
        let ends: Vec<LostEnd> = batch
            .iter()
            .filter_map(|m| match m {
                Msg::Finish(f) => Some(LostEnd {
                    at: f.at,
                    span_id: f.span_id.clone(),
                    info: f.info.clone(),
                }),
                _ => None,
            })
            .collect();
        let mut flushes = Vec::new();
        // The flag: clearing everything also removes the set-aside copies, once the clear is committed.
        let mut replies: Vec<(Reply, Result<Value, TraceError>, bool)> = Vec::new();
        let mut pushed: Pushed = Vec::new();
        // Counted as reported only when the gap event is committed.
        let mut reporting = reported_drops;
        let outcome = (|| -> Result<(), TraceError> {
            conn.execute_batch("BEGIN IMMEDIATE")?;
            let drops = sh.dropped.load(Ordering::Relaxed);
            if drops > reported_drops {
                let seq = insert_event(
                    &conn,
                    sh.epoch.load(Ordering::Relaxed),
                    "",
                    "capture.gap",
                    now_ms(),
                    None,
                    &json!({"dropped": drops - reported_drops, "reason": "writer queue full or storage failed"}),
                )?;
                pushed.push((
                    seq,
                    String::new(),
                    "capture.gap".into(),
                    now_ms() as i64,
                    None,
                ));
                reporting = drops;
            }
            for m in batch.drain(..) {
                match m {
                    Msg::Flush(t) => flushes.push(t),
                    Msg::Admin(op, t) => {
                        let all = matches!(*op, AdminOp::Clear(ClearScope::All));
                        let r = apply_admin(&conn, sh, *op, &mut pushed);
                        replies.push((t, r, all));
                    }
                    other => apply(&conn, sh, other, &mut pushed)?,
                }
            }
            conn.execute_batch("COMMIT")?;
            Ok(())
        })();
        match outcome {
            Ok(()) => {
                reported_drops = reporting;
                for (_, r, all) in &mut replies {
                    if *all && let Ok(v) = r {
                        let (removed, kept) = remove_set_aside(&sh.dir, None);
                        v["removedCopies"] = json!(removed);
                        v["keptCopies"] = json!(kept);
                    }
                }
                // Keep the last storage error visible after a later successful flush:
                // the dropped records cannot be recovered retroactively.
                if sh.dropped.load(Ordering::Relaxed) == 0 {
                    *lock(&sh.last_error) = None;
                }
                if let Some((seq, ..)) = pushed.last() {
                    sh.head
                        .fetch_max(u64::try_from(*seq).unwrap_or(0), Ordering::AcqRel);
                }
                since_sweep += n;
                bytes_since_sweep += bytes as u64;
                let max_bytes = sh
                    .policy
                    .read()
                    .unwrap_or_else(PoisonError::into_inner)
                    .max_bytes;
                if since_sweep >= SWEEP_EVERY || bytes_since_sweep >= max_bytes / 8 {
                    since_sweep = 0;
                    bytes_since_sweep = 0;
                    let _ = sweep(&conn, sh);
                }
                dispatch(&conn, sh, &pushed);
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                sh.lose_ends(ends);
                sh.dropped.fetch_add(n, Ordering::Relaxed);
                *lock(&sh.last_error) = Some(e.to_string());
                for (_, r, _) in &mut replies {
                    *r = Err(TraceError::Unavailable("the batch failed".into()));
                }
            }
        }
        sh.queued_bytes.fetch_sub(bytes, Ordering::Relaxed);
        for (t, r, _) in replies {
            let _ = t.send(r);
        }
        for t in flushes {
            let _ = t.send(());
        }
    }
}

fn dispatch(conn: &Connection, sh: &Shared, pushed: &[PushedEvent]) {
    let Some(l) = lock(&sh.listener).clone() else {
        return;
    };
    if pushed.is_empty() {
        return;
    }
    let mut cache: std::collections::HashMap<&str, Option<Value>> =
        std::collections::HashMap::new();
    let mut out = Vec::with_capacity(pushed.len());
    for (seq, span, ty, at, status) in pushed {
        let call = if span.is_empty() {
            None
        } else {
            cache
                .entry(span.as_str())
                .or_insert_with(|| {
                    conn.query_row(
                        &format!("SELECT {CALL_COLS} FROM calls WHERE span_id=?1"),
                        [span],
                        |r| Ok(call_json(r)),
                    )
                    .ok()
                })
                .clone()
        };
        out.push(event_json(*seq, ty, *at, span, status.clone(), call));
    }
    l(out);
}

type PushedEvent = (i64, String, String, i64, Option<String>);
type Pushed = Vec<PushedEvent>;

fn apply(c: &Connection, sh: &Shared, m: Msg, pushed: &mut Pushed) -> Result<(), TraceError> {
    let epoch = sh.epoch.load(Ordering::Relaxed);
    match m {
        Msg::Begin(b) => {
            let seq = insert_event(
                c,
                epoch,
                &b.span_id,
                "call.received",
                b.at,
                Some("received"),
                &json!({"tool": b.info.tool, "ingress": b.info.ingress}),
            )?;
            let i = &b.info;
            c.execute(
                "INSERT INTO calls(first_seq, span_id, trace_id, parent_operation_id, tool, category, principal, ingress, agent_id, attempt, started_ms, status, summary, input_state, input_bytes, output_state, delivery, last_seq, epoch) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'received',?12,?13,?14,'unavailable','not_tracked',?1,?15)",
                params![seq, b.span_id, b.trace_id, i.parent_operation_id, i.tool, i.category, i.principal, i.ingress, i.agent_id, i.attempt.map(|a| a as i64), b.at as i64, i.summary, b.input_state.as_str(), b.input.as_ref().map(|p| p.text.len() as i64), b.epoch as i64],
            )?;
            if let Some(p) = &b.input {
                insert_payload(c, &b.span_id, "input", p, b.at)?;
            }
            pushed.push((
                seq,
                b.span_id,
                "call.received".into(),
                b.at as i64,
                Some("received".into()),
            ));
        }
        Msg::Mark(mm) => {
            let MarkMsg { at, span_id, m } = *mm;
            if !exists(c, &span_id)? {
                return Ok(());
            }
            let seq = insert_event(
                c,
                epoch,
                &span_id,
                m.event,
                at,
                m.status.as_deref(),
                &m.detail,
            )?;
            c.execute(
                "UPDATE calls SET status=CASE WHEN finished_ms IS NULL THEN COALESCE(?2,status) ELSE status END, operation_id=COALESCE(?3,operation_id), workspace=COALESCE(?4,workspace), generation=COALESCE(?5,generation), approval=COALESCE(?6,approval), mode=COALESCE(?7,mode), agent_id=COALESCE(?9,agent_id), attempt=COALESCE(?10,attempt), trace_id=COALESCE(?11,trace_id), last_seq=?8 WHERE span_id=?1",
                params![span_id, m.status, m.operation_id, m.workspace, m.generation.map(|g| g as i64), m.approval, m.mode, seq, m.agent_id, m.attempt.map(|a| a as i64), m.trace_id],
            )?;
            pushed.push((seq, span_id, m.event.into(), at as i64, m.status));
        }
        Msg::Finish(f) => {
            if !exists(c, &f.span_id)? {
                return Ok(()); // cleared while running: a late writer never resurrects data
            }
            let seq = insert_event(
                c,
                epoch,
                &f.span_id,
                "call.finished",
                f.at,
                Some(&f.info.status),
                &json!({"outcome": f.info.outcome, "durationMs": f.info.duration_ms}),
            )?;
            let mut out_bytes = None;
            if let Some(p) = f.output.as_ref().or(f.error.as_ref()) {
                insert_payload(
                    c,
                    &f.span_id,
                    if f.output.is_some() {
                        "output"
                    } else {
                        "error"
                    },
                    p,
                    f.at,
                )?;
                out_bytes = Some(p.text.len() as i64);
            }
            let ostate = if f.error.is_some() {
                CaptureState::NotApplicable
            } else {
                f.output_state
            };
            c.execute(
                "UPDATE calls SET status=?2, outcome=?3, finished_ms=?4, duration_ms=?5, output_state=?6, output_bytes=?7, last_seq=?8, resource_id=?9 WHERE span_id=?1",
                params![f.span_id, f.info.status, f.info.outcome, f.at as i64, f.info.duration_ms as i64, ostate.as_str(), out_bytes, seq, f.info.resource_id],
            )?;
            pushed.push((
                seq,
                f.span_id,
                "call.finished".into(),
                f.at as i64,
                Some(f.info.status),
            ));
        }
        Msg::Admin(..) | Msg::Flush(_) => {}
    }
    Ok(())
}

fn exists(c: &Connection, span: &str) -> Result<bool, TraceError> {
    Ok(
        c.query_row("SELECT 1 FROM calls WHERE span_id=?1", [span], |_| Ok(()))
            .optional()?
            .is_some(),
    )
}

fn delete_spans(c: &Connection, spans: &[String]) -> Result<(), TraceError> {
    for s in spans {
        c.execute("DELETE FROM p.payloads WHERE span_id=?1", [s])?;
        c.execute("DELETE FROM events WHERE span_id=?1", [s])?;
        c.execute("DELETE FROM calls WHERE span_id=?1", [s])?;
    }
    Ok(())
}

fn finished_spans(
    c: &Connection,
    cond: &str,
    p: &[&dyn rusqlite::ToSql],
) -> Result<Vec<String>, TraceError> {
    let mut st = c.prepare(&format!("SELECT span_id FROM calls WHERE finished_ms IS NOT NULL AND status NOT IN ({STATES_OPEN}) AND {cond}"))?;
    Ok(st
        .query_map(p, |r| r.get::<_, String>(0))?
        .collect::<Result<_, _>>()?)
}

fn apply_admin(
    c: &Connection,
    sh: &Shared,
    op: AdminOp,
    pushed: &mut Pushed,
) -> Result<Value, TraceError> {
    let epoch = sh.epoch.load(Ordering::Relaxed);
    let at = now_ms();
    let mut admin = |c: &Connection, ty: &'static str, d: &Value| -> Result<(), TraceError> {
        let seq = insert_event(c, epoch, "", ty, at, None, d)?;
        pushed.push((seq, String::new(), ty.into(), at as i64, None));
        Ok(())
    };
    match op {
        AdminOp::Record(ty, d) => {
            admin(c, ty, &d)?;
            Ok(json!({}))
        }
        AdminOp::SetPolicy(p) => {
            meta_set(c, "policy", &serde_json::to_string(&p).unwrap_or_default())?;
            *sh.policy.write().unwrap_or_else(PoisonError::into_inner) = p.clone();
            admin(
                c,
                "admin.policy_changed",
                &json!({"mode": p.mode, "ttlDays": p.ttl_days, "maxBytes": p.max_bytes}),
            )?;
            Ok(json!({}))
        }
        AdminOp::Sweep => sweep(c, sh),
        AdminOp::Clear(scope) => {
            let (spans, label, all) = match &scope {
                ClearScope::All => (finished_spans(c, "1=1", &[])?, "all", true),
                ClearScope::Workspace(w) => {
                    (finished_spans(c, "workspace=?1", &[w])?, "workspace", false)
                }
                ClearScope::Agent(a) => (finished_spans(c, "agent_id=?1", &[a])?, "agent", false),
                ClearScope::Span(s) => (finished_spans(c, "span_id=?1", &[s])?, "span", false),
            };
            let running: i64 = c.query_row(
                &format!("SELECT COUNT(*) FROM calls WHERE status IN ({STATES_OPEN})"),
                [],
                |r| r.get(0),
            )?;
            delete_spans(c, &spans)?;
            let mut deleted_events = 0usize;
            if all {
                // Admin events and orphans older than the clear go with it; the sequence itself is never reused.
                deleted_events = c.execute("DELETE FROM events WHERE span_id='' OR span_id NOT IN (SELECT span_id FROM calls)", [])?;
                c.execute(
                    "DELETE FROM p.payloads WHERE span_id NOT IN (SELECT span_id FROM calls)",
                    [],
                )?;
                let e = sh.epoch.fetch_add(1, Ordering::AcqRel) + 1;
                meta_set(c, "epoch", &e.to_string())?;
            }
            let e2 = sh.epoch.load(Ordering::Relaxed);
            let seq = insert_event(
                c,
                e2,
                "",
                "admin.cleared",
                at,
                None,
                &json!({"scope": label, "deletedCalls": spans.len()}),
            )?;
            pushed.push((seq, String::new(), "admin.cleared".into(), at as i64, None));
            Ok(
                json!({"scope": label, "deletedCalls": spans.len(), "deletedEvents": deleted_events, "keptRunning": running, "epoch": e2, "note": "Deleted rows are overwritten in place (secure_delete) but copies in backups or earlier exports are not touched."}),
            )
        }
    }
}

/// Bytes of pages in use in one database (free pages are reusable, so they do not count against the quota).
fn used_bytes(c: &Connection, db: &str) -> u64 {
    let n = |what: &str| -> i64 {
        c.query_row(&format!("PRAGMA {db}.{what}"), [], |x| x.get::<_, i64>(0))
            .unwrap_or(0)
    };
    u64::try_from((n("page_count") - n("freelist_count")).max(0) * n("page_size")).unwrap_or(0)
}

fn db_bytes(c: &Connection) -> u64 {
    used_bytes(c, "main") + used_bytes(c, "p")
}

fn sweep(c: &Connection, sh: &Shared) -> Result<Value, TraceError> {
    let pol = sh
        .policy
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let now = now_ms();
    let mut removed = 0usize;
    let cutoff = now.saturating_sub(u64::from(pol.ttl_days) * 86_400_000);
    let old = finished_spans(c, "finished_ms<?1", &[&(cutoff as i64)])?;
    removed += old.len();
    delete_spans(c, &old)?;
    c.execute(
        "DELETE FROM events WHERE span_id='' AND at_ms<?1",
        [cutoff as i64],
    )?;
    // Payloads whose call is gone (an interrupted write) are orphans.
    let orphans = c.execute(
        "DELETE FROM p.payloads WHERE span_id NOT IN (SELECT span_id FROM calls)",
        [],
    )?;
    let count: i64 = c.query_row("SELECT COUNT(*) FROM calls", [], |r| r.get(0))?;
    if u64::try_from(count).unwrap_or(0) > pol.max_calls {
        let excess = i64::try_from(u64::try_from(count).unwrap_or(0) - pol.max_calls).unwrap_or(0);
        let mut st = c.prepare(&format!("SELECT span_id FROM calls WHERE finished_ms IS NOT NULL AND status NOT IN ({STATES_OPEN}) ORDER BY first_seq LIMIT ?1"))?;
        let spans: Vec<String> = st
            .query_map([excess], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        removed += spans.len();
        delete_spans(c, &spans)?;
    }
    let mut guard = 0;
    while db_bytes(c) > pol.max_bytes && guard < 5000 {
        guard += 1;
        let mut st = c.prepare(&format!("SELECT span_id FROM calls WHERE finished_ms IS NOT NULL AND status NOT IN ({STATES_OPEN}) ORDER BY first_seq LIMIT 8"))?;
        let spans: Vec<String> = st.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        if spans.is_empty() {
            break;
        }
        removed += spans.len();
        delete_spans(c, &spans)?;
    }
    let _ = c.execute_batch("PRAGMA wal_checkpoint(PASSIVE)");
    // Set-aside copies keep the same content, so they live no longer than it would have.
    let (copies, kept_copies) = remove_set_aside(&sh.dir, Some(cutoff));
    Ok(
        json!({"removedCalls": removed, "orphanPayloads": orphans, "removedCopies": copies, "keptCopies": kept_copies}),
    )
}
