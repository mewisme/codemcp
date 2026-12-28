use codemcp_protocol::{Category, ErrorCode};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

const SCHEMA_VERSION: i64 = 4;
/// How long a finished row with an idempotency key is kept, so that the key stays refused however busy the journal is.
const KEY_RETAIN_MS: i64 = 24 * 60 * 60 * 1000;
/// The bound on those rows, counted back from the newest one.
const KEY_RETAIN_ROWS: i64 = 20_000;

/// Most operation rows kept. Older finished rows are dropped; open and unknown rows are never dropped.
const RETAIN_ROWS: i64 = 2000;

/// Lease state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// No window may run tools. A valid resting state.
    None,
    /// One window holds the lease.
    Active,
    /// The holder stopped admitting work; handoff is settling.
    Transferring,
    /// Unknown side effects or a lost holder: needs explicit reconciliation.
    Blocked,
}

impl State {
    /// The holder still has its generation: work admitted under it keeps running and what belongs to it stays open.
    /// Only `active` admits new work.
    pub fn is_held(self) -> bool {
        matches!(self, State::Active | State::Transferring)
    }

    fn parse(s: &str) -> State {
        match s {
            "active" => State::Active,
            "transferring" => State::Transferring,
            "blocked" => State::Blocked,
            _ => State::None,
        }
    }
}

/// Why the lease is blocked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockReason {
    /// An effectful operation was dispatched and its outcome is unknown.
    UnknownInflight,
    /// The holder vanished with effects possibly still running.
    HolderLost,
    /// The workspace host disconnected with effects possibly still running.
    RemoteDisconnected,
}

impl BlockReason {
    fn as_str(self) -> &'static str {
        match self {
            BlockReason::UnknownInflight => "unknownInflight",
            BlockReason::HolderLost => "holderLost",
            BlockReason::RemoteDisconnected => "remoteDisconnected",
        }
    }
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "unknownInflight" => Self::UnknownInflight,
            "holderLost" => Self::HolderLost,
            "remoteDisconnected" => Self::RemoteDisconnected,
            _ => return None,
        })
    }
}

/// What the journal records about who asked for an operation and why.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OpMeta<'a> {
    /// Authenticated caller; scopes the idempotency key.
    pub caller: &'a str,
    /// Caller-chosen key; an effectful operation with a used key is refused.
    pub idempotency_key: Option<&'a str>,
    /// The work happens outside the workspace (a browser, an upstream server, a subagent): if the gateway stops while
    /// it runs, its outcome is unknown without blocking the workspace.
    pub external: bool,
    /// What the caller intends.
    pub intent: Option<&'a str>,
    /// Logical agent.
    pub agent_id: Option<&'a str>,
    /// Agent attempt.
    pub attempt: Option<u64>,
    /// Source revision the call was based on.
    pub source_revision: Option<&'a str>,
    /// Isolated execution workspace.
    pub execution_workspace: Option<&'a str>,
    /// Ingress the call arrived on (metadata only, never a privilege).
    pub ingress: Option<&'a str>,
    /// Sanitized one-line description (no output, no file contents).
    pub summary: Option<&'a str>,
    /// The operation whose code made this call (an `eval` cell calling a tool through the capability bridge).
    pub parent_operation: Option<&'a str>,
}

/// Filter of [`Coordinator::list_operations`].
#[derive(Debug, Clone, Default)]
pub struct OpFilter<'a> {
    /// Only this activation generation.
    pub generation: Option<i64>,
    /// Only this caller.
    pub caller: Option<&'a str>,
    /// Only operations that have not ended.
    pub open_only: bool,
    /// Only effectful operations that block deactivation.
    pub blocking_only: bool,
    /// Rows older than this `seq`.
    pub before: Option<i64>,
    /// Page size (1..=500).
    pub limit: usize,
}

/// One row of the operation journal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpRow {
    /// Journal sequence (newest is largest).
    pub seq: i64,
    /// Operation id.
    pub op_id: String,
    /// Activation generation.
    pub generation: i64,
    /// Privilege category.
    pub category: String,
    /// Tool.
    pub tool: String,
    /// `dispatched`, `completed`, `failed`, `cancelled`, `unknown` or `reconciled`.
    pub state: String,
    /// Authenticated caller.
    pub caller: Option<String>,
    /// Logical agent.
    pub agent_id: Option<String>,
    /// Ingress (metadata).
    pub ingress: Option<String>,
    /// Start, ms since the epoch (absent for rows from before this was recorded).
    pub started_ms: Option<i64>,
    /// Last change, ms since the epoch.
    pub updated_ms: Option<i64>,
    /// Sanitized description.
    pub summary: Option<String>,
    /// A stop was requested and has not been confirmed.
    pub cancel_requested: bool,
    /// The operation whose code made this call, when it is a nested call of an `eval` cell.
    pub parent_op: Option<String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// How an operation ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Finished normally.
    Completed,
    /// Finished with an error whose effects are known (nothing partial).
    Failed,
    /// Stopped before it had any effect.
    Cancelled,
    /// Effects cannot be determined.
    Unknown,
    /// Effects cannot be determined, but they are outside the workspace (a remote server's): recorded without blocking it.
    Uncertain,
}

