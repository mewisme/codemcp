//! Managed bearer tokens: the owner issues them to clients of the loopback endpoint and of a bearer remote origin.
//!
//! Only a verifier (SHA-256 of the 256-bit random secret) and metadata are persisted, in an owner-only file; the secret
//! exists once, in the answer to the window that created it. Every request is checked against the record as it is now,
//! and every call is checked again right before it runs, so revocation, expiry and reductions apply to open sessions.
//! A damaged file refuses every managed and system token until the owner resets it.
//!
//! The rotating system token (local endpoint and Quick Tunnel) stays accepted until the owner switches it off.

use crate::endpoint::{random_token, tokens_equal, write_json_private};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

/// Principal of a managed token is this prefix plus the token id.
pub const PRINCIPAL_PREFIX: &str = "token:";
/// Start of every managed secret; the system token is bare hex.
pub const SECRET_PREFIX: &str = "cmcp_";
/// Principal of the holder of the Quick Tunnel system token.
pub const QUICK_PRINCIPAL: &str = "quick-tunnel";

/// Every scope, in canonical order.
pub const ALL_SCOPES: [Category; 5] = [
    Category::Read,
    Category::Write,
    Category::Execute,
    Category::Network,
    Category::Control,
];
/// The most a caller of the bearer remote origin (Quick Tunnel) may use.
pub const REMOTE_SCOPES: [Category; 1] = [Category::Read];

const MAX_TOKENS: usize = 64;
const MAX_NAME_CHARS: usize = 64;
const MAX_DELETED: usize = 256;
const HOUR_MS: u64 = 3_600_000;
const DAY_MS: u64 = 24 * HOUR_MS;
const MAX_LIFETIME_MS: u64 = 366 * DAY_MS;
/// How often the last use of a token is written to disk at most.
const LAST_USED_WRITE_MS: u64 = 60_000;

/// Which way in a token may be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Connection {
    /// The loopback MCP endpoint.
    Local,
    /// A bearer-authenticated remote origin (Quick Tunnel).
    Remote,
    /// The Named Tunnel. Never implied by `remote`: a token reaches it only when the owner named it.
    Named,
}

impl Connection {
    fn of_transport(transport: &str) -> Option<Self> {
        match transport {
            "local-http" => Some(Self::Local),
            "cloudflare-quick" => Some(Self::Remote),
            "cloudflare-named" => Some(Self::Named),
            _ => None,
        }
    }

    /// The most a caller arriving this way may use.
    pub fn limit(self) -> &'static [Category] {
        match self {
            Self::Local | Self::Named => &ALL_SCOPES,
            Self::Remote => &REMOTE_SCOPES,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    id: String,
    name: String,
    verifier: String,
    scopes: Vec<Category>,
    connections: Vec<Connection>,
    created_at_unix_ms: u64,
    expires_at_unix_ms: u64,
    revoked_at_unix_ms: Option<u64>,
    last_used_at_unix_ms: Option<u64>,
}

impl Record {
    fn active(&self, now: u64) -> bool {
        self.revoked_at_unix_ms.is_none() && now < self.expires_at_unix_ms
    }

