//! Pairing sessions and requests: the one-code, local approve/deny state machine.

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{
    Account, AccountStatus, Result, Role, Store, StoreError, base64url, bump, clean, id_string,
    load_account, opt_id_string,
};

/// Maximum simultaneously pending requests per session.
pub const MAX_PENDING_PER_SESSION: i64 = 8;

/// Pairing session state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    /// Live and usable.
    Active,
    /// Used by an approved request.
    Consumed,
    /// Timed out.
    Expired,
    /// Cancelled or replaced.
    Revoked,
}

impl SessionState {
    fn parse(s: &str) -> Result<Self> {
        match s {
            "active" => Ok(Self::Active),
            "consumed" => Ok(Self::Consumed),
            "expired" => Ok(Self::Expired),
            "revoked" => Ok(Self::Revoked),
            _ => Err(StoreError::Invalid),
        }
    }
}

/// Pairing request state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestState {
    /// Awaiting a local decision.
    Pending,
    /// Approved (account created).
    Approved,
    /// Denied locally.
    Denied,
    /// Superseded (another request won, session replaced, or already paired).
    Invalidated,
    /// Session timed out.
    Expired,
}

impl RequestState {
    fn parse(s: &str) -> Result<Self> {
        match s {
            "pending" => Ok(Self::Pending),
            "approved" => Ok(Self::Approved),
            "denied" => Ok(Self::Denied),
            "invalidated" => Ok(Self::Invalidated),
            "expired" => Ok(Self::Expired),
            _ => Err(StoreError::Invalid),
        }
    }
}

/// A pairing session (never contains the code).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingSession {
    /// Session id.
    #[serde(with = "id_string")]
    pub session_id: i64,
    /// Bot id the code is valid for.
    #[serde(with = "id_string")]
    pub bot_id: i64,
    /// State.
    pub state: SessionState,
    /// Creation time.
    pub created_at_ms: i64,
    /// Expiry.
    pub expires_at_ms: i64,
    /// Winner when consumed.
    #[serde(
        with = "opt_id_string",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub consumed_by_user_id: Option<i64>,
    /// Pending request count.
    pub pending: i64,
}

/// A freshly created session with its one-time plaintext code.
#[derive(Clone, Debug)]
pub struct NewSession {
    /// The session.
    pub session: PairingSession,
    /// 22-char base64url code; only its hash is stored.
    pub code: String,
}

/// Untrusted Telegram identity captured for review (sanitized and bounded on store).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    /// Telegram user id.
    #[serde(with = "id_string")]
    pub user_id: i64,
    /// Private chat id.
    #[serde(with = "id_string")]
    pub chat_id: i64,
    /// Username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// First name.
    pub first_name: String,
    /// Last name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_name: Option<String>,
    /// Language code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language_code: Option<String>,
}

impl Identity {
    fn sanitized(&self) -> Self {
        let opt =
            |s: &Option<String>, n| s.as_deref().map(|s| clean(s, n)).filter(|s| !s.is_empty());
        Self {
            user_id: self.user_id,
            chat_id: self.chat_id,
            username: opt(&self.username, 64),
            first_name: clean(&self.first_name, 128),
            last_name: opt(&self.last_name, 128),
            language_code: opt(&self.language_code, 16),
        }
    }
}

/// A pairing request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequest {
    /// Request id.
    #[serde(with = "id_string")]
    pub request_id: i64,
    /// Session id.
    #[serde(with = "id_string")]
    pub session_id: i64,
    /// Captured identity.
    pub identity: Identity,
    /// State.
    pub state: RequestState,
    /// Creation time.
    pub created_at_ms: i64,
    /// Expiry (the session's).
    pub expires_at_ms: i64,
}

/// Why a code was not accepted. Externally indistinguishable; typed for diagnostics only.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeFailure {
    /// No session matches (or it belongs to another bot).
    Unknown,
    /// The session timed out.
    Expired,
    /// The session was already consumed.
    Consumed,
    /// The session was cancelled or replaced.
    Revoked,
}

