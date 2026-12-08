use codemcp_protocol::{Category, ErrorCode};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

const SCHEMA_VERSION: i64 = 1;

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
}

impl Outcome {
    fn as_str(self) -> &'static str {
        match self {
            Outcome::Completed => "completed",
            Outcome::Failed => "failed",
            Outcome::Cancelled => "cancelled",
            Outcome::Unknown => "unknown",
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
    /// Remote kind/name (`wsl+Debian`) or `local`.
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
            return Err(CoordError::Storage(format!(
                "schema {version} is newer than supported {SCHEMA_VERSION}"
            )));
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
            conn.execute(
                "INSERT OR IGNORE INTO lease(id,state,generation) VALUES(1,'none',?1)",
                params![seed],
            )?;
        }
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS operations_idempotency
             ON operations(caller, idempotency_key) WHERE idempotency_key IS NOT NULL;",
        )?;
        let mut c = Self {
            conn,
            windows: BTreeMap::new(),
        };
        c.recover_operations()?;
        Ok(c)
    }

    /// After a restart nothing is known about operations that were in flight: effectful ones become `unknown`
    /// (never replayed, they keep blocking handoff), reads are cancelled.
    fn recover_operations(&mut self) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE operations SET state='cancelled' WHERE state='dispatched' AND category='read'",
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
                    && matches!(lease.state, State::Active | State::Transferring),
                host_connected: w.host_connected,
            })
            .collect();
        Ok(Snapshot { lease, windows })
    }

    /// Registers (or updates) a window. A window that held the lease before a gateway restart is resumed.
    pub fn register_window(&mut self, info: WindowInfo) -> Result<Registered, CoordError> {
        let lease = self.lease()?;
        let holds = matches!(lease.state, State::Active | State::Transferring)
            && lease.window_id.as_deref() == Some(info.window_id.as_str());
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
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state == State::Active && lease.window_id.as_deref() == Some(window_id) {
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
                let lease = Self::read_lease(&tx)?;
                Self::settle(&tx, &lease, &self.windows, false)?
            }
        };
        tx.commit()?;
        Ok(out?)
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

    /// Operator reconciliation: `blocked` → `none`. Operations left `unknown` are marked reconciled (they stay in the
    /// history but no longer block anything).
    pub fn reconcile(&mut self) -> Result<bool, CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lease = Self::read_lease(&tx)?;
        if lease.state != State::Blocked {
            return Ok(false);
        }
        tx.execute(
            "UPDATE operations SET state='reconciled' WHERE state IN ('dispatched','unknown')",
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
            let prior: Option<String> = tx
                .query_row(
                    "SELECT state FROM operations WHERE caller=?1 AND idempotency_key=?2",
                    params![meta.caller, key],
                    |r| r.get(0),
                )
                .map(Some)
                .or_else(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    e => Err(e),
                })?;
            if let Some(state) = prior {
                return Err(Denied::Replayed(state).into());
            }
        }
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO operations(op_id,generation,category,tool,state,caller,idempotency_key,intent,agent_id,attempt,source_revision,execution_workspace)
             VALUES(?1,?2,?3,?4,'dispatched',?5,?6,?7,?8,?9,?10,?11)",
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
                meta.execution_workspace
            ],
        )?;
        if inserted == 0 {
            return Err(Denied::Duplicate.into());
        }
        tx.commit()?;
        Ok(())
    }

    /// Records how an operation ended. Unknown ids are ignored (the operation may predate a database reset).
    pub fn finish_operation(&mut self, op_id: &str, outcome: Outcome) -> Result<(), CoordError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE operations SET state=?2 WHERE op_id=?1 AND state IN ('dispatched','unknown')",
            params![op_id, outcome.as_str()],
        )?;
        tx.commit()?;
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
        let should_be_open = matches!(lease.state, State::Active | State::Transferring);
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
