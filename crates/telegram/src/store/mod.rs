//! Durable, synchronous SQLite store for the Telegram integration: settings, update cursors, pairing
//! sessions and requests, paired accounts, notification preferences, the delivery outbox and the activity
//! log.
//!
//! Invariants: the database never contains the bot token, the pairing code (only its SHA-256 hash) or raw
//! chat text; time is always injected by the caller; every multi-step mutation runs inside one
//! `BEGIN IMMEDIATE` transaction on a single serialized connection.

mod pairing;
mod queue;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::poller::Position;

pub use pairing::{
    CodeFailure, DecideOutcome, Identity, NewSession, PairingRequest, PairingSession, RequestState,
    SessionState, SubmitOutcome,
};
pub use queue::{ActivityEntry, OutboxCounts, OutboxKind, OutboxRow, OutboxStatus};

/// Serde helpers: Telegram ids are `i64` in Rust and decimal strings on every wire surface.
pub mod id_string {
    use serde::{Deserialize, Deserializer, Serializer};

    /// Serialize an `i64` as a decimal string.
    pub fn serialize<S: Serializer>(v: &i64, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(v)
    }

    /// Deserialize an `i64` from a decimal string.
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        String::deserialize(d)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

/// Serde helpers for optional ids (decimal strings on the wire).
pub mod opt_id_string {
    use serde::{Deserialize, Deserializer, Serializer};

    /// Serialize an optional `i64` as an optional decimal string.
    pub fn serialize<S: Serializer>(v: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(v) => s.collect_str(v),
            None => s.serialize_none(),
        }
    }

    /// Deserialize an optional `i64` from an optional decimal string.
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
        Option::<String>::deserialize(d)?
            .map(|s| s.parse().map_err(serde::de::Error::custom))
            .transpose()
    }
}

/// Store failure. Never carries secrets.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// The database file is not a valid, readable database; Telegram storage is unavailable.
    #[error("telegram store is corrupt")]
    Corrupt,
    /// The database was written by a newer build.
    #[error("telegram store schema version {0} is newer than supported")]
    UnsupportedVersion(i64),
    /// The database path is a symlink or otherwise unsafe.
    #[error("telegram store path is unsafe: {0}")]
    UnsafePath(&'static str),
    /// Filesystem failure.
    #[error("telegram store io: {0}")]
    Io(#[from] std::io::Error),
    /// SQLite failure.
    #[error("telegram store database: {0}")]
    Db(String),
    /// Randomness unavailable.
    #[error("secure randomness unavailable")]
    Random,
    /// The referenced row does not exist.
    #[error("not found")]
    NotFound,
    /// The request is no longer pending (decided, invalidated or its session was replaced/cancelled).
    #[error("stale")]
    Stale,
    /// The request or its session expired.
    #[error("expired")]
    Expired,
    /// The session was already consumed by another approval.
    #[error("consumed")]
    Consumed,
    /// A stored value could not be decoded.
    #[error("stored value invalid")]
    Invalid,
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        if let rusqlite::Error::SqliteFailure(f, _) = &e
            && matches!(
                f.code,
                rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
            )
        {
            return Self::Corrupt;
        }
        Self::Db(e.to_string())
    }
}

/// Store result alias.
pub type Result<T> = std::result::Result<T, StoreError>;

/// Account role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Full control.
    Owner,
    /// Operate.
    Operator,
    /// Read only.
    Viewer,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Operator => "operator",
            Self::Viewer => "viewer",
        }
    }
    fn parse(s: &str) -> Result<Self> {
        match s {
            "owner" => Ok(Self::Owner),
            "operator" => Ok(Self::Operator),
            "viewer" => Ok(Self::Viewer),
            _ => Err(StoreError::Invalid),
        }
    }
}

/// Account status (revoked accounts are deleted).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountStatus {
    /// Active.
    Paired,
    /// Disabled by the owner.
    Disabled,
}

