//! SQLite persistence for clients, grants and token hashes.
//!
//! Only SHA-256 hashes of tokens are stored. Pending consents and authorization codes are *not*
//! persisted (they live in [`OAuthServer`](crate::OAuthServer) memory): a gateway restart between
//! approval and the token exchange simply makes the exchange fail, which is safe and cannot
//! replay a code. Grants, refresh tokens, access token hashes and revocation tombstones are
//! durable; a revoked token keeps its row until its natural expiry.

use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use crate::error::StoreError;
use crate::types::{ClientIdentity, GrantStatus, GrantView, WorkspaceBinding};

/// Newest schema version this build understands.
pub const SCHEMA_VERSION: i64 = 2;

const SCHEMA_V1: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE clients(
  client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, scope TEXT,
  created_ms INTEGER NOT NULL, last_used_ms INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
  expires_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE grants(
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_display TEXT NOT NULL,
  identity TEXT NOT NULL, subject TEXT NOT NULL, scopes TEXT NOT NULL, resource TEXT NOT NULL,
  issuer TEXT NOT NULL, workspace_identity TEXT, workspace_generation INTEGER,
  created_ms INTEGER NOT NULL, last_used_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
  revoked_ms INTEGER) WITHOUT ROWID;
CREATE TABLE tokens(
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('access','refresh')),
  grant_id TEXT NOT NULL, family_id TEXT NOT NULL, scopes TEXT NOT NULL,
  created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0, rotated_to TEXT) WITHOUT ROWID;
CREATE INDEX tokens_grant ON tokens(grant_id);
CREATE INDEX tokens_expiry ON tokens(expires_ms);
";

/// Owner-created confidential clients: they never expire and authenticate with a secret (only its hash is stored).
const SCHEMA_V2: &str = "
CREATE TABLE static_clients(
  client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
  secret_hash TEXT NOT NULL, created_ms INTEGER NOT NULL) WITHOUT ROWID;
";

/// Most owner-created clients kept at once.
const MAX_STATIC_CLIENTS: i64 = 50;

/// Registered (DCR) client lifetime after first use.
const USED_CLIENT_TTL_MS: i64 = 30 * 24 * 3_600_000;
/// How long expired or revoked grants stay listed before `sweep` deletes them.
const GRANT_RETENTION_MS: i64 = 7 * 24 * 3_600_000;
const SWEEP_BATCH: i64 = 500;

/// Durable OAuth state.
#[derive(Clone)]
pub struct Store {
    inner: Arc<Inner>,
}

struct Inner {
    conn: Mutex<Connection>,
    issuer_changed: AtomicBool,
    denied: Mutex<Denied>,
}

/// Revocations the database could not record. They hold for as long as the process lives, and [`Store::sweep`] tries to
/// record them again.
#[derive(Default)]
struct Denied {
    grants: HashSet<String>,
    static_clients: HashSet<String>,
    /// Every grant created up to this time.
    created_until: Option<i64>,
}

impl Denied {
    fn covers(&self, g: &GrantRow) -> bool {
        self.grants.contains(&g.id)
            || self.static_clients.contains(&g.client_id)
            || self.created_until.is_some_and(|t| g.created_ms <= t)
    }
}

/// The address the stored grants were issued for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssuedFor {
    /// Issuer string.
    pub issuer: String,
    /// Grants that still work there.
    pub active: usize,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

/// A registered dynamic client.
#[derive(Debug, Clone)]
pub(crate) struct ClientRow {
    pub client_id: String,
    pub name: String,
    pub redirect_uris: Vec<String>,
    pub scope: Option<String>,
}

/// An owner-created client with its secret hash.
#[derive(Debug, Clone)]
pub(crate) struct StaticClientRow {
    pub client_id: String,
    pub name: String,
    pub redirect_uris: Vec<String>,
    pub secret_hash: String,
    pub created_ms: i64,
}

/// Immutable facts of a grant created at the first token exchange.
#[derive(Debug, Clone)]
pub(crate) struct GrantSeed {
    pub id: String,
    pub client_id: String,
    pub client_display: String,
    pub identity: ClientIdentity,
    pub subject: String,
    pub scopes: Vec<String>,
    pub resource: String,
    pub issuer: String,
    pub workspace: Option<WorkspaceBinding>,
}