    fn status(&self, now: u64) -> &'static str {
        if self.revoked_at_unix_ms.is_some() {
            return "revoked";
        }
        let Some(left) = self.expires_at_unix_ms.checked_sub(now).filter(|l| *l > 0) else {
            return "expired";
        };
        let lifetime = self
            .expires_at_unix_ms
            .saturating_sub(self.created_at_unix_ms);
        if left < (lifetime / 4).min(3 * DAY_MS) {
            "expiring"
        } else {
            "active"
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Deleted {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Data {
    version: u32,
    legacy_accepted: bool,
    /// Whether bearer credentials are accepted at all. Absent means yes, as before the switch existed.
    #[serde(default = "yes", skip_serializing_if = "Clone::clone")]
    bearer_accepted: bool,
    tokens: Vec<Record>,
    /// Names of deleted records, so history can still say who made a call.
    deleted: Vec<Deleted>,
}

fn yes() -> bool {
    true
}

impl Default for Data {
    fn default() -> Self {
        Self {
            version: 1,
            bearer_accepted: true,
            legacy_accepted: true,
            tokens: Vec::new(),
            deleted: Vec::new(),
        }
    }
}

struct State {
    data: Data,
    /// Why the stored file cannot be used; while set, nothing is accepted.
    damaged: Option<String>,
    legacy_last_used: Option<u64>,
    /// Principals whose expiry has already been acted on.
    swept: HashSet<String>,
}

/// An authenticated holder of a managed token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grant {
    /// `token:<id>`.
    pub principal: String,
    /// The token's scopes, already cut to the limit of the way in.
    pub scopes: Vec<Category>,
}

/// What `tokens.create` and `tokens.update` may set.
#[derive(Debug, Default)]
pub struct Change {
    /// New name.
    pub name: Option<String>,
    /// New scopes.
    pub scopes: Option<Vec<Category>>,
    /// New connections.
    pub connections: Option<Vec<Connection>>,
    /// New expiry (absolute).
    pub expires_at_unix_ms: Option<u64>,
}

/// The token file and its in-memory state.
pub struct TokenStore {
    path: PathBuf,
    st: Mutex<State>,
}

/// Gateway clock.
pub(crate) fn now_ms() -> u64 {
    crate::hub::now_ms()
}

fn fail(code: ErrorCode, slug: &str, text: &str) -> ProtocolError {
    ProtocolError::new(code, format!("{slug}: {text}"))
}

fn invalid(slug: &str, text: &str) -> ProtocolError {
    fail(ErrorCode::InvalidRequest, slug, text)
}

fn confirmation(text: &str) -> ProtocolError {
    fail(ErrorCode::Conflict, "confirmation_required", text)
}

fn unknown() -> ProtocolError {
    invalid("unknown_token", "there is no such token")
}

fn verifier(secret: &str) -> String {
    Sha256::digest(secret.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn clean_name(name: &str) -> Result<String, ProtocolError> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(invalid(
            "invalid_name",
            "a name of 1 to 64 printable characters is required",
        ));
    }
    Ok(name.to_owned())
}

fn canonical_scopes(wanted: &[Category]) -> Result<Vec<Category>, ProtocolError> {
    let out: Vec<Category> = ALL_SCOPES
        .into_iter()
        .filter(|c| wanted.contains(c))
        .collect();
    if out.is_empty() {
        return Err(invalid("invalid_scopes", "at least one scope is required"));
    }
    Ok(out)
}

fn canonical_connections(mut wanted: Vec<Connection>) -> Result<Vec<Connection>, ProtocolError> {
    wanted.sort_unstable();
    wanted.dedup();
    if wanted.is_empty() {
        return Err(invalid(
            "invalid_connections",
            "at least one connection is required",
        ));
    }
    Ok(wanted)
}

fn check_expiry(at: u64, now: u64) -> Result<u64, ProtocolError> {
    if at <= now || at - now > MAX_LIFETIME_MS {
        return Err(invalid(
            "invalid_expiry",
            "the expiry must be in the future and at most 366 days away",
        ));
    }
    Ok(at)
}

/// Scopes a token holds that its connections and the workspace policy would let through at all.
fn effective(
    scopes: &[Category],
    connections: &[Connection],
    connection: Connection,
    denied: &[Category],
) -> Vec<Category> {
    if !connections.contains(&connection) {
        return Vec::new();
    }
    scopes
        .iter()
        .copied()
        .filter(|c| connection.limit().contains(c) && !denied.contains(c))
        .collect()
}

fn require_effective(
    scopes: &[Category],
    connections: &[Connection],
    denied: &[Category],
) -> Result<(), ProtocolError> {
    if connections
        .iter()
        .all(|c| effective(scopes, connections, *c, denied).is_empty())
    {
        return Err(invalid(
            "no_effective_scope",
            "none of the chosen scopes can be used over the chosen connections under the current policy",
        ));
    }
    Ok(())
}

fn view(r: &Record, now: u64, denied: &[Category]) -> Value {
    let usable = |c| {
        if r.active(now) {
            effective(&r.scopes, &r.connections, c, denied)
        } else {
            Vec::new()
        }
    };
    json!({
        "id": r.id,
        "name": r.name,
        "masked": format!("{SECRET_PREFIX}{}_••••", r.id.trim_start_matches("tkn_")),
        "scopes": r.scopes,
        "connections": r.connections,
        "createdAtUnixMs": r.created_at_unix_ms,
        "expiresAtUnixMs": r.expires_at_unix_ms,
        "revokedAtUnixMs": r.revoked_at_unix_ms,
        "lastUsedAtUnixMs": r.last_used_at_unix_ms,
        "status": r.status(now),
        "effective": {
            "local": usable(Connection::Local),
            "remote": usable(Connection::Remote),
            "named": usable(Connection::Named),
        },
    })
}

fn load(path: &std::path::Path) -> Result<Data, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Data::default()),
        Err(_) => return Err("the token file cannot be read".to_owned()),
    };
    // The parser's message could quote file content; only the fact is reported.
    serde_json::from_slice::<Data>(&bytes)
        .ok()
        .filter(|d| d.version == 1)
        .ok_or_else(|| "the token file is damaged".to_owned())
}