/// A paired Telegram account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    /// Bot this pairing belongs to.
    #[serde(with = "id_string")]
    pub bot_id: i64,
    /// Telegram user id.
    #[serde(with = "id_string")]
    pub user_id: i64,
    /// Private chat id.
    #[serde(with = "id_string")]
    pub chat_id: i64,
    /// Sanitized username.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Sanitized first name.
    pub first_name: String,
    /// Sanitized last name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_name: Option<String>,
    /// Sanitized language code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_code: Option<String>,
    /// Role.
    pub role: Role,
    /// Status.
    pub status: AccountStatus,
    /// Pairing time.
    pub paired_at_ms: i64,
    /// Last inbound activity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at_ms: Option<i64>,
    /// Per-account capability overrides.
    pub overrides: BTreeMap<String, bool>,
}

/// Bot identity last verified with `getMe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotIdentity {
    /// Bot id.
    #[serde(with = "id_string")]
    pub bot_id: i64,
    /// Bot username.
    pub username: String,
    /// Verification time.
    pub verified_at_ms: i64,
}

/// Persisted settings snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Integration enabled (default false).
    pub enabled: bool,
    /// New pairing requests accepted (default true).
    pub pairing_allowed: bool,
    /// Notifications globally enabled (default true).
    pub notifications_enabled: bool,
    /// Policy revision, bumped by every durable change.
    pub revision: i64,
    /// Last verified bot identity.
    pub bot: Option<BotIdentity>,
    /// Language of the bot's own messages (`en` or `vi`); `None` until the editor set it.
    pub language: Option<String>,
}

/// Notification verbosity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifyLevel {
    /// Minimal.
    Minimal,
    /// Standard.
    Standard,
    /// Detailed.
    Detailed,
}

/// Notification delivery mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifyMode {
    /// Send at once.
    Immediate,
    /// Batch.
    Batched,
    /// Muted.
    Muted,
}

/// Quiet hours window in minutes since local midnight.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietHours {
    /// Active.
    pub enabled: bool,
    /// Start minute.
    pub start_min: u16,
    /// End minute.
    pub end_min: u16,
}

/// Per-account notification preferences.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefs {
    /// Event id -> enabled.
    pub events: BTreeMap<String, bool>,
    /// Verbosity.
    pub level: NotifyLevel,
    /// Delivery mode.
    pub mode: NotifyMode,
    /// Quiet hours.
    pub quiet_hours: Option<QuietHours>,
    /// Notifications are paused until this instant (Unix ms); security notices still arrive. Set from the
    /// person's own chat, never from the editor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until_ms: Option<i64>,
}