/// Hashes and expiries for a freshly minted access/refresh pair.
#[derive(Debug, Clone)]
pub(crate) struct NewTokens {
    pub access_hash: String,
    pub refresh_hash: String,
    pub access_exp: i64,
    pub refresh_exp: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct GrantRow {
    pub id: String,
    pub client_id: String,
    pub client_display: String,
    pub identity: ClientIdentity,
    pub subject: String,
    pub scopes: Vec<String>,
    pub resource: String,
    pub issuer: String,
    pub workspace: Option<WorkspaceBinding>,
    pub created_ms: i64,
    pub last_used_ms: i64,
    pub expires_ms: i64,
    pub revoked_ms: Option<i64>,
}

impl GrantRow {
    pub(crate) fn status(&self, now: i64) -> GrantStatus {
        if self.revoked_ms.is_some() {
            GrantStatus::Revoked
        } else if self.expires_ms <= now {
            GrantStatus::Expired
        } else {
            GrantStatus::Active
        }
    }

    pub(crate) fn view(&self, now: i64) -> GrantView {
        GrantView {
            id: self.id.clone(),
            client_id: self.client_id.clone(),
            client_display: self.client_display.clone(),
            identity: self.identity.clone(),
            scopes: self.scopes.clone(),
            created_ms: self.created_ms,
            last_used_ms: self.last_used_ms,
            expires_ms: self.expires_ms,
            status: self.status(now),
            workspace: self.workspace.clone(),
        }
    }
}

/// An access or refresh token row joined with its grant.
#[derive(Debug, Clone)]
pub(crate) struct TokenRow {
    pub kind: String,
    pub scopes: Vec<String>,
    pub expires_ms: i64,
    pub revoked: bool,
    pub grant: GrantRow,
}

/// A revoked grant: `(grant id, client id, issuer it was issued under)`.
pub(crate) type RevokedRow = (String, String, String);

/// Result of a refresh-token rotation attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RotateOutcome {
    /// New pair stored; carries the scopes of the new access token.
    Ok(Vec<String>),
    InvalidGrant,
    /// A rotated or revoked refresh token was replayed: the live grant was revoked.
    Replayed(RevokedRow),
    InvalidTarget,
    InvalidScope,
}

/// Inputs of [`Store::rotate`].
pub(crate) struct RotateReq<'a> {
    pub presented_hash: &'a str,
    pub client_id: &'a str,
    pub issuer: &'a str,
    pub resource: &'a str,
    pub requested_resource: Option<&'a str>,
    pub requested_scopes: Option<&'a [String]>,
    /// The scopes the owner currently offers (`scopes_supported`).
    pub offered: &'a [String],
    pub new: &'a NewTokens,
    pub now: i64,
}

fn split_scopes(s: &str) -> Vec<String> {
    s.split(' ')
        .filter(|x| !x.is_empty())
        .map(str::to_owned)
        .collect()
}

const GRANT_COLS: &str = "id, client_id, client_display, identity, subject, scopes, resource, \
    issuer, workspace_identity, workspace_generation, created_ms, last_used_ms, expires_ms, \
    revoked_ms";
const GRANT_COLS_G: &str = "g.id, g.client_id, g.client_display, g.identity, g.subject, \
    g.scopes, g.resource, g.issuer, g.workspace_identity, g.workspace_generation, g.created_ms, \
    g.last_used_ms, g.expires_ms, g.revoked_ms";

fn grant_from_row(r: &Row<'_>, o: usize) -> rusqlite::Result<GrantRow> {
    let identity: String = r.get(o + 3)?;
    let ws_id: Option<String> = r.get(o + 8)?;
    let ws_gen: Option<i64> = r.get(o + 9)?;
    Ok(GrantRow {
        id: r.get(o)?,
        client_id: r.get(o + 1)?,
        client_display: r.get(o + 2)?,
        identity: serde_json::from_str(&identity).unwrap_or(ClientIdentity::DynamicUnverified),
        subject: r.get(o + 4)?,
        scopes: split_scopes(&r.get::<_, String>(o + 5)?),
        resource: r.get(o + 6)?,
        issuer: r.get(o + 7)?,
        workspace: ws_id.map(|identity| WorkspaceBinding {
            identity,
            generation: u64::try_from(ws_gen.unwrap_or(0)).unwrap_or(0),
        }),
        created_ms: r.get(o + 10)?,
        last_used_ms: r.get(o + 11)?,
        expires_ms: r.get(o + 12)?,
        revoked_ms: r.get(o + 13)?,
    })
}

