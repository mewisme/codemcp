//! Phase 0 spike: atomic single-active lease with SQLite (BEGIN IMMEDIATE) + OS owner lock.
//! Invariants under test:
//!   I1 at most one active lease at any instant;
//!   I2 generation is strictly monotonic and never reused;
//!   I3 an ambiguous (blocked) state is never auto-released;
//!   I4 stale holders are fenced by generation compare-and-set.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::fs::File;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum State {
    None,
    Active,
    Transferring,
    Blocked,
}

impl State {
    fn as_str(&self) -> &'static str {
        match self {
            State::None => "none",
            State::Active => "active",
            State::Transferring => "transferring",
            State::Blocked => "blocked",
        }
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lease {
    pub state: State,
    pub window_id: Option<String>,
    pub workspace: Option<String>,
    pub generation: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Denied {
    /// Another window holds (or is transferring) the slot.
    Held(Lease),
    /// Compare-and-set fence mismatch (stale generation or wrong window).
    Stale,
    /// State requires operator reconciliation.
    Blocked,
}

pub struct Coordinator {
    conn: Connection,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Coordinator {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS lease(
                id INTEGER PRIMARY KEY CHECK(id = 1),
                state TEXT NOT NULL,
                window_id TEXT,
                workspace TEXT,
                generation INTEGER NOT NULL
             );
             INSERT OR IGNORE INTO lease(id,state,generation) VALUES(1,'none',0);
             CREATE TABLE IF NOT EXISTS grants(
                generation INTEGER PRIMARY KEY,
                window_id TEXT NOT NULL,
                workspace TEXT NOT NULL,
                granted_ms INTEGER NOT NULL,
                released_ms INTEGER
             );",
        )?;
        Ok(Self { conn })
    }

    fn read(tx: &rusqlite::Transaction) -> rusqlite::Result<Lease> {
        tx.query_row(
            "SELECT state,window_id,workspace,generation FROM lease WHERE id=1",
            [],
            |r| {
                Ok(Lease {
                    state: State::parse(&r.get::<_, String>(0)?),
                    window_id: r.get(1)?,
                    workspace: r.get(2)?,
                    generation: r.get(3)?,
                })
            },
        )
    }

    pub fn current(&mut self) -> rusqlite::Result<Lease> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        Self::read(&tx)
    }