const SCHEMA_V1: &str = "
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  pairing_allowed INTEGER NOT NULL DEFAULT 1,
  notifications_enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 0,
  bot_id INTEGER, bot_username TEXT, bot_verified_at_ms INTEGER,
  outbox_dropped INTEGER NOT NULL DEFAULT 0
);
INSERT INTO settings (id) VALUES (1);
CREATE TABLE features (feature_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
CREATE TABLE cursors (bot_id INTEGER PRIMARY KEY, last_update_id INTEGER NOT NULL);
CREATE TABLE sessions (
  session_id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER NOT NULL,
  code_hash BLOB NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','consumed','expired','revoked')),
  consumed_by_user_id INTEGER,
  CHECK ((state = 'consumed') = (consumed_by_user_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_active_session ON sessions(state) WHERE state = 'active';
CREATE TABLE requests (
  request_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  identity_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','denied','invalidated','expired')),
  decided_at_ms INTEGER,
  UNIQUE (session_id, user_id)
);
CREATE UNIQUE INDEX one_approved_per_session ON requests(session_id) WHERE state = 'approved';
CREATE TABLE accounts (
  bot_id INTEGER NOT NULL, user_id INTEGER NOT NULL, chat_id INTEGER NOT NULL,
  username TEXT, first_name TEXT NOT NULL, last_name TEXT, language_code TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','operator','viewer')),
  status TEXT NOT NULL CHECK (status IN ('paired','disabled')),
  paired_at_ms INTEGER NOT NULL, last_seen_at_ms INTEGER,
  PRIMARY KEY (bot_id, user_id)
);
CREATE TABLE overrides (
  bot_id INTEGER NOT NULL, user_id INTEGER NOT NULL, capability_id TEXT NOT NULL,
  allowed INTEGER NOT NULL,
  PRIMARY KEY (bot_id, user_id, capability_id),
  FOREIGN KEY (bot_id, user_id) REFERENCES accounts(bot_id, user_id) ON DELETE CASCADE
);
CREATE TABLE prefs (
  bot_id INTEGER NOT NULL, user_id INTEGER NOT NULL, prefs_json TEXT NOT NULL,
  PRIMARY KEY (bot_id, user_id),
  FOREIGN KEY (bot_id, user_id) REFERENCES accounts(bot_id, user_id) ON DELETE CASCADE
);
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER NOT NULL, user_id INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER NOT NULL, error_code TEXT,
  created_at_ms INTEGER NOT NULL, policy_revision INTEGER NOT NULL
);
CREATE INDEX outbox_due ON outbox(status, next_retry_at_ms);
CREATE TABLE activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL, type TEXT NOT NULL, result TEXT NOT NULL,
  user_id INTEGER, summary TEXT NOT NULL
);
";

const SCHEMA_V2: &str = "ALTER TABLE settings ADD COLUMN language TEXT;";

// A message holding decision buttons that is still open. It names only where the message is and what kind of
// decision it asks for: never a tool argument, subject text or any other request content.
const SCHEMA_V3: &str = "CREATE TABLE IF NOT EXISTS decision_messages (
  bot_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY (bot_id, chat_id, message_id)
);";

// When the cursor was last written. A cursor from before this column counts as written at the upgrade.
const SCHEMA_V4: &str = "ALTER TABLE cursors ADD COLUMN committed_at_ms INTEGER NOT NULL DEFAULT 0;
UPDATE cursors SET committed_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000;";

const SCHEMA_VERSION: i64 = 4;

/// A message with decision buttons that nobody has settled yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecisionMessage {
    /// Bot that sent it.
    pub bot_id: i64,
    /// Chat holding it.
    pub chat_id: i64,
    /// The message.
    pub message_id: i64,
    /// Opaque kind of the decision.
    pub kind: String,
}

/// Languages the bot can speak.
pub const LANGUAGES: [&str; 2] = ["en", "vi"];