/// Result of presenting a code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SubmitOutcome {
    /// A pending request exists; `created` is false for a duplicate submission.
    Pending {
        /// The request.
        request: PairingRequest,
        /// Whether this call created it.
        created: bool,
    },
    /// The user was denied for this session.
    DeniedForSession,
    /// The identity already has an account for this bot.
    AlreadyPaired,
    /// The code is not usable.
    InvalidCode(CodeFailure),
    /// The session already has the maximum of pending requests.
    TooManyPending,
    /// New pairing is switched off.
    PairingDisabled,
}

/// Result of a decision that committed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecideOutcome {
    /// Approved: account created, session consumed, competitors invalidated.
    Approved {
        /// Final request.
        request: PairingRequest,
        /// The new account.
        account: Account,
    },
    /// Denied for this session only.
    Denied {
        /// Final request.
        request: PairingRequest,
    },
    /// The identity was already paired; the request was invalidated and nothing changed.
    AlreadyPaired {
        /// Final request.
        request: PairingRequest,
    },
}

fn hash_code(code: &str) -> [u8; 32] {
    Sha256::digest(code.as_bytes()).into()
}

fn session_from(r: &rusqlite::Row<'_>) -> rusqlite::Result<Result<PairingSession>> {
    let state: String = r.get(4)?;
    Ok(SessionState::parse(&state).map(|state| PairingSession {
        session_id: r.get(0).unwrap_or_default(),
        bot_id: r.get(1).unwrap_or_default(),
        created_at_ms: r.get(2).unwrap_or_default(),
        expires_at_ms: r.get(3).unwrap_or_default(),
        state,
        consumed_by_user_id: r.get(5).unwrap_or_default(),
        pending: r.get(6).unwrap_or_default(),
    }))
}

const SESSION_SELECT: &str = "SELECT s.session_id, s.bot_id, s.created_at_ms, s.expires_at_ms, \
     s.state, s.consumed_by_user_id, \
     (SELECT COUNT(*) FROM requests q WHERE q.session_id = s.session_id AND q.state = 'pending') \
     FROM sessions s";

fn load_session(c: &Connection, id: i64) -> Result<Option<PairingSession>> {
    c.query_row(
        &format!("{SESSION_SELECT} WHERE s.session_id = ?1"),
        [id],
        session_from,
    )
    .optional()?
    .transpose()
}

const REQUEST_SELECT: &str = "SELECT request_id, session_id, identity_json, state, created_at_ms, \
     expires_at_ms FROM requests";

fn request_from(r: &rusqlite::Row<'_>) -> rusqlite::Result<Result<PairingRequest>> {
    let json: String = r.get(2)?;
    let state: String = r.get(3)?;
    let (request_id, session_id) = (r.get(0)?, r.get(1)?);
    let (created_at_ms, expires_at_ms) = (r.get(4)?, r.get(5)?);
    Ok((|| {
        Ok(PairingRequest {
            request_id,
            session_id,
            identity: serde_json::from_str(&json).map_err(|_| StoreError::Invalid)?,
            state: RequestState::parse(&state)?,
            created_at_ms,
            expires_at_ms,
        })
    })())
}

fn load_request(c: &Connection, id: i64) -> Result<Option<PairingRequest>> {
    c.query_row(
        &format!("{REQUEST_SELECT} WHERE request_id = ?1"),
        [id],
        request_from,
    )
    .optional()?
    .transpose()
}

/// Expire stale sessions and requests inside a transaction; returns affected rows.
fn expire_tx(tx: &Transaction<'_>, now_ms: i64) -> Result<usize> {
    let r = tx.execute(
        "UPDATE requests SET state = 'expired', decided_at_ms = ?1 \
         WHERE state = 'pending' AND expires_at_ms <= ?1",
        [now_ms],
    )?;
    let s = tx.execute(
        "UPDATE sessions SET state = 'expired' WHERE state = 'active' AND expires_at_ms <= ?1",
        [now_ms],
    )?;
    Ok(r + s)
}