impl TokenStore {
    /// Loads the file at `path` (absent = no tokens, system token accepted).
    pub fn open(path: PathBuf) -> Self {
        let (data, damaged) = match load(&path) {
            Ok(d) => (d, None),
            Err(why) => (
                Data {
                    legacy_accepted: false,
                    ..Data::default()
                },
                Some(why),
            ),
        };
        Self {
            path,
            st: Mutex::new(State {
                data,
                damaged,
                legacy_last_used: None,
                swept: HashSet::new(),
            }),
        }
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self, data: &Data) -> Result<(), ProtocolError> {
        write_json_private(&self.path, data).map_err(|_| {
            fail(
                ErrorCode::Internal,
                "storage",
                "the token file could not be written",
            )
        })
    }

    /// Changes the stored data: nothing changes unless it was written.
    fn commit<T>(
        &self,
        f: impl FnOnce(&mut Data) -> Result<T, ProtocolError>,
    ) -> Result<T, ProtocolError> {
        let mut st = self.st();
        if let Some(why) = &st.damaged {
            return Err(fail(ErrorCode::Internal, "storage", why));
        }
        let mut next = st.data.clone();
        let out = f(&mut next)?;
        self.write(&next)?;
        st.data = next;
        Ok(out)
    }

    /// Why the stored file is unusable, if it is.
    pub fn storage_error(&self) -> Option<String> {
        self.st().damaged.clone()
    }

    /// Whether the rotating system token is accepted now (its own switch, and Bearer as a whole).
    pub fn legacy_accepted(&self) -> bool {
        let st = self.st();
        st.data.legacy_accepted && st.data.bearer_accepted
    }

    /// Whether bearer credentials are accepted at all.
    pub fn bearer_enabled(&self) -> bool {
        self.st().data.bearer_accepted
    }

    /// Switches bearer credentials as a whole; tokens and their grants are kept.
    pub fn set_bearer(&self, accepted: bool) -> Result<(), ProtocolError> {
        self.commit(|d| {
            d.bearer_accepted = accepted;
            Ok(())
        })
    }

    /// Whether some credential is allowed on `connection`, leaving the Bearer switch aside.
    pub fn has_grant(&self, connection: Connection) -> bool {
        let st = self.st();
        let now = now_ms();
        st.damaged.is_none()
            && ((connection != Connection::Named && st.data.legacy_accepted)
                || st
                    .data
                    .tokens
                    .iter()
                    .any(|r| r.active(now) && r.connections.contains(&connection)))
    }

    /// Records a request made with the system token.
    pub fn legacy_used(&self) {
        self.st().legacy_last_used = Some(now_ms());
    }

    /// `{accepted, lastUsedAtUnixMs}`.
    pub fn legacy_view(&self) -> Value {
        let st = self.st();
        json!({"accepted": st.data.legacy_accepted, "lastUsedAtUnixMs": st.legacy_last_used})
    }

    /// Verifies a presented secret for a request arriving over `connection`.
    pub fn authenticate(&self, secret: &str, connection: Connection) -> Option<Grant> {
        let id = secret
            .strip_prefix(SECRET_PREFIX)?
            .split_once('_')
            .map(|(id, _)| format!("tkn_{id}"))?;
        let presented = verifier(secret);
        let now = now_ms();
        let mut st = self.st();
        if st.damaged.is_some() || !st.data.bearer_accepted {
            return None;
        }
        let r = st.data.tokens.iter_mut().find(|r| r.id == id)?;
        if !tokens_equal(&presented, &r.verifier)
            || !r.active(now)
            || !r.connections.contains(&connection)
        {
            return None;
        }
        let grant = Grant {
            principal: format!("{PRINCIPAL_PREFIX}{}", r.id),
            scopes: effective(&r.scopes, &r.connections, connection, &[]),
        };
        let persist = r
            .last_used_at_unix_ms
            .is_none_or(|t| now.saturating_sub(t) >= LAST_USED_WRITE_MS);
        if persist {
            r.last_used_at_unix_ms = Some(now);
            // Display data only: a failed write never refuses a valid request.
            let _ = self.write(&st.data);
        }
        Some(grant)
    }

