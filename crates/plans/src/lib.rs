//! Durable per-workspace work plans kept in a private SQLite database (never in the project tree).
//!
//! * A plan owns immutable Markdown revisions and immutable ledger versions, each with its own counter, changed only
//!   through compare-and-swap (`expectedRevision`, `expectedLedgerVersion`).
//! * Approval is a user-only single transaction that pins revision, ledger version and both hashes; an approved
//!   snapshot is never touched by later edits.
//! * Quotas fail with an explicit error and never truncate; the schema is versioned and forward-only.
//! * Nothing stored here is ever executed.

mod ledger;
mod ops;

pub use ledger::{
    Assumption, Constraints, Decision, DecisionSource, Finding, Goal, Ledger, OpenItem, Risk,
    Source, Step, Tag, Verification, VerifyType, canonical, lint, sha256_hex, valid_id,
};
pub use ops::dispatch;

use rusqlite::{Connection, OptionalExtension};
use std::path::Path;

/// Schema version this build writes.
pub const SCHEMA_VERSION: i64 = 1;
/// Largest Markdown body in bytes.
pub const MAX_BODY_BYTES: usize = 262_144;
/// Most body revisions per plan.
pub const MAX_REVISIONS: i64 = 50;
/// Most ledger versions per plan.
pub const MAX_LEDGER_VERSIONS: i64 = 100;
/// Most plans per store.
pub const MAX_PLANS: i64 = 200;
/// Most comments per plan.
pub const MAX_COMMENTS: i64 = 500;
/// Longest comment, in characters.
pub const MAX_COMMENT: usize = 4000;
/// Most events per plan that only record a change of state (submitted, withdrawn, archived, restored); older ones are
/// dropped. Revisions, approvals and rejections are always kept.
pub const MAX_STATE_EVENTS: i64 = 100;
/// Longest title, in characters.
pub const MAX_TITLE: usize = 200;
/// Soft cap on the database size in bytes; writes are refused beyond it.
pub const MAX_DB_BYTES: i64 = 64 * 1024 * 1024;

/// Failure kinds (mapped to protocol error codes by callers).
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PlanError {
    /// Bad input.
    #[error("{0}")]
    Invalid(String),
    /// No such plan or item.
    #[error("{0}")]
    NotFound(String),
    /// The target changed or a precondition is not met.
    #[error("{0}")]
    Conflict(String),
    /// A quota is exhausted.
    #[error("{0}")]
    Full(String),
    /// Database written by a newer version.
    #[error("the plan database was written by a newer version")]
    SchemaTooNew,
    /// The action is reserved for the user.
    #[error("this action is reserved for the user in the Control Center")]
    Forbidden,
    /// Storage failure (sanitized).
    #[error("plan storage error")]
    Storage,
}

impl PlanError {
    /// Protocol error code name for this failure.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) | Self::NotFound(_) | Self::Forbidden => "InvalidRequest",
            Self::Conflict(_) | Self::Full(_) => "Conflict",
            Self::SchemaTooNew => "UnsupportedCapability",
            Self::Storage => "Internal",
        }
    }
}

impl From<rusqlite::Error> for PlanError {
    fn from(_: rusqlite::Error) -> Self {
        PlanError::Storage
    }
}

const MIGRATION_1: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE plans(
  plan_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','in_review','approved')),
  archived INTEGER NOT NULL DEFAULT 0,
  ever_approved INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  approved TEXT,
  submitted TEXT,
  progress_version INTEGER NOT NULL DEFAULT 0,
  completion TEXT
);
CREATE TABLE revisions(
  plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  body TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY(plan_id, revision)
);
CREATE TABLE ledger_versions(
  plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  ledger TEXT NOT NULL,
  ledger_hash TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(plan_id, version)
);
CREATE TABLE comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  anchor TEXT,
  text TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TABLE progress(
  plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  state TEXT NOT NULL,
  evidence TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY(plan_id, step_id)
);
CREATE TRIGGER revisions_immutable BEFORE UPDATE ON revisions
  BEGIN SELECT RAISE(ABORT, 'revisions are immutable'); END;
CREATE TRIGGER ledger_versions_immutable BEFORE UPDATE ON ledger_versions
  BEGIN SELECT RAISE(ABORT, 'ledger versions are immutable'); END;
";

/// One open plan database.
pub struct Store {
    pub(crate) conn: Connection,
    pub(crate) identity: String,
}

impl Store {
    /// Opens (creating and migrating) the database for `identity`. A database written by a newer version is refused
    /// with [`PlanError::SchemaTooNew`]; one that belongs to another workspace identity is refused as invalid.
    pub fn open(path: &Path, identity: &str) -> Result<Self, PlanError> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v > SCHEMA_VERSION {
            return Err(PlanError::SchemaTooNew);
        }
        if v == 0 {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(MIGRATION_1)?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('workspace_identity', ?1)",
                [identity],
            )?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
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
                return Err(PlanError::Invalid(
                    "this database belongs to a different workspace".into(),
                ));
            }
        }
        Ok(Self {
            conn,
            identity: identity.to_owned(),
        })
    }
}