fn static_client_from_row(r: &Row<'_>) -> rusqlite::Result<StaticClientRow> {
    let uris: String = r.get(2)?;
    Ok(StaticClientRow {
        client_id: r.get(0)?,
        name: r.get(1)?,
        redirect_uris: serde_json::from_str(&uris).unwrap_or_default(),
        secret_hash: r.get(3)?,
        created_ms: r.get(4)?,
    })
}

/// Owner-created client ids (`cm_app_`) are only valid while their row exists; every other id is not checked here.
pub(crate) fn static_client_live(tx: &Transaction<'_>, id: &str) -> rusqlite::Result<bool> {
    if !id.starts_with(STATIC_CLIENT_PREFIX) {
        return Ok(true);
    }
    tx.query_row(
        "SELECT 1 FROM static_clients WHERE client_id = ?1",
        [id],
        |_| Ok(()),
    )
    .optional()
    .map(|r| r.is_some())
}

/// Prefix of owner-created client ids.
pub(crate) const STATIC_CLIENT_PREFIX: &str = "cm_app_";

fn revoke_grant_tx(tx: &Transaction<'_>, id: &str, now: i64) -> rusqlite::Result<bool> {
    let n = tx.execute(
        "UPDATE grants SET revoked_ms = ?1 WHERE id = ?2 AND revoked_ms IS NULL",
        params![now, id],
    )?;
    tx.execute(
        "UPDATE tokens SET revoked = 1 WHERE grant_id = ?1 AND revoked = 0",
        [id],
    )?;
    Ok(n > 0)
}

fn insert_token(
    tx: &Transaction<'_>,
    hash: &str,
    kind: &str,
    grant_id: &str,
    scopes: &[String],
    now: i64,
    exp: i64,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO tokens(hash, kind, grant_id, family_id, scopes, created_ms, expires_ms) \
         VALUES(?1, ?2, ?3, ?3, ?4, ?5, ?6)",
        params![hash, kind, grant_id, scopes.join(" "), now, exp],
    )?;
    Ok(())
}