    /// Activate only from `none`. Returns the new generation (the fencing token).
    pub fn activate(&mut self, window: &str, workspace: &str) -> rusqlite::Result<Result<i64, Denied>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        match cur.state {
            State::None => {
                let g = cur.generation + 1;
                tx.execute(
                    "UPDATE lease SET state='active',window_id=?1,workspace=?2,generation=?3 WHERE id=1",
                    params![window, workspace, g],
                )?;
                tx.execute(
                    "INSERT INTO grants(generation,window_id,workspace,granted_ms) VALUES(?1,?2,?3,?4)",
                    params![g, window, workspace, now_ms()],
                )?;
                tx.commit()?;
                Ok(Ok(g))
            }
            State::Blocked => Ok(Err(Denied::Blocked)),
            _ => Ok(Err(Denied::Held(cur))),
        }
    }

    /// Voluntary deactivate by the current holder at the expected generation.
    pub fn deactivate(&mut self, window: &str, generation: i64) -> rusqlite::Result<Result<(), Denied>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        if cur.state != State::Active || cur.generation != generation || cur.window_id.as_deref() != Some(window) {
            return Ok(Err(Denied::Stale));
        }
        tx.execute("UPDATE grants SET released_ms=?1 WHERE generation=?2", params![now_ms(), generation])?;
        tx.execute("UPDATE lease SET state='none',window_id=NULL,workspace=NULL WHERE id=1", [])?;
        tx.commit()?;
        Ok(Ok(()))
    }

    /// Transfer barrier step 1: holder stops admitting new work.
    pub fn begin_transfer(&mut self, window: &str, generation: i64) -> rusqlite::Result<Result<(), Denied>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        if cur.state != State::Active || cur.generation != generation || cur.window_id.as_deref() != Some(window) {
            return Ok(Err(Denied::Stale));
        }
        tx.execute("UPDATE lease SET state='transferring' WHERE id=1", [])?;
        tx.commit()?;
        Ok(Ok(()))
    }

    /// Transfer barrier step 2: holder acknowledges quiescence (`safe=true`) -> new generation for `to`;
    /// unknown in-flight effects (`safe=false`) -> `blocked` (never silent takeover).
    pub fn settle_transfer(
        &mut self,
        from: &str,
        generation: i64,
        safe: bool,
        to: (&str, &str),
    ) -> rusqlite::Result<Result<i64, Denied>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        if cur.state != State::Transferring || cur.generation != generation || cur.window_id.as_deref() != Some(from) {
            return Ok(Err(Denied::Stale));
        }
        tx.execute("UPDATE grants SET released_ms=?1 WHERE generation=?2", params![now_ms(), generation])?;
        if !safe {
            tx.execute("UPDATE lease SET state='blocked' WHERE id=1", [])?;
            tx.commit()?;
            return Ok(Err(Denied::Blocked));
        }
        let g = cur.generation + 1;
        tx.execute(
            "UPDATE lease SET state='active',window_id=?1,workspace=?2,generation=?3 WHERE id=1",
            params![to.0, to.1, g],
        )?;
        tx.execute(
            "INSERT INTO grants(generation,window_id,workspace,granted_ms) VALUES(?1,?2,?3,?4)",
            params![g, to.0, to.1, now_ms()],
        )?;
        tx.commit()?;
        Ok(Ok(g))
    }

    /// Holder disappeared (heartbeat lost). Expiry alone never proves the process stopped, so the
    /// slot becomes `blocked`; only an explicit operator `reconcile` frees it.
    pub fn mark_holder_lost(&mut self, generation: i64) -> rusqlite::Result<bool> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        let hit = matches!(cur.state, State::Active | State::Transferring) && cur.generation == generation;
        if hit {
            tx.execute("UPDATE grants SET released_ms=?1 WHERE generation=?2", params![now_ms(), generation])?;
            tx.execute("UPDATE lease SET state='blocked' WHERE id=1", [])?;
            tx.commit()?;
        }
        Ok(hit)
    }

    /// Operator reconciliation: blocked -> none (generation unchanged; next activation bumps it).
    pub fn reconcile(&mut self) -> rusqlite::Result<bool> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = Self::read(&tx)?;
        if cur.state != State::Blocked {
            return Ok(false);
        }
        tx.execute("UPDATE lease SET state='none',window_id=NULL,workspace=NULL WHERE id=1", [])?;
        tx.commit()?;
        Ok(true)
    }

    /// Audit: verifies I1 (non-overlapping grants) and I2 (dense, monotonic generations).
    pub fn audit(&mut self) -> rusqlite::Result<Result<usize, String>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let mut stmt = tx.prepare("SELECT generation,granted_ms,released_ms FROM grants ORDER BY generation")?;
        let rows: Vec<(i64, i64, Option<i64>)> =
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
        let open: i64 = tx
            .query_row("SELECT COUNT(*) FROM grants WHERE released_ms IS NULL", [], |r| r.get(0))
            .optional()?
            .unwrap_or(0);
        if open > 1 {
            return Ok(Err(format!("{open} open grants")));
        }
        let mut prev: Option<(i64, Option<i64>)> = None;
        // Ordering is structural (transaction order == generation order). Wall-clock timestamps are
        // informational only: they are NOT monotonic (observed regressing on WSL2), so never fence on them.
        for (g, _granted, released) in &rows {
            if let Some((pg, prel)) = prev {
                if *g != pg + 1 {
                    return Ok(Err(format!("generation gap {pg}->{g}")));
                }
                match prel {
                    None => return Ok(Err(format!("grant {g} began while {pg} still open"))),
                    _ => {}
                }
            }
            prev = Some((*g, *released));
        }
        Ok(Ok(rows.len()))
    }
}

/// OS-level single-owner lock (gateway owner). Released by the OS when the process dies, however it dies.
pub struct OwnerLock {
    _file: File,
}

pub enum LockOutcome {
    Acquired(OwnerLock),
    Busy,
}

pub fn try_owner_lock(path: &Path) -> std::io::Result<LockOutcome> {
    let file = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(LockOutcome::Acquired(OwnerLock { _file: file })),
        Err(std::fs::TryLockError::WouldBlock) => Ok(LockOutcome::Busy),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}