impl Outcome {
    fn as_str(self) -> &'static str {
        match self {
            Outcome::Completed => "completed",
            Outcome::Failed => "failed",
            Outcome::Cancelled => "cancelled",
            Outcome::Unknown => "unknown",
            Outcome::Uncertain => "uncertain",
        }
    }
}

/// Current lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    /// Lease state.
    pub state: State,
    /// Holder window (active / transferring).
    pub window_id: Option<String>,
    /// Workspace identity the holder was granted.
    pub workspace_identity: Option<String>,
    /// Fencing token of the latest grant.
    pub generation: i64,
    /// Window that requested the handoff.
    pub pending_target: Option<String>,
    /// Set while `blocked`.
    pub blocked_reason: Option<BlockReason>,
}

/// Why a request was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Denied {
    /// Another window holds the lease.
    #[error("another window holds the active workspace")]
    Held,
    /// The lease is blocked and needs reconciliation.
    #[error("the active workspace is blocked ({0:?}); reconcile to continue")]
    Blocked(BlockReason),
    /// The window never registered (or already left).
    #[error("window is not registered")]
    NotRegistered,
    /// The window has no workspace open.
    #[error("window has no workspace folder")]
    NoWorkspace,
    /// Nobody holds the lease.
    #[error("no workspace is active")]
    NotActive,
    /// The generation or workspace changed after the request was created.
    #[error("the active workspace changed since this request was created")]
    WorkspaceChanged,
    /// The holder's workspace host is not connected.
    #[error("the workspace host is disconnected")]
    HostDisconnected,
    /// Effectful operations are still running.
    #[error("{0} operation(s) still in flight")]
    Busy(usize),
    /// The operation id was already used.
    #[error("duplicate operation id")]
    Duplicate,
    /// The idempotency key was already used by an earlier operation; it is never run again.
    #[error("idempotency key already used by an operation that is {0}")]
    Replayed(String),
    /// No handoff is pending.
    #[error("no handoff is pending")]
    NotTransferring,
}

impl Denied {
    /// Protocol error code for this refusal.
    pub fn code(&self) -> ErrorCode {
        match self {
            Denied::Held | Denied::NotActive | Denied::Blocked(_) => ErrorCode::NotActive,
            Denied::WorkspaceChanged => ErrorCode::WorkspaceChanged,
            Denied::HostDisconnected => ErrorCode::RemoteDisconnected,
            Denied::NotRegistered
            | Denied::NoWorkspace
            | Denied::Busy(_)
            | Denied::Duplicate
            | Denied::NotTransferring => ErrorCode::InvalidRequest,
            Denied::Replayed(_) => ErrorCode::Conflict,
        }
    }
}

/// Coordinator failure.
#[derive(Debug, thiserror::Error)]
pub enum CoordError {
    /// Policy refusal.
    #[error(transparent)]
    Denied(#[from] Denied),
    /// Storage failure (message is sanitized of paths).
    #[error("storage error: {0}")]
    Storage(String),
    /// The database was written by a newer version, which this one must not touch.
    #[error("schema {0} is newer than supported")]
    SchemaNewer(i64),
}

impl From<rusqlite::Error> for CoordError {
    fn from(e: rusqlite::Error) -> Self {
        // rusqlite messages can include file paths: keep only the error class.
        let class = match &e {
            rusqlite::Error::SqliteFailure(f, _) => format!("{:?}", f.code),
            _ => "query".to_owned(),
        };
        CoordError::Storage(class)
    }
}

/// Registration data supplied by a window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    /// Ephemeral id of this window instance.
    pub window_id: String,
    /// Human label (workspace name).
    pub label: String,
    /// Editor product, informational.
    pub editor: String,
    /// Where the window runs, as people are shown it (`wsl+Debian`, `local`); not part of the identity.
    pub environment: String,
    /// Workspace identity, if a folder is open.
    pub workspace_identity: Option<String>,
}

/// Result of registering a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Registered {
    /// The window already held the lease before the gateway restarted and was resumed.
    pub resumed_holder: bool,
}

/// Public view of a window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowView {
    /// Registration data.
    #[serde(flatten)]
    pub info: WindowInfo,
    /// Holds the lease.
    pub is_holder: bool,
    /// The window's workspace host is reachable.
    pub host_connected: bool,
}