/// Revoke every active session matching `filter` (SQL fragment over `sessions`) and invalidate its
/// pending requests. Returns the number of revoked sessions.
fn revoke_active(tx: &Transaction<'_>, filter: &str, arg: i64, now_ms: i64) -> Result<usize> {
    tx.execute(
        &format!(
            "UPDATE requests SET state = 'invalidated', decided_at_ms = ?2 WHERE state = 'pending' \
             AND session_id IN (SELECT session_id FROM sessions WHERE state = 'active' AND {filter})"
        ),
        params![arg, now_ms],
    )?;
    Ok(tx.execute(
        &format!("UPDATE sessions SET state = 'revoked' WHERE state = 'active' AND {filter}"),
        [arg],
    )?)
}

impl Store {
    /// Create a session, atomically revoking any previous active one (its pending requests are
    /// invalidated and its session-scoped denials end with it).
    ///
    /// # Errors
    /// Database or randomness failure.
    pub fn create_session(&self, bot_id: i64, now_ms: i64, ttl_ms: i64) -> Result<NewSession> {
        let mut raw = [0u8; 16];
        getrandom::fill(&mut raw).map_err(|_| StoreError::Random)?;
        let code = base64url(&raw);
        let hash = hash_code(&code);
        self.write(|tx| {
            expire_tx(tx, now_ms)?;
            revoke_active(tx, "?1 = ?1", 0, now_ms)?;
            // Forget sessions that ended more than a day ago (cascades to their requests).
            tx.execute(
                "DELETE FROM sessions WHERE state != 'active' AND expires_at_ms < ?1",
                [now_ms.saturating_sub(86_400_000)],
            )?;
            tx.execute(
                "INSERT INTO sessions (bot_id, code_hash, created_at_ms, expires_at_ms, state) \
                 VALUES (?1, ?2, ?3, ?4, 'active')",
                params![
                    bot_id,
                    hash.as_slice(),
                    now_ms,
                    now_ms.saturating_add(ttl_ms)
                ],
            )?;
            let id = tx.last_insert_rowid();
            bump(tx)?;
            let session = load_session(tx, id)?.ok_or(StoreError::NotFound)?;
            Ok(NewSession { session, code })
        })
    }

    /// The live session, if any (expiry applied against `now_ms` without mutating).
    ///
    /// # Errors
    /// Database failure.
    pub fn active_session(&self, now_ms: i64) -> Result<Option<PairingSession>> {
        self.read(|c| {
            let s = c
                .query_row(
                    &format!("{SESSION_SELECT} WHERE s.state = 'active'"),
                    [],
                    session_from,
                )
                .optional()?
                .transpose()?;
            Ok(s.filter(|s| s.expires_at_ms > now_ms))
        })
    }

    /// State of one session.
    ///
    /// # Errors
    /// Database failure.
    pub fn session_state(&self, session_id: i64) -> Result<Option<PairingSession>> {
        self.read(|c| load_session(c, session_id))
    }

    /// Cancel a session and invalidate its pending requests; returns whether it was active.
    ///
    /// # Errors
    /// Database failure.
    pub fn cancel_session(&self, session_id: i64, now_ms: i64) -> Result<bool> {
        self.write(|tx| {
            expire_tx(tx, now_ms)?;
            let n = revoke_active(tx, "session_id = ?1", session_id, now_ms)?;
            if n > 0 {
                bump(tx)?;
            }
            Ok(n > 0)
        })
    }

    /// Revoke sessions of any bot other than `new_bot_id` (token replaced by a different bot).
    /// Accounts are keyed by bot id and stay isolated; returns the revoked session count.
    ///
    /// # Errors
    /// Database failure.
    pub fn invalidate_for_bot_change(&self, new_bot_id: i64, now_ms: i64) -> Result<usize> {
        self.write(|tx| {
            let n = revoke_active(tx, "bot_id != ?1", new_bot_id, now_ms)?;
            if n > 0 {
                bump(tx)?;
            }
            Ok(n)
        })
    }

    /// Mark timed-out sessions and requests expired; returns affected rows.
    ///
    /// # Errors
    /// Database failure.
    pub fn expire(&self, now_ms: i64) -> Result<usize> {
        self.write(|tx| {
            let n = expire_tx(tx, now_ms)?;
            if n > 0 {
                bump(tx)?;
            }
            Ok(n)
        })
    }