    /// Whether `principal`, arriving over `transport`, may still run a call of `category`. Principals that are not
    /// bearer tokens (OAuth, tunnels with their own identity, no-auth, agents) are not judged here.
    pub fn authorize(
        &self,
        principal: &str,
        transport: &str,
        category: Category,
    ) -> Result<(), ProtocolError> {
        let denied = || {
            ProtocolError::new(
                ErrorCode::ApprovalDenied,
                "the token of this session no longer permits this action",
            )
        };
        if principal == crate::http::LOCAL_PRINCIPAL || principal == QUICK_PRINCIPAL {
            return if self.legacy_accepted() {
                Ok(())
            } else {
                Err(denied())
            };
        }
        let Some(id) = principal.strip_prefix(PRINCIPAL_PREFIX) else {
            return Ok(());
        };
        let connection = Connection::of_transport(transport).ok_or_else(denied)?;
        let st = self.st();
        st.data
            .tokens
            .iter()
            .find(|r| r.id == id)
            .filter(|r| {
                st.damaged.is_none()
                    && st.data.bearer_accepted
                    && r.active(now_ms())
                    && r.connections.contains(&connection)
                    && r.scopes.contains(&category)
                    && connection.limit().contains(&category)
            })
            .map(|_| ())
            .ok_or_else(denied)
    }

    /// Every record, newest first.
    pub fn list(&self, denied: &[Category]) -> Vec<Value> {
        let now = now_ms();
        self.st()
            .data
            .tokens
            .iter()
            .rev()
            .map(|r| view(r, now, denied))
            .collect()
    }

    /// Issues a token; returns its view and the secret, which cannot be obtained again.
    pub fn create(
        &self,
        change: Change,
        lifetime_from_now: Option<u64>,
        denied: &[Category],
    ) -> Result<(Value, String), ProtocolError> {
        let now = now_ms();
        let name = clean_name(change.name.as_deref().unwrap_or(""))?;
        let scopes = canonical_scopes(change.scopes.as_deref().unwrap_or(&[Category::Read]))?;
        let connections = canonical_connections(
            change
                .connections
                .unwrap_or_else(|| vec![Connection::Local]),
        )?;
        let expires = change
            .expires_at_unix_ms
            .unwrap_or_else(|| now + lifetime_from_now.unwrap_or(DAY_MS));
        let expires = check_expiry(expires, now)?;
        require_effective(&scopes, &connections, denied)?;
        let entropy = || {
            random_token()
                .map_err(|_| ProtocolError::new(ErrorCode::Internal, "entropy unavailable"))
        };
        let id = entropy()?[..16].to_owned();
        let secret = format!("{SECRET_PREFIX}{id}_{}", entropy()?);
        let record = Record {
            id: format!("tkn_{id}"),
            name,
            verifier: verifier(&secret),
            scopes,
            connections,
            created_at_unix_ms: now,
            expires_at_unix_ms: expires,
            revoked_at_unix_ms: None,
            last_used_at_unix_ms: None,
        };
        let v = view(&record, now, denied);
        self.commit(|d| {
            if d.tokens.len() >= MAX_TOKENS {
                return Err(invalid(
                    "too_many",
                    "delete expired or revoked tokens first",
                ));
            }
            d.tokens.push(record);
            Ok(())
        })?;
        Ok((v, secret))
    }

    /// Edits a token. Widening (scopes, connections, a later expiry) needs `confirmed`. Returns the view and whether
    /// any right was taken away.
    pub fn update(
        &self,
        id: &str,
        change: Change,
        confirmed: bool,
        denied: &[Category],
    ) -> Result<(Value, bool), ProtocolError> {
        let now = now_ms();
        let name = change.name.as_deref().map(clean_name).transpose()?;
        let scopes = change.scopes.as_deref().map(canonical_scopes).transpose()?;
        let connections = change.connections.map(canonical_connections).transpose()?;
        let expires = change
            .expires_at_unix_ms
            .map(|at| check_expiry(at, now))
            .transpose()?;
        let out = self.commit(|d| {
            let r = d
                .tokens
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or_else(unknown)?;
            if r.revoked_at_unix_ms.is_some() {
                return Err(invalid("revoked", "a revoked token cannot be edited"));
            }
            let scopes = scopes.unwrap_or_else(|| r.scopes.clone());
            let connections = connections.unwrap_or_else(|| r.connections.clone());
            let expires = expires.unwrap_or(r.expires_at_unix_ms);
            let widens = scopes.iter().any(|c| !r.scopes.contains(c))
                || connections.iter().any(|c| !r.connections.contains(c))
                || expires > r.expires_at_unix_ms;
            if widens && !confirmed {
                return Err(confirmation("this change gives the token more access"));
            }
            let narrows = r.scopes.iter().any(|c| !scopes.contains(c))
                || r.connections.iter().any(|c| !connections.contains(c));
            if scopes != r.scopes || connections != r.connections {
                require_effective(&scopes, &connections, denied)?;
            }
            if let Some(n) = name {
                r.name = n;
            }
            r.scopes = scopes;
            r.connections = connections;
            r.expires_at_unix_ms = expires;
            Ok((view(r, now, denied), narrows))
        })?;
        self.st().swept.remove(&format!("{PRINCIPAL_PREFIX}{id}"));
        Ok(out)
    }