/// Lease plus windows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// Current lease.
    pub lease: Lease,
    /// Registered windows.
    pub windows: Vec<WindowView>,
}

/// Fence a request carries and that is re-checked at admission and at execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Admission<'a> {
    /// Requesting window instance.
    pub window_id: &'a str,
    /// Workspace identity the request was authorized for.
    pub workspace_identity: &'a str,
    /// Activation generation the request was authorized for.
    pub generation: i64,
}

/// Result of a handoff step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transfer {
    /// The lease was granted (possibly after a handoff).
    Completed {
        /// New fencing token.
        generation: i64,
    },
    /// The requester already held the lease.
    AlreadyActive {
        /// Current fencing token.
        generation: i64,
    },
    /// The holder is quiescing; effectful operations are still running.
    Waiting {
        /// Number of operations still open.
        inflight: usize,
    },
    /// Handoff target vanished; the lease was released to `none`.
    Released,
}

struct WindowEntry {
    info: WindowInfo,
    host_connected: bool,
}

/// The coordinator. Single writer; see the crate docs.
pub struct Coordinator {
    conn: Connection,
    windows: BTreeMap<String, WindowEntry>,
    /// Handoffs started by this process; the number of the pending one while `transferring`.
    handoffs: u64,
    /// The generation whose handoff reached its deadline in this process: blocked, but its work was not stopped.
    overdue: Option<i64>,
}

const EFFECTFUL_OPEN: &str = "SELECT COUNT(*) FROM operations WHERE generation=?1 AND category<>'read' AND state IN ('dispatched','unknown')";

impl Coordinator {
    /// Opens (creating or migrating) the database at `path`.
    ///
    /// A database that exists but is not valid SQLite is an error (`Storage("NotADatabase")`); the caller decides
    /// whether to quarantine it and call [`Coordinator::open_fresh`], which seeds the generation counter above any
    /// generation a previous incarnation could have issued.
    pub fn open(path: &Path) -> Result<Self, CoordError> {
        Self::open_inner(path, 0)
    }

    /// Opens a brand-new database whose generation counter starts at `seed` (use a value derived from time so it is
    /// larger than anything issued before the previous database was lost).
    pub fn open_fresh(path: &Path, seed: i64) -> Result<Self, CoordError> {
        Self::open_inner(path, seed)
    }