    /// Present a code from `identity` for `bot_id`.
    ///
    /// # Errors
    /// Database failure.
    pub fn submit_request(
        &self,
        bot_id: i64,
        code: &str,
        identity: &Identity,
        now_ms: i64,
    ) -> Result<SubmitOutcome> {
        let hash = hash_code(code);
        let identity = identity.sanitized();
        self.write(|tx| {
            if !super::load_settings(tx)?.pairing_allowed {
                return Ok(SubmitOutcome::PairingDisabled);
            }
            if expire_tx(tx, now_ms)? > 0 {
                bump(tx)?;
            }
            // Compare against every candidate session without an early exit.
            let mut found: Option<(i64, i64, String)> = None;
            let mut st = tx.prepare("SELECT session_id, bot_id, state, code_hash FROM sessions")?;
            let rows = st.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Vec<u8>>(3)?,
                ))
            })?;
            for row in rows {
                let (id, bot, state, stored) = row?;
                if bool::from(stored.as_slice().ct_eq(hash.as_slice())) {
                    found = Some((id, bot, state));
                }
            }
            drop(st);
            let Some((session_id, session_bot, state)) = found else {
                return Ok(SubmitOutcome::InvalidCode(CodeFailure::Unknown));
            };
            if session_bot != bot_id {
                return Ok(SubmitOutcome::InvalidCode(CodeFailure::Unknown));
            }
            match SessionState::parse(&state)? {
                SessionState::Active => {}
                SessionState::Consumed => {
                    return Ok(SubmitOutcome::InvalidCode(CodeFailure::Consumed));
                }
                SessionState::Expired => {
                    return Ok(SubmitOutcome::InvalidCode(CodeFailure::Expired));
                }
                SessionState::Revoked => {
                    return Ok(SubmitOutcome::InvalidCode(CodeFailure::Revoked));
                }
            }
            if load_account(tx, bot_id, identity.user_id)?.is_some() {
                return Ok(SubmitOutcome::AlreadyPaired);
            }
            let existing = tx
                .query_row(
                    &format!("{REQUEST_SELECT} WHERE session_id = ?1 AND user_id = ?2"),
                    params![session_id, identity.user_id],
                    request_from,
                )
                .optional()?
                .transpose()?;
            if let Some(req) = &existing {
                match req.state {
                    RequestState::Denied => return Ok(SubmitOutcome::DeniedForSession),
                    RequestState::Pending => {
                        return Ok(SubmitOutcome::Pending {
                            request: req.clone(),
                            created: false,
                        });
                    }
                    _ => {}
                }
            }
            let pending: i64 = tx.query_row(
                "SELECT COUNT(*) FROM requests WHERE session_id = ?1 AND state = 'pending'",
                [session_id],
                |r| r.get(0),
            )?;
            if pending >= MAX_PENDING_PER_SESSION {
                return Ok(SubmitOutcome::TooManyPending);
            }
            let expires: i64 = tx.query_row(
                "SELECT expires_at_ms FROM sessions WHERE session_id = ?1",
                [session_id],
                |r| r.get(0),
            )?;
            let json = serde_json::to_string(&identity).map_err(|_| StoreError::Invalid)?;
            let id = match existing {
                // A previously invalidated request (e.g. after a revoke) may ask again.
                Some(req) => {
                    tx.execute(
                        "UPDATE requests SET state = 'pending', identity_json = ?2, chat_id = ?3, \
                         created_at_ms = ?4, decided_at_ms = NULL WHERE request_id = ?1",
                        params![req.request_id, json, identity.chat_id, now_ms],
                    )?;
                    req.request_id
                }
                None => {
                    tx.execute(
                        "INSERT INTO requests (session_id, user_id, chat_id, identity_json, \
                         created_at_ms, expires_at_ms, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6, \
                         'pending')",
                        params![
                            session_id,
                            identity.user_id,
                            identity.chat_id,
                            json,
                            now_ms,
                            expires
                        ],
                    )?;
                    tx.last_insert_rowid()
                }
            };
            bump(tx)?;
            let request = load_request(tx, id)?.ok_or(StoreError::NotFound)?;
            Ok(SubmitOutcome::Pending {
                request,
                created: true,
            })
        })
    }

    /// Requests awaiting a decision (not expired at `now_ms`), oldest first.
    ///
    /// # Errors
    /// Database failure.
    pub fn pending_requests(&self, now_ms: i64) -> Result<Vec<PairingRequest>> {
        self.read(|c| {
            let mut st = c.prepare(&format!(
                "{REQUEST_SELECT} WHERE state = 'pending' AND expires_at_ms > ?1 \
                 ORDER BY request_id"
            ))?;
            st.query_map([now_ms], request_from)?.map(|r| r?).collect()
        })
    }

    /// One request.
    ///
    /// # Errors
    /// Database failure.
    pub fn get_request(&self, request_id: i64) -> Result<Option<PairingRequest>> {
        self.read(|c| load_request(c, request_id))
    }

    /// Approve or deny a request in one transaction.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] unknown request; [`StoreError::Consumed`] the session was consumed by
    /// another request; [`StoreError::Expired`] timed out; [`StoreError::Stale`] otherwise no longer
    /// decidable (decided, invalidated, regenerated or cancelled).
    pub fn decide(
        &self,
        request_id: i64,
        approve: bool,
        now_ms: i64,
        role_default: Role,
    ) -> Result<DecideOutcome> {
        self.write(|tx| {
            expire_tx(tx, now_ms)?;
            let req = load_request(tx, request_id)?.ok_or(StoreError::NotFound)?;
            let session = load_session(tx, req.session_id)?.ok_or(StoreError::NotFound)?;
            if req.state != RequestState::Pending || session.state != SessionState::Active {
                return Err(match (session.state, req.state) {
                    (SessionState::Consumed, _) => StoreError::Consumed,
                    (SessionState::Expired, _) | (_, RequestState::Expired) => StoreError::Expired,
                    _ => StoreError::Stale,
                });
            }
            let user = req.identity.user_id;
            if !approve {
                tx.execute(
                    "UPDATE requests SET state = 'denied', decided_at_ms = ?2 WHERE request_id = ?1",
                    params![request_id, now_ms],
                )?;
                bump(tx)?;
                let request = load_request(tx, request_id)?.ok_or(StoreError::NotFound)?;
                return Ok(DecideOutcome::Denied { request });
            }
            if load_account(tx, session.bot_id, user)?.is_some() {
                tx.execute(
                    "UPDATE requests SET state = 'invalidated', decided_at_ms = ?2 \
                     WHERE request_id = ?1",
                    params![request_id, now_ms],
                )?;
                bump(tx)?;
                let request = load_request(tx, request_id)?.ok_or(StoreError::NotFound)?;
                return Ok(DecideOutcome::AlreadyPaired { request });
            }
            let id = &req.identity;
            tx.execute(
                "INSERT INTO accounts (bot_id, user_id, chat_id, username, first_name, last_name, \
                 language_code, role, status, paired_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'paired', ?9)",
                params![
                    session.bot_id, user, id.chat_id, id.username, id.first_name, id.last_name,
                    id.language_code, role_default.as_str(), now_ms
                ],
            )?;
            let n = tx.execute(
                "UPDATE sessions SET state = 'consumed', consumed_by_user_id = ?2 \
                 WHERE session_id = ?1 AND state = 'active'",
                params![session.session_id, user],
            )?;
            if n != 1 {
                return Err(StoreError::Stale);
            }
            tx.execute(
                "UPDATE requests SET state = 'invalidated', decided_at_ms = ?2 \
                 WHERE session_id = ?1 AND state = 'pending' AND request_id != ?3",
                params![session.session_id, now_ms, request_id],
            )?;
            tx.execute(
                "UPDATE requests SET state = 'approved', decided_at_ms = ?2 WHERE request_id = ?1",
                params![request_id, now_ms],
            )?;
            bump(tx)?;
            let request = load_request(tx, request_id)?.ok_or(StoreError::NotFound)?;
            let account = load_account(tx, session.bot_id, user)?.ok_or(StoreError::NotFound)?;
            debug_assert_eq!(account.status, AccountStatus::Paired);
            Ok(DecideOutcome::Approved { request, account })
        })
    }
}