    /// Revokes a token. It takes effect at once, even when the file cannot be written (which is then reported).
    pub fn revoke(&self, id: &str, denied: &[Category]) -> Result<Value, ProtocolError> {
        let now = now_ms();
        let mut st = self.st();
        if let Some(why) = &st.damaged {
            return Err(fail(ErrorCode::Internal, "storage", why));
        }
        let r = st
            .data
            .tokens
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(unknown)?;
        r.revoked_at_unix_ms.get_or_insert(now);
        let v = view(r, now, denied);
        self.write(&st.data)?;
        Ok(v)
    }

    /// Removes an expired or revoked record. Call history is not touched.
    pub fn delete(&self, id: &str) -> Result<(), ProtocolError> {
        self.commit(|d| {
            let at = d
                .tokens
                .iter()
                .position(|r| r.id == id)
                .ok_or_else(unknown)?;
            if d.tokens[at].active(now_ms()) {
                return Err(invalid("still_active", "revoke the token first"));
            }
            let r = d.tokens.remove(at);
            if d.deleted.len() >= MAX_DELETED {
                d.deleted.remove(0);
            }
            d.deleted.push(Deleted {
                id: r.id,
                name: r.name,
            });
            Ok(())
        })
    }

    /// Switches acceptance of the system token. Switching it off needs `confirmed`, and `no_replacement_ok` when no
    /// active managed token can reach the local endpoint.
    pub fn set_legacy(
        &self,
        accepted: bool,
        confirmed: bool,
        no_replacement_ok: bool,
    ) -> Result<(), ProtocolError> {
        self.commit(|d| {
            if !accepted {
                if !confirmed {
                    return Err(confirmation(
                        "clients using the system token will be refused",
                    ));
                }
                let now = now_ms();
                if !no_replacement_ok
                    && !d
                        .tokens
                        .iter()
                        .any(|r| r.active(now) && r.connections.contains(&Connection::Local))
                {
                    return Err(fail(
                        ErrorCode::Conflict,
                        "no_replacement",
                        "no active token can reach the local endpoint",
                    ));
                }
            }
            d.legacy_accepted = accepted;
            Ok(())
        })
    }

    /// Sets a damaged file aside and starts empty, with the system token refused.
    pub fn reset(&self) -> Result<(), ProtocolError> {
        let mut st = self.st();
        if st.damaged.is_none() {
            return Err(invalid("storage", "the token file is not damaged"));
        }
        let aside = self
            .path
            .with_extension(format!("json.corrupt-{}", now_ms()));
        // The damaged file stays in place until the new one replaces it: with no file at all, the next start would
        // accept the system token. Only what cannot be copied is moved, and moved back when the write fails.
        let moved = std::fs::copy(&self.path, &aside).is_err();
        if moved {
            std::fs::rename(&self.path, &aside).map_err(|_| {
                fail(
                    ErrorCode::Internal,
                    "storage",
                    "the damaged file could not be moved",
                )
            })?;
        }
        let data = Data {
            legacy_accepted: false,
            ..Data::default()
        };
        if let Err(e) = self.write(&data) {
            if moved {
                let _ = std::fs::rename(&aside, &self.path);
            }
            return Err(e);
        }
        st.data = data;
        st.damaged = None;
        Ok(())
    }

    /// Principals that expired since the last look.
    pub fn newly_expired(&self) -> Vec<String> {
        let now = now_ms();
        let mut st = self.st();
        let State { data, swept, .. } = &mut *st;
        data.tokens
            .iter()
            .filter(|r| r.revoked_at_unix_ms.is_none() && r.expires_at_unix_ms <= now)
            .map(|r| format!("{PRINCIPAL_PREFIX}{}", r.id))
            .filter(|p| swept.insert(p.clone()))
            .collect()
    }

    /// Names by principal, deleted records included.
    pub fn names(&self) -> HashMap<String, String> {
        let st = self.st();
        let live = st.data.tokens.iter().map(|r| (&r.id, &r.name));
        let gone = st.data.deleted.iter().map(|d| (&d.id, &d.name));
        live.chain(gone)
            .map(|(id, name)| (format!("{PRINCIPAL_PREFIX}{id}"), name.clone()))
            .collect()
    }
}