/// The durable Telegram store. All methods take `&self`; one internal connection is serialized by a mutex.
pub struct Store {
    conn: Mutex<Connection>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

pub(crate) fn bool_i(b: bool) -> i64 {
    i64::from(b)
}

/// Truncate to at most `max` chars after stripping control characters.
pub(crate) fn clean(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

impl Store {
    /// Open (creating and migrating when needed) the database at `path`.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] when the file is not a database, [`StoreError::UnsafePath`] for a symlink.
    pub fn open(path: &Path) -> Result<Self> {
        match std::fs::symlink_metadata(path) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(StoreError::UnsafePath("symlink"));
            }
            Ok(m) if !m.is_file() => return Err(StoreError::UnsafePath("not a regular file")),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
                    std::fs::create_dir_all(dir)?;
                }
                create_private(path)?;
            }
            Err(e) => return Err(e.into()),
        }
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(StoreError::Db("wal unavailable".into()));
        }
        migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Run `f` inside `BEGIN IMMEDIATE`; commit on `Ok`, roll back on `Err`.
    fn write<T>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut guard = self.lock();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        f(&self.lock())
    }

    /// Fold the WAL into the main file (tests and shutdown).
    ///
    /// # Errors
    /// Database failure.
    pub fn checkpoint(&self) -> Result<()> {
        self.lock()
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

    // ---- settings ----

    /// Current settings snapshot.
    ///
    /// # Errors
    /// Database failure.
    pub fn settings(&self) -> Result<Settings> {
        self.read(load_settings)
    }

    /// Enable or disable the integration; returns the new revision.
    ///
    /// # Errors
    /// Database failure.
    pub fn set_enabled(&self, v: bool) -> Result<i64> {
        self.set_flag("enabled", v)
    }

    /// Allow or refuse new pairing requests; returns the new revision.
    ///
    /// # Errors
    /// Database failure.
    pub fn set_pairing_allowed(&self, v: bool) -> Result<i64> {
        self.set_flag("pairing_allowed", v)
    }

    /// Globally enable or disable notifications; returns the new revision.
    ///
    /// # Errors
    /// Database failure.
    pub fn set_notifications_enabled(&self, v: bool) -> Result<i64> {
        self.set_flag("notifications_enabled", v)
    }

    /// Sets the bot's message language (`en` or `vi`); returns the new revision.
    ///
    /// # Errors
    /// Unsupported language or database failure.
    pub fn set_language(&self, language: &str) -> Result<i64> {
        if !LANGUAGES.contains(&language) {
            return Err(StoreError::Invalid);
        }
        self.write(|tx| {
            tx.execute("UPDATE settings SET language = ?1 WHERE id = 1", [language])?;
            bump(tx)
        })
    }

    /// Sets the language only when none was ever chosen (first initialisation from the editor's language).
    /// Returns whether it was applied.
    ///
    /// # Errors
    /// Unsupported language or database failure.
    pub fn init_language(&self, language: &str) -> Result<bool> {
        if !LANGUAGES.contains(&language) {
            return Err(StoreError::Invalid);
        }
        self.write(|tx| {
            let n = tx.execute(
                "UPDATE settings SET language = ?1 WHERE id = 1 AND language IS NULL",
                [language],
            )?;
            if n > 0 {
                bump(tx)?;
            }
            Ok(n > 0)
        })
    }

    fn set_flag(&self, column: &'static str, v: bool) -> Result<i64> {
        self.write(|tx| {
            tx.execute(
                &format!("UPDATE settings SET {column} = ?1 WHERE id = 1"),
                [bool_i(v)],
            )?;
            bump(tx)
        })
    }

    /// Persist the last verified bot identity.
    ///
    /// # Errors
    /// Database failure.
    pub fn set_bot_identity(&self, bot_id: i64, username: &str, now_ms: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "UPDATE settings SET bot_id = ?1, bot_username = ?2, bot_verified_at_ms = ?3 \
                 WHERE id = 1",
                params![bot_id, clean(username, 64), now_ms],
            )?;
            bump(tx).map(drop)
        })
    }

    /// Explicit global feature flags (callers apply registry defaults for absent ids).
    ///
    /// # Errors
    /// Database failure.
    pub fn features(&self) -> Result<BTreeMap<String, bool>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT feature_id, enabled FROM features")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Effective global flag: stored value or `default`.
    ///
    /// # Errors
    /// Database failure.
    pub fn feature_enabled(&self, id: &str, default: bool) -> Result<bool> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT enabled FROM features WHERE feature_id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(default))
        })
    }

    /// Set a global feature flag; returns the new revision.
    ///
    /// # Errors
    /// Database failure.
    pub fn set_feature(&self, id: &str, enabled: bool) -> Result<i64> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO features (feature_id, enabled) VALUES (?1, ?2) \
                 ON CONFLICT(feature_id) DO UPDATE SET enabled = excluded.enabled",
                params![clean(id, 64), bool_i(enabled)],
            )?;
            bump(tx)
        })
    }

    // ---- update cursor ----

    /// Last committed update id for `bot_id`, and when it was committed.
    ///
    /// # Errors
    /// Database failure.
    pub fn cursor(&self, bot_id: i64) -> Result<Option<Position>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT last_update_id, committed_at_ms FROM cursors WHERE bot_id = ?1",
                [bot_id],
                |r| {
                    Ok(Position {
                        update_id: r.get(0)?,
                        committed_at_ms: r.get(1)?,
                    })
                },
            )
            .optional()?)
        })
    }

    /// Advance the cursor monotonically; returns whether it moved.
    ///
    /// # Errors
    /// Database failure.
    pub fn commit_cursor(&self, bot_id: i64, update_id: i64, now_ms: i64) -> Result<bool> {
        self.write(|tx| {
            Ok(tx.execute(
                "INSERT INTO cursors (bot_id, last_update_id, committed_at_ms) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(bot_id) DO UPDATE SET last_update_id = excluded.last_update_id, \
                 committed_at_ms = excluded.committed_at_ms \
                 WHERE excluded.last_update_id > cursors.last_update_id",
                params![bot_id, update_id, now_ms],
            )? > 0)
        })
    }

    /// Set the cursor to the first update of a new sequence, also when that lowers it.
    ///
    /// # Errors
    /// Database failure.
    pub fn restart_cursor(&self, bot_id: i64, update_id: i64, now_ms: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT OR REPLACE INTO cursors (bot_id, last_update_id, committed_at_ms) \
                 VALUES (?1, ?2, ?3)",
                params![bot_id, update_id, now_ms],
            )?;
            Ok(())
        })
    }

    // ---- accounts ----

    /// All accounts of `bot_id`, oldest pairing first.
    ///
    /// # Errors
    /// Database failure.
    pub fn accounts(&self, bot_id: i64) -> Result<Vec<Account>> {
        self.read(|c| {
            let mut ov: BTreeMap<i64, BTreeMap<String, bool>> = BTreeMap::new();
            let mut st = c.prepare(
                "SELECT user_id, capability_id, allowed FROM overrides WHERE bot_id = ?1",
            )?;
            for r in st.query_map([bot_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))? {
                let (u, cap, allowed): (i64, String, bool) = r?;
                ov.entry(u).or_default().insert(cap, allowed);
            }
            let mut st = c.prepare(&format!(
                "{ACCOUNT_SELECT} WHERE bot_id = ?1 ORDER BY paired_at_ms, user_id"
            ))?;
            let rows = st.query_map([bot_id], account_row)?;
            let mut out = Vec::new();
            for r in rows {
                let mut a = r??;
                a.overrides = ov.remove(&a.user_id).unwrap_or_default();
                out.push(a);
            }
            Ok(out)
        })
    }

    /// One account.
    ///
    /// # Errors
    /// Database failure.
    pub fn account(&self, bot_id: i64, user_id: i64) -> Result<Option<Account>> {
        self.read(|c| load_account(c, bot_id, user_id))
    }

    /// Change a role; returns the updated account.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] for an unknown account.
    pub fn set_role(&self, bot_id: i64, user_id: i64, role: Role) -> Result<Account> {
        self.mutate_account(bot_id, user_id, |tx| {
            tx.execute(
                "UPDATE accounts SET role = ?3 WHERE bot_id = ?1 AND user_id = ?2",
                params![bot_id, user_id, role.as_str()],
            )?;
            Ok(())
        })
    }

    /// Disable or re-enable an account; disabling drops its queued deliveries.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] for an unknown account.
    pub fn set_disabled(&self, bot_id: i64, user_id: i64, disabled: bool) -> Result<Account> {
        self.mutate_account(bot_id, user_id, |tx| {
            let status = if disabled { "disabled" } else { "paired" };
            tx.execute(
                "UPDATE accounts SET status = ?3 WHERE bot_id = ?1 AND user_id = ?2",
                params![bot_id, user_id, status],
            )?;
            if disabled {
                queue::cancel_queued(tx, bot_id, user_id)?;
            }
            Ok(())
        })
    }

    /// Set (`Some`) or delete (`None`) a capability override.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] for an unknown account.
    pub fn set_override(
        &self,
        bot_id: i64,
        user_id: i64,
        capability: &str,
        allowed: Option<bool>,
    ) -> Result<Account> {
        let cap = clean(capability, 64);
        self.mutate_account(bot_id, user_id, |tx| {
            match allowed {
                Some(v) => tx.execute(
                    "INSERT INTO overrides (bot_id, user_id, capability_id, allowed) \
                     VALUES (?1, ?2, ?3, ?4) ON CONFLICT(bot_id, user_id, capability_id) \
                     DO UPDATE SET allowed = excluded.allowed",
                    params![bot_id, user_id, cap, bool_i(v)],
                )?,
                None => tx.execute(
                    "DELETE FROM overrides WHERE bot_id = ?1 AND user_id = ?2 \
                     AND capability_id = ?3",
                    params![bot_id, user_id, cap],
                )?,
            };
            Ok(())
        })
    }

    fn mutate_account(
        &self,
        bot_id: i64,
        user_id: i64,
        f: impl FnOnce(&Transaction<'_>) -> Result<()>,
    ) -> Result<Account> {
        self.write(|tx| {
            if load_account(tx, bot_id, user_id)?.is_none() {
                return Err(StoreError::NotFound);
            }
            f(tx)?;
            bump(tx)?;
            load_account(tx, bot_id, user_id)?.ok_or(StoreError::NotFound)
        })
    }

    /// Record inbound activity time (does not bump the revision).
    ///
    /// # Errors
    /// Database failure.
    pub fn touch_last_seen(&self, bot_id: i64, user_id: i64, now_ms: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "UPDATE accounts SET last_seen_at_ms = ?3 WHERE bot_id = ?1 AND user_id = ?2",
                params![bot_id, user_id, now_ms],
            )?;
            Ok(())
        })
    }

    /// Revoke an account: delete it with its overrides and preferences and cancel queued deliveries.
    /// Returns whether an account existed.
    ///
    /// # Errors
    /// Database failure.
    pub fn revoke(&self, bot_id: i64, user_id: i64) -> Result<bool> {
        self.write(|tx| {
            let n = tx.execute(
                "DELETE FROM accounts WHERE bot_id = ?1 AND user_id = ?2",
                params![bot_id, user_id],
            )?;
            queue::cancel_queued(tx, bot_id, user_id)?;
            if n > 0 {
                bump(tx)?;
            }
            Ok(n > 0)
        })
    }

    // ---- open decision messages ----

    /// Remember a message holding decision buttons until it is settled.
    ///
    /// # Errors
    /// Database failure.
    pub fn remember_decision(
        &self,
        bot_id: i64,
        chat_id: i64,
        message_id: i64,
        kind: &str,
    ) -> Result<()> {
        let kind = clean(kind, 16);
        self.write(|tx| {
            tx.execute(
                "INSERT OR REPLACE INTO decision_messages (bot_id, chat_id, message_id, kind) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![bot_id, chat_id, message_id, kind],
            )?;
            Ok(())
        })
    }

    /// Forget a settled decision message.
    ///
    /// # Errors
    /// Database failure.
    pub fn forget_decision(&self, bot_id: i64, chat_id: i64, message_id: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "DELETE FROM decision_messages \
                 WHERE bot_id = ?1 AND chat_id = ?2 AND message_id = ?3",
                params![bot_id, chat_id, message_id],
            )?;
            Ok(())
        })
    }

    /// Every decision message not yet settled.
    ///
    /// # Errors
    /// Database failure.
    pub fn open_decisions(&self) -> Result<Vec<DecisionMessage>> {
        self.read(|c| {
            let mut st =
                c.prepare("SELECT bot_id, chat_id, message_id, kind FROM decision_messages")?;
            let rows = st.query_map([], |r| {
                Ok(DecisionMessage {
                    bot_id: r.get(0)?,
                    chat_id: r.get(1)?,
                    message_id: r.get(2)?,
                    kind: r.get(3)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    // ---- notification preferences ----

    /// Stored preferences of an account (callers apply defaults when `None`).
    ///
    /// # Errors
    /// Database failure.
    pub fn prefs(&self, bot_id: i64, user_id: i64) -> Result<Option<NotificationPrefs>> {
        self.read(|c| {
            let json: Option<String> = c
                .query_row(
                    "SELECT prefs_json FROM prefs WHERE bot_id = ?1 AND user_id = ?2",
                    params![bot_id, user_id],
                    |r| r.get(0),
                )
                .optional()?;
            json.map(|j| serde_json::from_str(&j).map_err(|_| StoreError::Invalid))
                .transpose()
        })
    }

    /// Store preferences of an existing account.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] for an unknown account.
    pub fn set_prefs(&self, bot_id: i64, user_id: i64, prefs: &NotificationPrefs) -> Result<()> {
        let json = serde_json::to_string(prefs).map_err(|_| StoreError::Invalid)?;
        self.write(|tx| {
            if load_account(tx, bot_id, user_id)?.is_none() {
                return Err(StoreError::NotFound);
            }
            tx.execute(
                "INSERT INTO prefs (bot_id, user_id, prefs_json) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(bot_id, user_id) DO UPDATE SET prefs_json = excluded.prefs_json",
                params![bot_id, user_id, json],
            )?;
            bump(tx).map(drop)
        })
    }
}

/// Bump the policy revision and return it.
pub(crate) fn bump(tx: &Transaction<'_>) -> Result<i64> {
    Ok(tx.query_row(
        "UPDATE settings SET revision = revision + 1 WHERE id = 1 RETURNING revision",
        [],
        |r| r.get(0),
    )?)
}

fn load_settings(c: &Connection) -> Result<Settings> {
    Ok(c.query_row(
        "SELECT enabled, pairing_allowed, notifications_enabled, revision, bot_id, \
         bot_username, bot_verified_at_ms, language FROM settings WHERE id = 1",
        [],
        |r| {
            let bot = match (r.get::<_, Option<i64>>(4)?, r.get::<_, Option<String>>(5)?) {
                (Some(bot_id), Some(username)) => Some(BotIdentity {
                    bot_id,
                    username,
                    verified_at_ms: r.get::<_, Option<i64>>(6)?.unwrap_or(0),
                }),
                _ => None,
            };
            Ok(Settings {
                enabled: r.get(0)?,
                pairing_allowed: r.get(1)?,
                notifications_enabled: r.get(2)?,
                revision: r.get(3)?,
                bot,
                language: r.get(7)?,
            })
        },
    )?)
}

const ACCOUNT_SELECT: &str = "SELECT bot_id, user_id, chat_id, username, first_name, last_name, \
     language_code, role, status, paired_at_ms, last_seen_at_ms FROM accounts";

fn account_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Result<Account>> {
    let role: String = r.get(7)?;
    let status: String = r.get(8)?;
    let status = match status.as_str() {
        "paired" => Ok(AccountStatus::Paired),
        "disabled" => Ok(AccountStatus::Disabled),
        _ => Err(StoreError::Invalid),
    };
    Ok(Role::parse(&role).and_then(|role| {
        Ok(Account {
            bot_id: r.get(0)?,
            user_id: r.get(1)?,
            chat_id: r.get(2)?,
            username: r.get(3)?,
            first_name: r.get(4)?,
            last_name: r.get(5)?,
            language_code: r.get(6)?,
            role,
            status: status?,
            paired_at_ms: r.get(9)?,
            last_seen_at_ms: r.get(10)?,
            overrides: BTreeMap::new(),
        })
    }))
}

pub(crate) fn load_account(c: &Connection, bot_id: i64, user_id: i64) -> Result<Option<Account>> {
    let found = c
        .query_row(
            &format!("{ACCOUNT_SELECT} WHERE bot_id = ?1 AND user_id = ?2"),
            params![bot_id, user_id],
            account_row,
        )
        .optional()?;
    let Some(account) = found else {
        return Ok(None);
    };
    let mut a = account?;
    let mut st = c.prepare(
        "SELECT capability_id, allowed FROM overrides WHERE bot_id = ?1 AND user_id = ?2",
    )?;
    for r in st.query_map(params![bot_id, user_id], |r| Ok((r.get(0)?, r.get(1)?)))? {
        let (k, v): (String, bool) = r?;
        a.overrides.insert(k, v);
    }
    Ok(Some(a))
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let v: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v > SCHEMA_VERSION {
        return Err(StoreError::UnsupportedVersion(v));
    }
    if v < 1 {
        tx.execute_batch(SCHEMA_V1)?;
    }
    if v < 2 {
        tx.execute_batch(SCHEMA_V2)?;
    }
    if v < 3 {
        tx.execute_batch(SCHEMA_V3)?;
    }
    if v < 4 {
        tx.execute_batch(SCHEMA_V4)?;
    }
    if v < SCHEMA_VERSION {
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(unix)]
fn create_private(path: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    Ok(())
}

#[cfg(not(unix))]
fn create_private(path: &Path) -> Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    Ok(())
}

/// URL-safe base64 without padding.
pub(crate) fn base64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | (u32::from(*b) << (16 - 8 * i)));
        let chars = chunk.len() + 1;
        for i in 0..chars {
            out.push(char::from(A[((n >> (18 - 6 * i)) & 63) as usize]));
        }
    }
    out
}