impl Store {
    /// Opens (creating and migrating if needed) the database at `path`. The parent directory
    /// must exist. On Unix the file is created with mode 0600.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        secure_file(path)?;
        Self::init(Connection::open(path)?)
    }

    /// An in-memory store for tests.
    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self, StoreError> {
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "secure_delete", "ON")?;
        let check: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        if check != "ok" {
            return Err(StoreError::Corrupt);
        }
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v > SCHEMA_VERSION {
            return Err(StoreError::TooNew {
                found: v,
                supported: SCHEMA_VERSION,
            });
        }
        if v < 1 {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(SCHEMA_V1)?;
            tx.pragma_update(None, "user_version", 1)?;
            tx.commit()?;
        }
        if v < 2 {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(SCHEMA_V2)?;
            tx.pragma_update(None, "user_version", 2)?;
            tx.commit()?;
        }
        Ok(Self {
            inner: Arc::new(Inner {
                conn: Mutex::new(conn),
                issuer_changed: AtomicBool::new(false),
                denied: Mutex::default(),
            }),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.inner
            .conn
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn denied(&self) -> MutexGuard<'_, Denied> {
        self.inner
            .denied
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The issuer the stored grants belong to and how many of them still work; `None` while none was ever recorded.
    pub fn issued_for(&self, now: i64) -> Result<Option<IssuedFor>, StoreError> {
        let conn = self.lock();
        let issuer = conn
            .query_row("SELECT value FROM meta WHERE key = 'issuer'", [], |r| {
                r.get(0)
            })
            .optional()?;
        let Some(issuer) = issuer else {
            return Ok(None);
        };
        let active: i64 = conn.query_row(
            "SELECT COUNT(*) FROM grants WHERE revoked_ms IS NULL AND expires_ms > ?1",
            [now],
            |r| r.get(0),
        )?;
        Ok(Some(IssuedFor {
            issuer,
            active: usize::try_from(active).unwrap_or(usize::MAX),
        }))
    }

    /// True when the store was created for a different issuer string than the one bound by
    /// [`OAuthServer::new`](crate::OAuthServer::new). Old grants then never verify.
    pub fn issuer_changed(&self) -> bool {
        self.inner.issuer_changed.load(Ordering::SeqCst)
    }

    /// Records the issuer on first use; flags a change otherwise.
    pub(crate) fn bind_issuer(&self, issuer: &str) -> Result<(), StoreError> {
        let conn = self.lock();
        let stored: Option<String> = conn
            .query_row("SELECT value FROM meta WHERE key = 'issuer'", [], |r| {
                r.get(0)
            })
            .optional()?;
        match stored {
            None => {
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES('issuer', ?1)",
                    [issuer],
                )?;
            }
            Some(s) if s != issuer => self.inner.issuer_changed.store(true, Ordering::SeqCst),
            Some(_) => {}
        }
        Ok(())
    }

    /// Revokes every grant and adopts `issuer` as the store's issuer. Returns `(grant id, client id)` of the grants
    /// revoked.
    pub(crate) fn adopt_issuer(
        &self,
        issuer: &str,
        now: i64,
    ) -> Result<Vec<RevokedRow>, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revoked = revoke_all_tx(&tx, now)?;
        tx.execute(
            "INSERT INTO meta(key, value) VALUES('issuer', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [issuer],
        )?;
        tx.commit()?;
        self.inner.issuer_changed.store(false, Ordering::SeqCst);
        Ok(revoked)
    }

    /// Stores a dynamic client. When `cap` live registrations already exist, the oldest registration that was never
    /// used is evicted to make room; only when every live client has been used is the registration refused.
    pub(crate) fn insert_client(
        &self,
        c: &ClientRow,
        now: i64,
        expires_ms: i64,
        cap: usize,
    ) -> Result<bool, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let live: i64 = tx.query_row(
            "SELECT COUNT(*) FROM clients WHERE expires_ms > ?1",
            [now],
            |r| r.get(0),
        )?;
        if usize::try_from(live).unwrap_or(usize::MAX) >= cap {
            let evicted = tx.execute(
                "DELETE FROM clients WHERE client_id = (
                    SELECT client_id FROM clients WHERE used = 0 AND expires_ms > ?1
                    ORDER BY created_ms ASC, client_id ASC LIMIT 1)",
                [now],
            )?;
            if evicted == 0 {
                return Ok(false);
            }
        }
        let uris = serde_json::to_string(&c.redirect_uris)
            .map_err(|e| StoreError::Sqlite(e.to_string()))?;
        tx.execute(
            "INSERT INTO clients(client_id, name, redirect_uris, scope, created_ms, last_used_ms, \
             used, expires_ms) VALUES(?1, ?2, ?3, ?4, ?5, ?5, 0, ?6)",
            params![c.client_id, c.name, uris, c.scope, now, expires_ms],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// A live (unexpired) dynamic client.
    pub(crate) fn get_client(&self, id: &str, now: i64) -> Result<Option<ClientRow>, StoreError> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT client_id, name, redirect_uris, scope FROM clients \
                 WHERE client_id = ?1 AND expires_ms > ?2",
                params![id, now],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get(3)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(|(client_id, name, uris, scope)| ClientRow {
            client_id,
            name,
            redirect_uris: serde_json::from_str(&uris).unwrap_or_default(),
            scope,
        }))
    }

    /// Stores an owner-created client. False when the limit is reached.
    pub(crate) fn insert_static_client(&self, c: &StaticClientRow) -> Result<bool, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n: i64 = tx.query_row("SELECT COUNT(*) FROM static_clients", [], |r| r.get(0))?;
        if n >= MAX_STATIC_CLIENTS {
            return Ok(false);
        }
        let uris = serde_json::to_string(&c.redirect_uris)
            .map_err(|e| StoreError::Sqlite(e.to_string()))?;
        tx.execute(
            "INSERT INTO static_clients(client_id, name, redirect_uris, secret_hash, created_ms) \
             VALUES(?1, ?2, ?3, ?4, ?5)",
            params![c.client_id, c.name, uris, c.secret_hash, c.created_ms],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// An owner-created client by id.
    pub(crate) fn get_static_client(
        &self,
        id: &str,
    ) -> Result<Option<StaticClientRow>, StoreError> {
        let conn = self.lock();
        if self.denied().static_clients.contains(id) {
            return Ok(None);
        }
        Ok(conn
            .query_row(
                "SELECT client_id, name, redirect_uris, secret_hash, created_ms \
                 FROM static_clients WHERE client_id = ?1",
                [id],
                static_client_from_row,
            )
            .optional()?)
    }

    /// Every owner-created client, oldest first.
    pub(crate) fn list_static_clients(&self) -> Result<Vec<StaticClientRow>, StoreError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT client_id, name, redirect_uris, secret_hash, created_ms \
             FROM static_clients ORDER BY created_ms ASC, client_id ASC",
        )?;
        Ok(stmt
            .query_map([], static_client_from_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Deletes an owner-created client and revokes every grant it holds. `None` when the id is unknown. When the
    /// database cannot record it, the client and its grants are refused all the same.
    pub(crate) fn delete_static_client(
        &self,
        id: &str,
        now: i64,
    ) -> Result<Option<Vec<RevokedRow>>, StoreError> {
        let r = self.record_static_client_deletion(id, now);
        let mut denied = self.denied();
        if r.is_ok() {
            denied.static_clients.remove(id);
        } else {
            denied.static_clients.insert(id.to_owned());
        }
        r
    }

    fn record_static_client_deletion(
        &self,
        id: &str,
        now: i64,
    ) -> Result<Option<Vec<RevokedRow>>, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("DELETE FROM static_clients WHERE client_id = ?1", [id])? == 0 {
            return Ok(None);
        }
        let live: Vec<RevokedRow> = {
            let mut stmt = tx.prepare(
                "SELECT id, client_id, issuer FROM grants WHERE client_id = ?1 AND revoked_ms IS NULL",
            )?;
            stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        for (grant_id, _, _) in &live {
            revoke_grant_tx(&tx, grant_id, now)?;
        }
        tx.commit()?;
        Ok(Some(live))
    }

    /// Creates the grant and its first token pair in one transaction. `false` (nothing written) when an owner-created
    /// client was deleted meanwhile: the client check shares the transaction with the insert.
    pub(crate) fn mint_initial(
        &self,
        seed: &GrantSeed,
        t: &NewTokens,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if self.denied().static_clients.contains(&seed.client_id)
            || !static_client_live(&tx, &seed.client_id)?
        {
            return Ok(false);
        }
        let identity =
            serde_json::to_string(&seed.identity).map_err(|e| StoreError::Sqlite(e.to_string()))?;
        tx.execute(
            "INSERT INTO grants(id, client_id, client_display, identity, subject, scopes, resource, \
             issuer, workspace_identity, workspace_generation, created_ms, last_used_ms, expires_ms) \
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)",
            params![
                seed.id,
                seed.client_id,
                seed.client_display,
                identity,
                seed.subject,
                seed.scopes.join(" "),
                seed.resource,
                seed.issuer,
                seed.workspace.as_ref().map(|w| w.identity.clone()),
                seed.workspace.as_ref().map(|w| i64::try_from(w.generation).unwrap_or(i64::MAX)),
                now,
                t.refresh_exp,
            ],
        )?;
        insert_token(
            &tx,
            &t.access_hash,
            "access",
            &seed.id,
            &seed.scopes,
            now,
            t.access_exp,
        )?;
        insert_token(
            &tx,
            &t.refresh_hash,
            "refresh",
            &seed.id,
            &seed.scopes,
            now,
            t.refresh_exp,
        )?;
        tx.execute(
            "UPDATE clients SET used = 1, last_used_ms = ?1, expires_ms = ?2 WHERE client_id = ?3",
            params![now, now + USED_CLIENT_TTL_MS, seed.client_id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Rotates a refresh token with reuse detection, atomically.
    pub(crate) fn rotate(&self, q: &RotateReq<'_>) -> Result<RotateOutcome, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let sql = format!(
            "SELECT t.kind, t.revoked, t.rotated_to, t.expires_ms, t.scopes, {GRANT_COLS_G} \
             FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ?1"
        );
        let found = tx
            .query_row(&sql, [q.presented_hash], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3)?,
                    split_scopes(&r.get::<_, String>(4)?),
                    grant_from_row(r, 5)?,
                ))
            })
            .optional()?;
        let Some((kind, revoked, rotated_to, exp, scopes, grant)) = found else {
            return Ok(RotateOutcome::InvalidGrant);
        };
        if kind != "refresh" || self.denied().covers(&grant) {
            return Ok(RotateOutcome::InvalidGrant);
        }
        if revoked || rotated_to.is_some() {
            // A rotated or revoked refresh token came back: assume theft, kill the family.
            let newly = revoke_grant_tx(&tx, &grant.id, q.now)?;
            tx.commit()?;
            return Ok(if newly {
                RotateOutcome::Replayed((grant.id, grant.client_id, grant.issuer))
            } else {
                RotateOutcome::InvalidGrant
            });
        }
        if grant.revoked_ms.is_some()
            || !static_client_live(&tx, &grant.client_id)?
            || exp <= q.now
            || grant.expires_ms <= q.now
            || grant.client_id != q.client_id
            || grant.issuer != q.issuer
            || grant.resource != q.resource
        {
            return Ok(RotateOutcome::InvalidGrant);
        }
        if q.requested_resource.is_some_and(|r| r != grant.resource) {
            return Ok(RotateOutcome::InvalidTarget);
        }
        // Only scopes the owner still offers survive a rotation (a grant never keeps what is no longer offered).
        let scopes: Vec<String> = scopes
            .into_iter()
            .filter(|s| q.offered.contains(s))
            .collect();
        if scopes.is_empty() {
            return Ok(RotateOutcome::InvalidScope);
        }
        let access_scopes = match q.requested_scopes {
            None => scopes.clone(),
            Some(req) if !req.is_empty() && req.iter().all(|s| scopes.contains(s)) => req.to_vec(),
            Some(_) => return Ok(RotateOutcome::InvalidScope),
        };
        tx.execute(
            "UPDATE tokens SET rotated_to = ?1 WHERE hash = ?2",
            params![q.new.refresh_hash, q.presented_hash],
        )?;
        insert_token(
            &tx,
            &q.new.access_hash,
            "access",
            &grant.id,
            &access_scopes,
            q.now,
            q.new.access_exp,
        )?;
        insert_token(
            &tx,
            &q.new.refresh_hash,
            "refresh",
            &grant.id,
            &scopes,
            q.now,
            q.new.refresh_exp,
        )?;
        tx.execute(
            "UPDATE grants SET last_used_ms = ?1, expires_ms = ?2 WHERE id = ?3",
            params![q.now, q.new.refresh_exp, grant.id],
        )?;
        tx.commit()?;
        Ok(RotateOutcome::Ok(access_scopes))
    }

    /// Looks a token up by hash; refreshes the grant's `last_used_ms` at most once a minute.
    pub(crate) fn lookup_token(
        &self,
        hash: &str,
        now: i64,
    ) -> Result<Option<TokenRow>, StoreError> {
        let conn = self.lock();
        let sql = format!(
            "SELECT t.kind, t.scopes, t.expires_ms, t.revoked OR t.rotated_to IS NOT NULL, {GRANT_COLS_G} \
             FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ?1"
        );
        let mut row = conn
            .query_row(&sql, [hash], |r| {
                Ok(TokenRow {
                    kind: r.get(0)?,
                    scopes: split_scopes(&r.get::<_, String>(1)?),
                    expires_ms: r.get(2)?,
                    revoked: r.get(3)?,
                    grant: grant_from_row(r, 4)?,
                })
            })
            .optional()?;
        if let Some(t) = &mut row
            && self.denied().covers(&t.grant)
        {
            t.revoked = true;
        }
        if let Some(t) = &row
            && t.kind == "access"
            && !t.revoked
            && now - t.grant.last_used_ms > 60_000
        {
            // Bookkeeping only: a full or locked database must not turn a good token into a refused one.
            let _ = conn.execute(
                "UPDATE grants SET last_used_ms = ?1 WHERE id = ?2",
                params![now, t.grant.id],
            );
        }
        Ok(row)
    }

    /// Binds a live grant to another workspace; its scopes, tokens and expiry are untouched. False when the grant is
    /// unknown, revoked or expired.
    pub(crate) fn rebind_grant(
        &self,
        id: &str,
        w: &WorkspaceBinding,
        now: i64,
    ) -> Result<bool, StoreError> {
        let conn = self.lock();
        let n = conn.execute(
            "UPDATE grants SET workspace_identity = ?1, workspace_generation = ?2 \
             WHERE id = ?3 AND revoked_ms IS NULL AND expires_ms > ?4",
            params![
                w.identity,
                i64::try_from(w.generation).unwrap_or(i64::MAX),
                id,
                now
            ],
        )?;
        Ok(n > 0)
    }

    /// Revokes one grant and all its tokens. False when unknown or already revoked. When the database cannot record it,
    /// the tokens are refused all the same.
    pub(crate) fn revoke_grant(&self, id: &str, now: i64) -> Result<bool, StoreError> {
        let r = self.record_grant_revocation(id, now);
        let mut denied = self.denied();
        if r.is_ok() {
            denied.grants.remove(id);
        } else {
            denied.grants.insert(id.to_owned());
        }
        r
    }

    fn record_grant_revocation(&self, id: &str, now: i64) -> Result<bool, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n = revoke_grant_tx(&tx, id, now)?;
        tx.commit()?;
        Ok(n)
    }

    /// Permanently forgets a revoked grant and its token hashes.
    /// Active or merely expired grants remain untouched.
    pub(crate) fn delete_revoked_grant(&self, id: &str) -> Result<bool, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM tokens WHERE grant_id = ?1 AND EXISTS \
             (SELECT 1 FROM grants WHERE id = ?1 AND revoked_ms IS NOT NULL)",
            [id],
        )?;
        let deleted = tx.execute(
            "DELETE FROM grants WHERE id = ?1 AND revoked_ms IS NOT NULL",
            [id],
        )?;
        tx.commit()?;
        Ok(deleted > 0)
    }

    /// Revokes every grant; returns `(grant id, client id)` of the newly revoked ones. When the database cannot record
    /// it, every grant that exists now is refused all the same.
    pub(crate) fn revoke_all(&self, now: i64) -> Result<Vec<RevokedRow>, StoreError> {
        let r = self.record_revocation_of_all(now);
        let mut denied = self.denied();
        if r.is_ok() {
            denied.grants.clear();
            denied.created_until = None;
        } else {
            denied.created_until = Some(now);
        }
        r
    }

    fn record_revocation_of_all(&self, now: i64) -> Result<Vec<RevokedRow>, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revoked = revoke_all_tx(&tx, now)?;
        tx.commit()?;
        Ok(revoked)
    }

    /// RFC 7009 revocation: a refresh token revokes its whole grant, an access token only itself. Returns
    /// `(grant id, client id)` when a live grant was revoked.
    pub(crate) fn revoke_token(
        &self,
        hash: &str,
        client_id: Option<&str>,
        now: i64,
    ) -> Result<Option<RevokedRow>, StoreError> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let found = tx
            .query_row(
                "SELECT t.kind, t.grant_id, g.client_id, g.issuer FROM tokens t \
                 JOIN grants g ON g.id = t.grant_id WHERE t.hash = ?1",
                [hash],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        let mut revoked_grant = None;
        if let Some((kind, grant_id, owner, issuer)) = found
            && client_id.is_none_or(|c| c == owner)
        {
            if kind == "refresh" {
                if revoke_grant_tx(&tx, &grant_id, now)? {
                    revoked_grant = Some((grant_id, owner, issuer));
                }
            } else {
                tx.execute("UPDATE tokens SET revoked = 1 WHERE hash = ?1", [hash])?;
            }
        }
        tx.commit()?;
        Ok(revoked_grant)
    }

    /// Lists grants, newest first.
    pub(crate) fn list_grants(
        &self,
        offset: usize,
        limit: usize,
        now: i64,
    ) -> Result<Vec<GrantView>, StoreError> {
        let conn = self.lock();
        let sql = format!(
            "SELECT {GRANT_COLS} FROM grants ORDER BY created_ms DESC, id LIMIT ?1 OFFSET ?2"
        );
        let mut st = conn.prepare(&sql)?;
        let rows = st.query_map(
            params![
                i64::try_from(limit).unwrap_or(200),
                i64::try_from(offset).unwrap_or(0)
            ],
            |r| grant_from_row(r, 0),
        )?;
        let denied = self.denied();
        let mut out = Vec::new();
        for g in rows {
            let mut g = g?;
            if denied.covers(&g) {
                g.revoked_ms.get_or_insert(now);
            }
            out.push(g.view(now));
        }
        Ok(out)
    }

    /// Records the revocations the database refused earlier.
    fn record_denied(&self, now: i64) -> Result<(), StoreError> {
        let (grants, clients, all) = {
            let d = self.denied();
            (
                d.grants.iter().cloned().collect::<Vec<_>>(),
                d.static_clients.iter().cloned().collect::<Vec<_>>(),
                d.created_until,
            )
        };
        if let Some(until) = all {
            let mut conn = self.lock();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "UPDATE tokens SET revoked = 1 WHERE revoked = 0 AND grant_id IN \
                 (SELECT id FROM grants WHERE created_ms <= ?1)",
                [until],
            )?;
            tx.execute(
                "UPDATE grants SET revoked_ms = ?1 WHERE revoked_ms IS NULL AND created_ms <= ?2",
                params![now, until],
            )?;
            tx.commit()?;
            self.denied().created_until = None;
        }
        for id in grants {
            self.revoke_grant(&id, now)?;
        }
        for id in clients {
            self.delete_static_client(&id, now)?;
        }
        Ok(())
    }

    /// Bounded cleanup of expired clients, tokens and long-dead grants.
    pub(crate) fn sweep(&self, now: i64) -> Result<(), StoreError> {
        self.record_denied(now)?;
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM clients WHERE client_id IN \
             (SELECT client_id FROM clients WHERE expires_ms < ?1 LIMIT ?2)",
            params![now, SWEEP_BATCH],
        )?;
        tx.execute(
            "DELETE FROM tokens WHERE hash IN \
             (SELECT hash FROM tokens WHERE expires_ms < ?1 LIMIT ?2)",
            params![now, SWEEP_BATCH],
        )?;
        tx.execute(
            "DELETE FROM grants WHERE id IN (SELECT id FROM grants WHERE expires_ms < ?1 \
             OR (revoked_ms IS NOT NULL AND revoked_ms < ?1) LIMIT ?2)",
            params![now - GRANT_RETENTION_MS, SWEEP_BATCH],
        )?;
        tx.execute(
            "DELETE FROM tokens WHERE hash IN (SELECT t.hash FROM tokens t \
             LEFT JOIN grants g ON g.id = t.grant_id WHERE g.id IS NULL LIMIT ?1)",
            [SWEEP_BATCH],
        )?;
        tx.commit()?;
        Ok(())
    }
}