    fn open_inner(path: &Path, seed: i64) -> Result<Self, CoordError> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(CoordError::SchemaNewer(version));
        }
        if version < 1 {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS lease(
                    id INTEGER PRIMARY KEY CHECK(id = 1),
                    state TEXT NOT NULL,
                    window_id TEXT,
                    workspace TEXT,
                    generation INTEGER NOT NULL,
                    pending_target TEXT,
                    blocked_reason TEXT);
                 CREATE TABLE IF NOT EXISTS grants(
                    generation INTEGER PRIMARY KEY,
                    window_id TEXT NOT NULL,
                    workspace TEXT NOT NULL,
                    ended INTEGER NOT NULL DEFAULT 0,
                    end_reason TEXT);
                 CREATE TABLE IF NOT EXISTS operations(
                    op_id TEXT PRIMARY KEY,
                    generation INTEGER NOT NULL,
                    category TEXT NOT NULL,
                    tool TEXT NOT NULL,
                    state TEXT NOT NULL,
                    caller TEXT,
                    idempotency_key TEXT,
                    intent TEXT,
                    agent_id TEXT,
                    attempt INTEGER,
                    source_revision TEXT,
                    execution_workspace TEXT);
                 CREATE INDEX IF NOT EXISTS operations_open ON operations(generation, state);
                 PRAGMA user_version = 1;
                 COMMIT;",
            )?;
        }
        if version < 2 {
            // Rows that predate these columns keep NULLs (shown without a start time).
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 ALTER TABLE operations ADD COLUMN ingress TEXT;
                 ALTER TABLE operations ADD COLUMN started_ms INTEGER;
                 ALTER TABLE operations ADD COLUMN updated_ms INTEGER;
                 ALTER TABLE operations ADD COLUMN summary TEXT;
                 ALTER TABLE operations ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0;
                 PRAGMA user_version = 2;
                 COMMIT;",
            )?;
        }
        if version < 3 {
            // Calls made by the code of an `eval` cell name the operation that ran the cell.
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 ALTER TABLE operations ADD COLUMN parent_op TEXT;
                 PRAGMA user_version = 3;
                 COMMIT;",
            )?;
        }
        if version < 4 {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 ALTER TABLE operations ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
                 PRAGMA user_version = 4;
                 COMMIT;",
            )?;
        }
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS operations_idempotency
             ON operations(caller, idempotency_key) WHERE idempotency_key IS NOT NULL;",
        )?;
        // On every open: a crash between the first two commits of a new database left it without its lease.
        conn.execute(
            "INSERT OR IGNORE INTO lease(id,state,generation)
             SELECT 1,'none',MAX(?1,(SELECT COALESCE(MAX(generation),0) FROM grants))",
            params![seed],
        )?;
        let mut c = Self {
            conn,
            windows: BTreeMap::new(),
            handoffs: 0,
            overdue: None,
        };
        c.recover_operations()?;
        Ok(c)
    }

    /// After a restart nothing is known about operations that were in flight: reads are cancelled, work outside the
    /// workspace becomes `uncertain`, and the other effectful ones become `unknown` (never replayed, they keep blocking
    /// handoff).
    fn recover_operations(&mut self) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE operations SET state='cancelled' WHERE state='dispatched' AND category='read'",
            [],
        )?;
        tx.execute(
            "UPDATE operations SET state='uncertain' WHERE state='dispatched' AND external=1",
            [],
        )?;
        tx.execute(
            "UPDATE operations SET state='unknown' WHERE state='dispatched'",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn read_lease(tx: &Transaction) -> Result<Lease, CoordError> {
        Ok(tx.query_row(
            "SELECT state,window_id,workspace,generation,pending_target,blocked_reason FROM lease WHERE id=1",
            [],
            |r| {
                Ok(Lease {
                    state: State::parse(&r.get::<_, String>(0)?),
                    window_id: r.get(1)?,
                    workspace_identity: r.get(2)?,
                    generation: r.get(3)?,
                    pending_target: r.get(4)?,
                    blocked_reason: r.get::<_, Option<String>>(5)?.as_deref().and_then(BlockReason::parse),
                })
            },
        )?)
    }

    /// Current lease.
    pub fn lease(&mut self) -> Result<Lease, CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        Self::read_lease(&tx)
    }

    /// Lease plus registered windows.
    pub fn snapshot(&mut self) -> Result<Snapshot, CoordError> {
        let lease = self.lease()?;
        let windows = self
            .windows
            .values()
            .map(|w| WindowView {
                info: w.info.clone(),
                is_holder: lease.window_id.as_deref() == Some(w.info.window_id.as_str())
                    && lease.state.is_held(),
                host_connected: w.host_connected,
            })
            .collect();
        Ok(Snapshot { lease, windows })
    }

    /// Registers (or updates) a window. A window that held the lease before a gateway restart is resumed.
    pub fn register_window(&mut self, info: WindowInfo) -> Result<Registered, CoordError> {
        let lease = self.lease()?;
        let holds =
            lease.state.is_held() && lease.window_id.as_deref() == Some(info.window_id.as_str());
        let resumed_holder = holds && !self.windows.contains_key(&info.window_id);
        let identity_changed =
            holds && info.workspace_identity.as_deref() != lease.workspace_identity.as_deref();
        match self.windows.get_mut(&info.window_id) {
            Some(w) => w.info = info,
            None => {
                self.windows.insert(
                    info.window_id.clone(),
                    WindowEntry {
                        info,
                        host_connected: true,
                    },
                );
            }
        }
        if identity_changed {
            // The holder now shows a different set of folders: the lease was granted for the old workspace.
            let tx = self
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            let lease = Self::read_lease(&tx)?;
            Self::release_holder(&tx, &lease, BlockReason::HolderLost, "workspaceChanged")?;
            tx.commit()?;
        }
        Ok(Registered { resumed_holder })
    }

    /// Records whether a window's workspace host is reachable. Losing the host of the holder while effectful
    /// operations are open blocks the lease (their effects are unknown); otherwise requests simply fail.
    pub fn set_host_connected(
        &mut self,
        window_id: &str,
        connected: bool,
    ) -> Result<(), CoordError> {
        let w = self
            .windows
            .get_mut(window_id)
            .ok_or(Denied::NotRegistered)?;
        w.host_connected = connected;
        if connected {
            return Ok(());
        }
        self.end_overdue(window_id)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state.is_held() && lease.window_id.as_deref() == Some(window_id) {
            let open: i64 =
                tx.query_row(EFFECTFUL_OPEN, params![lease.generation], |r| r.get(0))?;
            if open > 0 {
                Self::end_grant(&tx, lease.generation, "remoteDisconnected")?;
                Self::block(&tx, BlockReason::RemoteDisconnected)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// The window's connection dropped or it left. A holder is released when nothing effectful is open, otherwise
    /// the lease becomes `blocked`; a handoff target that vanishes aborts the handoff.
    pub fn window_gone(&mut self, window_id: &str) -> Result<(), CoordError> {
        self.windows.remove(window_id);
        self.end_overdue(window_id)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        match lease.state {
            State::Active | State::Transferring
                if lease.window_id.as_deref() == Some(window_id) =>
            {
                Self::release_holder(&tx, &lease, BlockReason::HolderLost, "holderGone")?;
            }
            State::Transferring if lease.pending_target.as_deref() == Some(window_id) => {
                tx.execute(
                    "UPDATE lease SET state='active', pending_target=NULL WHERE id=1",
                    [],
                )?;
            }
            _ => {}
        }
        tx.commit()?;
        Ok(())
    }

    fn end_grant(tx: &Transaction, generation: i64, reason: &str) -> Result<(), CoordError> {
        tx.execute(
            "UPDATE grants SET ended=1, end_reason=?2 WHERE generation=?1 AND ended=0",
            params![generation, reason],
        )?;
        Ok(())
    }

    fn block(tx: &Transaction, reason: BlockReason) -> Result<(), CoordError> {
        tx.execute(
            "UPDATE lease SET state='blocked', pending_target=NULL, blocked_reason=?1 WHERE id=1",
            params![reason.as_str()],
        )?;
        Ok(())
    }

    /// Ends the holder's grant: back to `none` when nothing effectful is open (open reads are cancelled),
    /// otherwise `blocked` with `reason`.
    fn release_holder(
        tx: &Transaction,
        lease: &Lease,
        reason: BlockReason,
        why: &str,
    ) -> Result<(), CoordError> {
        let open: i64 = tx.query_row(EFFECTFUL_OPEN, params![lease.generation], |r| r.get(0))?;
        Self::end_grant(tx, lease.generation, why)?;
        if open > 0 {
            return Self::block(tx, reason);
        }
        tx.execute(
            "UPDATE operations SET state='cancelled' WHERE generation=?1 AND state='dispatched'",
            params![lease.generation],
        )?;
        tx.execute(
            "UPDATE lease SET state='none', window_id=NULL, workspace=NULL, pending_target=NULL, blocked_reason=NULL WHERE id=1",
            [],
        )?;
        Ok(())
    }

    fn grant(
        tx: &Transaction,
        prev: i64,
        window: &str,
        workspace: &str,
    ) -> Result<i64, CoordError> {
        let g = prev + 1;
        tx.execute(
            "UPDATE lease SET state='active', window_id=?1, workspace=?2, generation=?3, pending_target=NULL, blocked_reason=NULL WHERE id=1",
            params![window, workspace, g],
        )?;
        tx.execute(
            "INSERT INTO grants(generation,window_id,workspace) VALUES(?1,?2,?3)",
            params![g, window, workspace],
        )?;
        Ok(g)
    }

    fn window_workspace(&self, window_id: &str) -> Result<String, Denied> {
        let w = self.windows.get(window_id).ok_or(Denied::NotRegistered)?;
        w.info.workspace_identity.clone().ok_or(Denied::NoWorkspace)
    }

    /// Activates `window_id` if nobody holds the lease; when another window holds it this starts a handoff
    /// (the holder stops admitting new work) and completes it immediately if nothing effectful is running.
    pub fn activate(&mut self, window_id: &str) -> Result<Transfer, CoordError> {
        let workspace = self.window_workspace(window_id)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        let out: Result<Transfer, Denied> = match lease.state {
            State::Blocked => {
                return Err(Denied::Blocked(
                    lease.blocked_reason.unwrap_or(BlockReason::UnknownInflight),
                )
                .into());
            }
            State::None => Ok(Transfer::Completed {
                generation: Self::grant(&tx, lease.generation, window_id, &workspace)?,
            }),
            State::Active if lease.window_id.as_deref() == Some(window_id) => {
                Ok(Transfer::AlreadyActive {
                    generation: lease.generation,
                })
            }
            State::Transferring if lease.pending_target.as_deref() == Some(window_id) => {
                Self::settle(&tx, &lease, &self.windows, false)?
            }
            State::Transferring => return Err(Denied::Held.into()),
            State::Active => {
                tx.execute(
                    "UPDATE lease SET state='transferring', pending_target=?1 WHERE id=1",
                    params![window_id],
                )?;
                self.handoffs += 1;
                let lease = Self::read_lease(&tx)?;
                Self::settle(&tx, &lease, &self.windows, false)?
            }
        };
        tx.commit()?;
        Ok(out?)
    }

    /// The number of the handoff that is pending now. A handoff that was aborted and one that began later under the
    /// same generation have different numbers.
    pub fn pending_handoff(&mut self) -> Result<Option<u64>, CoordError> {
        Ok((self.lease()?.state == State::Transferring).then_some(self.handoffs))
    }

    /// The lease whose work stays alive: held, or blocked because its handoff reached the deadline. That deadline ends the
    /// wait, not the work, which goes on until the person reconciles or its window or workspace host is gone.
    pub fn running_lease(&mut self) -> Result<Option<Lease>, CoordError> {
        let lease = self.lease()?;
        let overdue = lease.state == State::Blocked && self.overdue == Some(lease.generation);
        Ok((lease.state.is_held() || overdue).then_some(lease))
    }

    /// The window (or its workspace host) that ran the overdue work is gone, and the work with it.
    fn end_overdue(&mut self, window_id: &str) -> Result<(), CoordError> {
        if self.overdue.is_some() && self.lease()?.window_id.as_deref() == Some(window_id) {
            self.overdue = None;
        }
        Ok(())
    }

    /// Advances a pending handoff. `deadline_passed` turns "still waiting" into `blocked`.
    pub fn settle_transfer(&mut self, deadline_passed: bool) -> Result<Transfer, CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state != State::Transferring {
            return Err(Denied::NotTransferring.into());
        }
        let out = Self::settle(&tx, &lease, &self.windows, deadline_passed)?;
        tx.commit()?;
        if matches!(out, Err(Denied::Blocked(_))) {
            self.overdue = Some(lease.generation);
        }
        Ok(out?)
    }

    fn settle(
        tx: &Transaction,
        lease: &Lease,
        windows: &BTreeMap<String, WindowEntry>,
        deadline_passed: bool,
    ) -> Result<Result<Transfer, Denied>, CoordError> {
        let open: i64 = tx.query_row(EFFECTFUL_OPEN, params![lease.generation], |r| r.get(0))?;
        if open > 0 {
            if deadline_passed {
                Self::end_grant(tx, lease.generation, "unknownInflight")?;
                Self::block(tx, BlockReason::UnknownInflight)?;
                return Ok(Err(Denied::Blocked(BlockReason::UnknownInflight)));
            }
            return Ok(Ok(Transfer::Waiting {
                inflight: usize::try_from(open).unwrap_or(usize::MAX),
            }));
        }
        Self::end_grant(tx, lease.generation, "transferred")?;
        tx.execute(
            "UPDATE operations SET state='cancelled' WHERE generation=?1 AND state='dispatched'",
            params![lease.generation],
        )?;
        let target = lease.pending_target.as_deref().and_then(|t| windows.get(t));
        match target.and_then(|t| {
            t.info
                .workspace_identity
                .as_deref()
                .map(|w| (t.info.window_id.as_str(), w))
        }) {
            Some((window, workspace)) => Ok(Ok(Transfer::Completed {
                generation: Self::grant(tx, lease.generation, window, workspace)?,
            })),
            None => {
                tx.execute(
                    "UPDATE lease SET state='none', window_id=NULL, workspace=NULL, pending_target=NULL WHERE id=1",
                    [],
                )?;
                Ok(Ok(Transfer::Released))
            }
        }
    }

    /// Voluntary release by the holder. Refused while effectful operations are open.
    pub fn deactivate(&mut self, window_id: &str, generation: i64) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state != State::Active
            || lease.window_id.as_deref() != Some(window_id)
            || lease.generation != generation
        {
            return Err(Denied::WorkspaceChanged.into());
        }
        let open: i64 = tx.query_row(EFFECTFUL_OPEN, params![generation], |r| r.get(0))?;
        if open > 0 {
            return Err(Denied::Busy(usize::try_from(open).unwrap_or(usize::MAX)).into());
        }
        Self::release_holder(&tx, &lease, BlockReason::HolderLost, "deactivated")?;
        tx.commit()?;
        Ok(())
    }

    /// Operator reconciliation. A blocked lease becomes `none` and what it left open is marked reconciled (it stays in the
    /// history but no longer blocks anything). A held lease stays: only its operations of unknown outcome are marked, never
    /// one that still runs. Returns whether there was anything to reconcile.
    pub fn reconcile(&mut self) -> Result<bool, CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state != State::Blocked {
            let marked = tx.execute(
                "UPDATE operations SET state='reconciled', updated_ms=?1 WHERE state IN ('unknown','uncertain')",
                params![now_ms()],
            )?;
            tx.commit()?;
            return Ok(marked > 0);
        }
        tx.execute(
            "UPDATE operations SET state='reconciled' WHERE state IN ('dispatched','unknown','uncertain')",
            [],
        )?;
        tx.execute(
            "UPDATE lease SET state='none', window_id=NULL, workspace=NULL, pending_target=NULL, blocked_reason=NULL WHERE id=1",
            [],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Admission/execution fence. Every request is checked here at entry and again right before it runs.
    pub fn admit(&mut self, a: &Admission<'_>) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let lease = Self::read_lease(&tx)?;
        Self::check(&lease, a, &self.windows)?;
        Ok(())
    }

    fn check(
        lease: &Lease,
        a: &Admission<'_>,
        windows: &BTreeMap<String, WindowEntry>,
    ) -> Result<(), Denied> {
        match lease.state {
            State::None => return Err(Denied::NotActive),
            State::Blocked => {
                return Err(Denied::Blocked(
                    lease.blocked_reason.unwrap_or(BlockReason::UnknownInflight),
                ));
            }
            State::Transferring => return Err(Denied::NotActive), // the holder stopped admitting new work
            State::Active => {}
        }
        if lease.window_id.as_deref() != Some(a.window_id) {
            return Err(Denied::NotActive);
        }
        if lease.generation != a.generation
            || lease.workspace_identity.as_deref() != Some(a.workspace_identity)
        {
            return Err(Denied::WorkspaceChanged);
        }
        if !windows.get(a.window_id).is_some_and(|w| w.host_connected) {
            return Err(Denied::HostDisconnected);
        }
        Ok(())
    }

    /// Records an operation as dispatched after admitting it. Reused ids are refused: an operation is never replayed.
    pub fn begin_operation(
        &mut self,
        a: &Admission<'_>,
        op_id: &str,
        category: Category,
        tool: &str,
    ) -> Result<(), CoordError> {
        self.begin_operation_as(a, op_id, category, tool, &OpMeta::default())
    }

    /// Like [`Self::begin_operation`], recording who asked and why. An idempotency key that an earlier operation
    /// already used is refused with that operation's state (the operation is never run a second time).
    pub fn begin_operation_as(
        &mut self,
        a: &Admission<'_>,
        op_id: &str,
        category: Category,
        tool: &str,
        meta: &OpMeta<'_>,
    ) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        Self::check(&lease, a, &self.windows)?;
        if let Some(key) = meta.idempotency_key {
            Self::refuse_used_key(&tx, meta.caller, key)?;
        }
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO operations(op_id,generation,category,tool,state,caller,idempotency_key,intent,agent_id,attempt,source_revision,execution_workspace,ingress,started_ms,updated_ms,summary,parent_op,external)
             VALUES(?1,?2,?3,?4,'dispatched',?5,?6,?7,?8,?9,?10,?11,?12,?13,?13,?14,?15,?16)",
            params![
                op_id,
                a.generation,
                category.as_str(),
                tool,
                meta.caller,
                meta.idempotency_key,
                meta.intent,
                meta.agent_id,
                meta.attempt.and_then(|n| i64::try_from(n).ok()),
                meta.source_revision,
                meta.execution_workspace,
                meta.ingress,
                now_ms(),
                meta.summary,
                meta.parent_operation,
                meta.external
            ],
        )?;
        if inserted == 0 {
            return Err(Denied::Duplicate.into());
        }
        Self::prune(&tx)?;
        tx.commit()?;
        Ok(())
    }

    /// Refuses `key` when an earlier operation of `caller` used it, as [`Self::begin_operation_as`] does. For asking
    /// before anything else is done for a call.
    pub fn check_idempotency_key(&self, caller: &str, key: &str) -> Result<(), CoordError> {
        Self::refuse_used_key(&self.conn, caller, key)
    }

    fn refuse_used_key(conn: &Connection, caller: &str, key: &str) -> Result<(), CoordError> {
        match conn.query_row(
            "SELECT state FROM operations WHERE caller=?1 AND idempotency_key=?2",
            params![caller, key],
            |r| r.get(0),
        ) {
            Ok(state) => Err(Denied::Replayed(state).into()),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Records how an operation ended. Unknown ids are ignored (the operation may predate a database reset).
    pub fn finish_operation(&mut self, op_id: &str, outcome: Outcome) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE operations SET state=?2, updated_ms=?3 WHERE op_id=?1 AND state IN ('dispatched','unknown')",
            params![op_id, outcome.as_str(), now_ms()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Notes that a stop was requested for an open operation. Idempotent; the operation stays open until it really ends
    /// (a requested stop is not a confirmed one). Returns false when the operation is not open.
    pub fn set_cancel_requested(&mut self, op_id: &str) -> Result<bool, CoordError> {
        let n = self.conn.execute(
            "UPDATE operations SET cancel_requested=1, updated_ms=?2 WHERE op_id=?1 AND state IN ('dispatched','unknown')",
            params![op_id, now_ms()],
        )?;
        Ok(n > 0)
    }

    /// One page of the operation journal, newest first. `before` is the `seq` of the last row of the previous page.
    pub fn list_operations(&mut self, f: &OpFilter<'_>) -> Result<Vec<OpRow>, CoordError> {
        let mut sql = String::from(
            "SELECT rowid,op_id,generation,category,tool,state,caller,agent_id,ingress,started_ms,updated_ms,summary,cancel_requested,parent_op FROM operations WHERE 1=1",
        );
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(g) = f.generation {
            args.push(g.into());
            sql += &format!(" AND generation=?{}", args.len());
        }
        if let Some(c) = f.caller {
            args.push(c.to_owned().into());
            sql += &format!(" AND caller=?{}", args.len());
        }
        if f.open_only {
            sql += " AND state IN ('dispatched','unknown')";
        }
        if f.blocking_only {
            sql += " AND category<>'read' AND state IN ('dispatched','unknown')";
        }
        if let Some(b) = f.before {
            args.push(b.into());
            sql += &format!(" AND rowid<?{}", args.len());
        }
        args.push(i64::try_from(f.limit.clamp(1, 500)).unwrap_or(50).into());
        sql += &format!(" ORDER BY rowid DESC LIMIT ?{}", args.len());
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(args.iter()), Self::op_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// One operation by id.
    pub fn get_operation(&mut self, op_id: &str) -> Result<Option<OpRow>, CoordError> {
        let mut stmt = self.conn.prepare(
            "SELECT rowid,op_id,generation,category,tool,state,caller,agent_id,ingress,started_ms,updated_ms,summary,cancel_requested,parent_op FROM operations WHERE op_id=?1",
        )?;
        let mut rows = stmt.query_map(params![op_id], Self::op_row)?;
        Ok(rows.next().transpose()?)
    }

    fn op_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<OpRow> {
        Ok(OpRow {
            seq: r.get(0)?,
            op_id: r.get(1)?,
            generation: r.get(2)?,
            category: r.get(3)?,
            tool: r.get(4)?,
            state: r.get(5)?,
            caller: r.get(6)?,
            agent_id: r.get(7)?,
            ingress: r.get(8)?,
            started_ms: r.get(9)?,
            updated_ms: r.get(10)?,
            summary: r.get(11)?,
            cancel_requested: r.get::<_, i64>(12)? != 0,
            parent_op: r.get(13)?,
        })
    }

    /// Drops the oldest finished rows beyond the retention limit. Open and unknown rows are never dropped; a row with
    /// an idempotency key is kept for [`KEY_RETAIN_MS`], within [`KEY_RETAIN_ROWS`].
    fn prune(tx: &Transaction) -> Result<(), CoordError> {
        tx.execute(
            "DELETE FROM operations WHERE state NOT IN ('dispatched','unknown')
             AND rowid <= (SELECT COALESCE(MAX(rowid),0) FROM operations) - ?1
             AND (idempotency_key IS NULL OR COALESCE(started_ms,0) < ?2
                  OR rowid <= (SELECT COALESCE(MAX(rowid),0) FROM operations) - ?3)",
            params![RETAIN_ROWS, now_ms() - KEY_RETAIN_MS, KEY_RETAIN_ROWS],
        )?;
        Ok(())
    }

    /// Number of effectful operations still open for `generation`.
    pub fn open_effectful(&mut self, generation: i64) -> Result<usize, CoordError> {
        let n: i64 = self
            .conn
            .query_row(EFFECTFUL_OPEN, params![generation], |r| r.get(0))?;
        Ok(usize::try_from(n).unwrap_or(usize::MAX))
    }

    /// Verifies the invariants on persisted history. Returns the number of grants.
    pub fn audit(&mut self) -> Result<Result<usize, String>, CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let mut stmt = tx.prepare("SELECT generation, ended FROM grants ORDER BY generation")?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        drop(stmt);
        let lease = Self::read_lease(&tx)?;
        let open_grants = rows.iter().filter(|(_, e)| *e == 0).count();
        let should_be_open = lease.state.is_held();
        if open_grants > 1 {
            return Ok(Err(format!("{open_grants} open grants")));
        }
        if open_grants == 1 && !should_be_open {
            return Ok(Err("open grant while lease is not held".into()));
        }
        if open_grants == 0 && should_be_open {
            return Ok(Err("lease held without an open grant".into()));
        }
        let mut prev: Option<(i64, i64)> = None;
        for (g, ended) in &rows {
            if let Some((pg, pended)) = prev {
                if *g <= pg {
                    return Ok(Err(format!("generation not increasing {pg}->{g}")));
                }
                if pended == 0 {
                    return Ok(Err(format!("grant {g} began while {pg} was still open")));
                }
            }
            prev = Some((*g, *ended));
        }
        if let Some((last, _)) = prev
            && lease.generation < last
        {
            return Ok(Err("lease generation behind grant history".into()));
        }
        Ok(Ok(rows.len()))
    }
}