/// Revokes every live grant; returns `(grant id, client id)` of the newly revoked ones.
fn revoke_all_tx(tx: &Transaction<'_>, now: i64) -> rusqlite::Result<Vec<RevokedRow>> {
    let live: Vec<RevokedRow> = {
        let mut stmt =
            tx.prepare("SELECT id, client_id, issuer FROM grants WHERE revoked_ms IS NULL")?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    tx.execute(
        "UPDATE grants SET revoked_ms = ?1 WHERE revoked_ms IS NULL",
        [now],
    )?;
    tx.execute("UPDATE tokens SET revoked = 1 WHERE revoked = 0", [])?;
    Ok(live)
}

#[cfg(unix)]
fn secure_file(path: &Path) -> Result<(), StoreError> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let io = |e: std::io::Error| StoreError::Io(e.kind().to_string());
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
        .map_err(io)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(io)
}

#[cfg(not(unix))]
fn secure_file(path: &Path) -> Result<(), StoreError> {
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map(drop)
        .map_err(|e| StoreError::Io(e.kind().to_string()))
}

#[cfg(test)]
mod static_client_guard_tests {
    use super::*;

    fn seed(client: &str) -> GrantSeed {
        GrantSeed {
            id: "g1".into(),
            client_id: client.into(),
            client_display: "c".into(),
            identity: ClientIdentity::DynamicUnverified,
            subject: "s".into(),
            scopes: vec!["read".into()],
            resource: "r".into(),
            issuer: "i".into(),
            workspace: None,
        }
    }

    fn tokens() -> NewTokens {
        NewTokens {
            access_hash: "a".into(),
            refresh_hash: "b".into(),
            access_exp: 10,
            refresh_exp: 20,
        }
    }

    #[test]
    fn mint_for_a_deleted_owner_client_writes_nothing() {
        let s = Store::open_in_memory().unwrap();
        let row = StaticClientRow {
            client_id: "cm_app_1".into(),
            name: "n".into(),
            redirect_uris: vec!["https://a.example/cb".into()],
            secret_hash: "h".into(),
            created_ms: 0,
        };
        assert!(s.insert_static_client(&row).unwrap());
        assert!(s.delete_static_client("cm_app_1", 1).unwrap().is_some());
        assert!(!s.mint_initial(&seed("cm_app_1"), &tokens(), 2).unwrap());
        assert!(s.list_grants(0, 10, 2).unwrap().is_empty());
        // other clients are untouched by the guard
        assert!(s.mint_initial(&seed("dyn_1"), &tokens(), 2).unwrap());
    }
}
