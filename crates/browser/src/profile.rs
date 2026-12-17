//! Browser profiles: where a session's cookies, storage and cache live, and who may use them.
//!
//! Three kinds exist and never mix:
//!
//! | kind | data | reachable by |
//! | --- | --- | --- |
//! | `managed-agent` | durable, ONE shared by every provider account (`<root>/auth/managed-agents`) | provider and managed-agent code only |
//! | `tool-persisted` | durable, created by the user (`<root>/profiles/persisted/<id>`) | `browser_*` of a principal the user granted |
//! | `tool-private` | disposable, one per session (`<root>/profiles/private/<id>`) | the session that owns it |
//!
//! Callers only ever name an opaque profile id; the host picks every filesystem path. A durable profile has exactly one
//! live owner: an in-process claim plus an operating-system file lock on `<root>/profiles/locks/<id>.lock`, which the
//! kernel releases when the owner process dies, so a crashed window never leaves a profile stuck. Metadata (never
//! cookies) is kept in `<root>/profiles/index.json`, rewritten atomically under its own lock so several windows agree.

use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// What a profile is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProfileKind {
    /// Sign-in of a provider account; reachable by provider and managed-agent code only.
    ManagedAgent,
    /// Durable profile the user created; reachable by `browser_*` with an explicit grant.
    ToolPersisted,
    /// Disposable profile of one session; the default for `browser_*`.
    ToolPrivate,
}

impl ProfileKind {
    /// Stable name used in payloads and the store.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ManagedAgent => "managed-agent",
            Self::ToolPersisted => "tool-persisted",
            Self::ToolPrivate => "tool-private",
        }
    }

    /// Parses [`Self::as_str`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "managed-agent" => Some(Self::ManagedAgent),
            "tool-persisted" => Some(Self::ToolPersisted),
            "tool-private" => Some(Self::ToolPrivate),
            _ => None,
        }
    }
}

/// Why a profile operation failed.
#[derive(Debug, thiserror::Error)]
pub enum ProfileError {
    /// No such profile, or not reachable by this caller (the two are indistinguishable on purpose).
    #[error("no such browser profile")]
    Unknown,
    /// The request is malformed or not allowed for this kind of profile.
    #[error("{0}")]
    Invalid(String),
    /// Another session or window owns the profile right now.
    #[error("that browser profile is already open in another session or window")]
    InUse,
    /// The store or the profile directory could not be read or written.
    #[error("the browser profile store failed: {0}")]
    Store(String),
}

/// Stored description of a durable profile. Never contains cookies or any page data.
#[derive(Debug, Clone, PartialEq)]
pub struct ProfileRecord {
    /// Opaque id.
    pub id: String,
    /// `ManagedAgent` or `ToolPersisted`.
    pub kind: ProfileKind,
    /// Human name (the account name for a managed profile).
    pub label: String,
    /// Directory relative to the profile root, chosen by the host.
    pub dir: String,
    /// Run without a window by default.
    pub headless: bool,
    /// Whether one session may override the mode (with the user's approval of the call).
    pub allow_mode_override: bool,
    /// Creation time.
    pub created_ms: u64,
    /// Principals that may use the profile through `browser_*`.
    pub grants: Vec<String>,
}

impl ProfileRecord {
    /// JSON for the owner UI: no filesystem path, no secrets.
    pub fn to_json(&self) -> Value {
        json!({
            "profileId": self.id,
            "kind": self.kind.as_str(),
            "label": self.label,
            "headless": self.headless,
            "allowModeOverride": self.allow_mode_override,
            "createdMs": self.created_ms,
            "grants": self.grants,
        })
    }

    fn from_json(v: &Value) -> Option<Self> {
        Some(Self {
            id: v.get("id")?.as_str()?.to_owned(),
            kind: ProfileKind::parse(v.get("kind")?.as_str()?)?,
            label: v.get("label")?.as_str()?.to_owned(),
            dir: v.get("dir")?.as_str()?.to_owned(),
            headless: v.get("headless").and_then(Value::as_bool).unwrap_or(false),
            allow_mode_override: v
                .get("allowModeOverride")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            created_ms: v.get("createdMs").and_then(Value::as_u64).unwrap_or(0),
            grants: v
                .get("grants")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|g| g.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default(),
        })
    }

    fn to_store(&self) -> Value {
        json!({
            "id": self.id, "kind": self.kind.as_str(), "label": self.label, "dir": self.dir,
            "headless": self.headless, "allowModeOverride": self.allow_mode_override,
            "createdMs": self.created_ms, "grants": self.grants,
        })
    }
}

/// The exclusive right to run a browser on one profile. Dropping it releases the claim and the file lock.
#[derive(Debug)]
pub struct ProfileLease {
    id: String,
    claims: Arc<Mutex<HashSet<String>>>,
    _file: File,
}

impl ProfileLease {
    /// The profile this lease covers.
    pub fn profile_id(&self) -> &str {
        &self.id
    }
}

impl Drop for ProfileLease {
    fn drop(&mut self) {
        self.claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.id);
    }
}

/// Owns the profile store and directories under one root.
#[derive(Debug, Clone)]
pub struct ProfileManager {
    root: PathBuf,
    claims: Arc<Mutex<HashSet<String>>>,
}

/// Longest label or principal accepted.
const MAX_NAME: usize = 120;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn fresh_id(prefix: &str) -> String {
    use std::hash::{BuildHasher, Hasher};
    let s = std::collections::hash_map::RandomState::new();
    let mut h = s.build_hasher();
    h.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    h.write_u32(std::process::id());
    let a = h.finish();
    let b = s.hash_one(a);
    format!("{prefix}_{a:016x}{b:016x}")
}

/// Label of the one shared `managed-agent` profile (its directory is `auth/<label>`).
pub const MANAGED_LABEL: &str = "managed-agents";

/// A plain name that is safe as a single path component (provider/account names).
pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 40
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn store_err(e: impl std::fmt::Display) -> ProfileError {
    ProfileError::Store(e.to_string())
}

fn valid_text(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_NAME && !s.chars().any(char::is_control)
}

impl ProfileManager {
    /// Manages the profiles under `root`. Nothing is created on disk until a profile is.
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            claims: Arc::default(),
        }
    }

    /// The profile root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn base(&self) -> PathBuf {
        self.root.join("profiles")
    }

    fn index_path(&self) -> PathBuf {
        self.base().join("index.json")
    }

    fn private_root(&self) -> PathBuf {
        self.base().join("private")
    }

    /// Runs `f` on the stored records under an exclusive cross-process lock and saves them when `f` changed anything.
    fn with_store<T>(
        &self,
        f: impl FnOnce(&mut Vec<ProfileRecord>) -> Result<T, ProfileError>,
    ) -> Result<T, ProfileError> {
        std::fs::create_dir_all(self.base()).map_err(store_err)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.base().join("index.lock"))
            .map_err(store_err)?;
        lock.lock().map_err(store_err)?;
        let mut records = self.read_records()?;
        let before = records.clone();
        let out = f(&mut records)?;
        if records != before {
            self.write_records(&records)?;
        }
        Ok(out)
    }

    fn read_records(&self) -> Result<Vec<ProfileRecord>, ProfileError> {
        let mut text = String::new();
        match File::open(self.index_path()) {
            Ok(mut f) => {
                f.read_to_string(&mut text).map_err(store_err)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(store_err(e)),
        }
        let v: Value = serde_json::from_str(&text).map_err(store_err)?;
        Ok(v.get("profiles")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(ProfileRecord::from_json).collect())
            .unwrap_or_default())
    }

    fn write_records(&self, records: &[ProfileRecord]) -> Result<(), ProfileError> {
        let body = serde_json::to_vec_pretty(
            &json!({"version": 1, "profiles": records.iter().map(ProfileRecord::to_store).collect::<Vec<_>>()}),
        )
        .map_err(store_err)?;
        let tmp = self.base().join("index.json.tmp");
        {
            let mut f = File::create(&tmp).map_err(store_err)?;
            f.write_all(&body).map_err(store_err)?;
            f.sync_all().map_err(store_err)?;
        }
        std::fs::rename(&tmp, self.index_path()).map_err(store_err)
    }

    /// Every durable profile, for the user's own views. Contains no paths.
    pub fn list_all(&self) -> Result<Vec<ProfileRecord>, ProfileError> {
        if !self.index_path().exists() {
            return Ok(Vec::new());
        }
        self.read_records()
    }

    /// The `tool-persisted` profiles `principal` may use. Managed-agent profiles are never listed here.
    pub fn list_for_principal(&self, principal: &str) -> Result<Vec<ProfileRecord>, ProfileError> {
        Ok(self
            .list_all()?
            .into_iter()
            .filter(|p| {
                p.kind == ProfileKind::ToolPersisted && p.grants.iter().any(|g| g == principal)
            })
            .collect())
    }

    /// One durable profile by id.
    pub fn get(&self, id: &str) -> Result<ProfileRecord, ProfileError> {
        self.list_all()?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or(ProfileError::Unknown)
    }

    /// Creates a `tool-persisted` profile (the user's action). Its mode defaults to headless: automation is the point.
    pub fn create_persisted(
        &self,
        label: &str,
        headless: bool,
    ) -> Result<ProfileRecord, ProfileError> {
        if !valid_text(label) {
            return Err(ProfileError::Invalid(
                "a profile name is 1-120 characters without control characters".to_owned(),
            ));
        }
        self.with_store(|records| {
            if records
                .iter()
                .any(|p| p.kind == ProfileKind::ToolPersisted && p.label == label)
            {
                return Err(ProfileError::Invalid(
                    "a profile with that name already exists".to_owned(),
                ));
            }
            let id = fresh_id("pp");
            let rec = ProfileRecord {
                dir: format!("profiles/persisted/{id}"),
                id,
                kind: ProfileKind::ToolPersisted,
                label: label.to_owned(),
                headless,
                allow_mode_override: false,
                created_ms: now_ms(),
                grants: Vec::new(),
            };
            records.push(rec.clone());
            Ok(rec)
        })
    }

    /// The one `managed-agent` profile every provider account signs in to, created on first use. There is no account
    /// pool, so the accounts share one browser and each agent works in its own tab.
    pub fn managed(&self) -> Result<ProfileRecord, ProfileError> {
        self.with_store(|records| {
            if let Some(p) = records
                .iter_mut()
                .find(|p| p.kind == ProfileKind::ManagedAgent && p.label == MANAGED_LABEL)
            {
                // Records written before provider profiles ran in the background say visible; nothing can change that mode.
                p.headless = true;
                return Ok(p.clone());
            }
            let rec = ProfileRecord {
                id: fresh_id("pm"),
                kind: ProfileKind::ManagedAgent,
                label: MANAGED_LABEL.to_owned(),
                dir: format!("auth/{MANAGED_LABEL}"),
                // A provider profile works in the background; a person's sign-in asks for a visible window by itself.
                headless: true,
                allow_mode_override: false,
                created_ms: now_ms(),
                grants: Vec::new(),
            };
            records.push(rec.clone());
            Ok(rec)
        })
    }

    /// The per-account `managed-agent` profiles of the time before the profile was shared (`auth/<account>`), which
    /// are not used any more.
    pub fn legacy_managed(&self) -> Result<Vec<ProfileRecord>, ProfileError> {
        Ok(self
            .list_all()?
            .into_iter()
            .filter(|p| p.kind == ProfileKind::ManagedAgent && p.label != MANAGED_LABEL)
            .collect())
    }

    /// Deletes a per-account profile of the time before the profile was shared, with its data. Refused while a
    /// browser owns it.
    pub fn delete_legacy(&self, id: &str) -> Result<(), ProfileError> {
        let rec = self.get(id)?;
        if rec.kind != ProfileKind::ManagedAgent || rec.label == MANAGED_LABEL {
            return Err(ProfileError::Invalid(
                "only a profile that is no longer used can be deleted".to_owned(),
            ));
        }
        let lease = self.acquire(&rec.id)?;
        remove_dir_sync(&self.dir_of(&rec)).map_err(store_err)?;
        self.with_store(|records| {
            records.retain(|p| p.id != rec.id);
            Ok(())
        })?;
        drop(lease);
        let _ = std::fs::remove_file(self.base().join("locks").join(format!("{}.lock", rec.id)));
        Ok(())
    }

    /// The directory of a durable profile, chosen by the host.
    pub fn dir_of(&self, rec: &ProfileRecord) -> PathBuf {
        let mut p = self.root.clone();
        for part in rec.dir.split('/') {
            p.push(part);
        }
        p
    }

    /// Resolves a profile `principal` may open with `browser_*`: a `tool-persisted` profile with a grant for it.
    pub fn authorize_tool(&self, id: &str, principal: &str) -> Result<ProfileRecord, ProfileError> {
        let rec = self.get(id)?;
        if rec.kind == ProfileKind::ToolPersisted && rec.grants.iter().any(|g| g == principal) {
            Ok(rec)
        } else {
            Err(ProfileError::Unknown)
        }
    }

    /// Lets `principal` use a `tool-persisted` profile.
    pub fn grant(&self, id: &str, principal: &str) -> Result<ProfileRecord, ProfileError> {
        if !valid_text(principal) {
            return Err(ProfileError::Invalid(
                "a principal is 1-120 characters without control characters".to_owned(),
            ));
        }
        self.with_store(|records| {
            let rec = records
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or(ProfileError::Unknown)?;
            if rec.kind != ProfileKind::ToolPersisted {
                return Err(ProfileError::Invalid(
                    "only a tool-persisted profile can be granted to a client".to_owned(),
                ));
            }
            if !rec.grants.iter().any(|g| g == principal) {
                rec.grants.push(principal.to_owned());
            }
            Ok(rec.clone())
        })
    }

    /// Removes a grant. The caller closes the sessions that used it.
    pub fn revoke(&self, id: &str, principal: &str) -> Result<ProfileRecord, ProfileError> {
        self.with_store(|records| {
            let rec = records
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or(ProfileError::Unknown)?;
            rec.grants.retain(|g| g != principal);
            Ok(rec.clone())
        })
    }

    /// Sets the default mode and whether one session may override it.
    pub fn set_mode(
        &self,
        id: &str,
        headless: Option<bool>,
        allow_override: Option<bool>,
    ) -> Result<ProfileRecord, ProfileError> {
        self.with_store(|records| {
            let rec = records
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or(ProfileError::Unknown)?;
            if let Some(h) = headless {
                rec.headless = h;
            }
            if let Some(o) = allow_override {
                rec.allow_mode_override = o;
            }
            Ok(rec.clone())
        })
    }

    /// Deletes a `tool-persisted` profile with its data. Refused while a browser owns it.
    pub fn delete_persisted(&self, id: &str) -> Result<(), ProfileError> {
        let rec = self.get(id)?;
        if rec.kind != ProfileKind::ToolPersisted {
            return Err(ProfileError::Invalid(
                "a managed-agent profile is removed by forgetting its account".to_owned(),
            ));
        }
        let lease = self.acquire(&rec.id)?;
        let dir = self.dir_of(&rec);
        remove_dir_sync(&dir).map_err(store_err)?;
        self.with_store(|records| {
            records.retain(|p| p.id != rec.id);
            Ok(())
        })?;
        drop(lease);
        let _ = std::fs::remove_file(self.base().join("locks").join(format!("{}.lock", rec.id)));
        Ok(())
    }

    /// Claims the right to run a browser on `id`: in this process, and across windows through a file lock the
    /// operating system releases when its holder dies.
    pub fn acquire(&self, id: &str) -> Result<ProfileLease, ProfileError> {
        let locks = self.base().join("locks");
        std::fs::create_dir_all(&locks).map_err(store_err)?;
        if !self
            .claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id.to_owned())
        {
            return Err(ProfileError::InUse);
        }
        let release = |claims: &Mutex<HashSet<String>>| {
            claims
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(id);
        };
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(locks.join(format!("{id}.lock")))
            .map_err(|e| {
                release(&self.claims);
                store_err(e)
            })?;
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                release(&self.claims);
                return Err(ProfileError::InUse);
            }
            Err(std::fs::TryLockError::Error(e)) => {
                release(&self.claims);
                return Err(store_err(e));
            }
        }
        // Diagnostic only: the lock itself, never this text, decides who owns the profile.
        let _ = file.set_len(0);
        let _ = writeln!(&file, "pid={}", std::process::id());
        Ok(ProfileLease {
            id: id.to_owned(),
            claims: self.claims.clone(),
            _file: file,
        })
    }

    /// Whether some process (this one or another window) owns the profile right now.
    pub fn is_open(&self, id: &str) -> bool {
        matches!(self.acquire(id), Err(ProfileError::InUse))
    }

    /// A fresh disposable profile for one session: the id, its directory and the lease that marks it live.
    pub fn new_private(&self) -> Result<(String, PathBuf, ProfileLease), ProfileError> {
        std::fs::create_dir_all(self.private_root()).map_err(store_err)?;
        let id = fresh_id("pt");
        let lease = self.acquire(&id)?;
        let dir = self.private_root().join(&id);
        std::fs::create_dir_all(&dir).map_err(store_err)?;
        Ok((id, dir, lease))
    }

    /// Removes every disposable profile that no live browser owns (crash recovery). Durable profiles are never touched.
    /// Returns how many were removed.
    pub fn sweep_private(&self) -> usize {
        let Ok(entries) = std::fs::read_dir(self.private_root()) else {
            return 0;
        };
        let mut removed = 0;
        for entry in entries.flatten() {
            let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !id.starts_with("pt_") {
                continue;
            }
            // A held lock means a live session (this or another window) still uses the directory.
            let Ok(lease) = self.acquire(&id) else {
                continue;
            };
            if remove_dir_sync(&entry.path()).is_ok() {
                removed += 1;
            }
            drop(lease);
            let _ = std::fs::remove_file(self.base().join("locks").join(format!("{id}.lock")));
        }
        removed
    }
}

/// Removes a directory tree, retrying briefly because Windows keeps files locked for a moment after a process exits.
fn remove_dir_sync(dir: &Path) -> std::io::Result<()> {
    let mut last = Ok(());
    for _ in 0..20 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => last = Err(e),
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    last
}

/// Whether a session may run headless or headed, given what was asked.
///
/// `login` is a person signing in by hand: always a visible window. `host_headless` is a host with no display (tests,
/// servers): it forces headless and refuses a login. A per-session `requested` mode needs a profile that allows it.
pub fn effective_headless(
    default: bool,
    allow_override: bool,
    requested: Option<bool>,
    login: bool,
    host_headless: bool,
) -> Result<bool, ProfileError> {
    if login {
        if host_headless {
            return Err(ProfileError::Invalid(
                "this host has no display, so a visible sign-in window cannot be opened".to_owned(),
            ));
        }
        return Ok(false);
    }
    let wanted = match requested {
        Some(r) if r == default => r,
        Some(r) if allow_override => r,
        Some(_) => {
            return Err(ProfileError::Invalid(
                "this profile does not allow a per-session headless or headed override".to_owned(),
            ));
        }
        None => default,
    };
    Ok(wanted || host_headless)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("cm-prof-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn a_provider_profile_runs_in_the_background_and_a_record_that_says_visible_is_corrected() {
        let r = root("managed-mode");
        let pm = ProfileManager::new(r.clone());
        assert!(pm.managed().unwrap().headless);
        // A record written before provider profiles ran in the background.
        let index = r.join("profiles").join("index.json");
        let text = std::fs::read_to_string(&index).unwrap();
        assert!(
            text.contains("\"headless\":true") || text.contains("\"headless\": true"),
            "{text}"
        );
        std::fs::write(
            &index,
            text.replace("\"headless\":true", "\"headless\":false")
                .replace("\"headless\": true", "\"headless\": false"),
        )
        .unwrap();
        assert!(pm.managed().unwrap().headless);
        // A person's sign-in still gets a visible window: it does not look at the profile's mode.
        assert!(!effective_headless(true, false, None, true, false).unwrap());
    }

    #[test]
    fn kinds_stay_apart_and_grants_gate_tool_access() {
        let r = root("kinds");
        let pm = ProfileManager::new(r.clone());
        let managed = pm.managed().unwrap();
        let persisted = pm.create_persisted("work", true).unwrap();
        assert_eq!(pm.dir_of(&managed), r.join("auth").join("managed-agents"));
        assert!(
            pm.dir_of(&persisted)
                .starts_with(r.join("profiles").join("persisted"))
        );
        // No grant yet: the persisted profile is invisible and unusable for the client.
        assert!(pm.list_for_principal("client-a").unwrap().is_empty());
        assert!(matches!(
            pm.authorize_tool(&persisted.id, "client-a"),
            Err(ProfileError::Unknown)
        ));
        pm.grant(&persisted.id, "client-a").unwrap();
        assert_eq!(pm.list_for_principal("client-a").unwrap().len(), 1);
        assert!(pm.authorize_tool(&persisted.id, "client-a").is_ok());
        assert!(matches!(
            pm.authorize_tool(&persisted.id, "client-b"),
            Err(ProfileError::Unknown)
        ));
        // A managed-agent id is not addressable by a tool, granted or not, and cannot be granted.
        assert!(matches!(
            pm.authorize_tool(&managed.id, "client-a"),
            Err(ProfileError::Unknown)
        ));
        assert!(matches!(
            pm.grant(&managed.id, "client-a"),
            Err(ProfileError::Invalid(_))
        ));
        assert!(
            pm.list_for_principal("client-a")
                .unwrap()
                .iter()
                .all(|p| p.kind == ProfileKind::ToolPersisted)
        );
        pm.revoke(&persisted.id, "client-a").unwrap();
        assert!(matches!(
            pm.authorize_tool(&persisted.id, "client-a"),
            Err(ProfileError::Unknown)
        ));
        // `managed` is idempotent.
        assert_eq!(pm.managed().unwrap().id, managed.id);
        let _ = std::fs::remove_dir_all(r);
    }

    #[test]
    fn a_profile_of_the_old_per_account_layout_is_listed_and_deleted_but_the_shared_one_is_not() {
        let r = root("legacy");
        let pm = ProfileManager::new(r.clone());
        let shared = pm.managed().unwrap();
        // What an earlier version stored: one record and one directory per account.
        let dir = r.join("auth").join("chatgpt-web");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("cookies.sqlite"), b"x").unwrap();
        let index = r.join("profiles").join("index.json");
        let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&index).unwrap()).unwrap();
        v["profiles"].as_array_mut().unwrap().push(json!({
            "id": "pm_old", "kind": "managed-agent", "label": "chatgpt-web", "dir": "auth/chatgpt-web",
            "headless": true, "allowModeOverride": false, "createdMs": 1, "grants": [],
        }));
        std::fs::write(&index, v.to_string()).unwrap();
        let legacy = pm.legacy_managed().unwrap();
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].id, "pm_old");
        assert!(
            pm.delete_legacy(&shared.id).is_err(),
            "the shared profile stays"
        );
        let lease = pm.acquire("pm_old").unwrap();
        assert!(matches!(
            pm.delete_legacy("pm_old"),
            Err(ProfileError::InUse)
        ));
        drop(lease);
        pm.delete_legacy("pm_old").unwrap();
        assert!(!dir.exists());
        assert!(pm.legacy_managed().unwrap().is_empty());
        assert_eq!(pm.managed().unwrap().id, shared.id);
        let _ = std::fs::remove_dir_all(r);
    }

    #[test]
    fn one_owner_per_profile_and_the_lock_follows_the_lease() {
        let r = root("lock");
        let pm = ProfileManager::new(r.clone());
        let p = pm.create_persisted("a", true).unwrap();
        let lease = pm.acquire(&p.id).unwrap();
        assert!(matches!(pm.acquire(&p.id), Err(ProfileError::InUse)));
        // A second manager over the same root stands for another window: the file lock refuses it too.
        let other = ProfileManager::new(r.clone());
        assert!(matches!(other.acquire(&p.id), Err(ProfileError::InUse)));
        assert!(other.is_open(&p.id));
        assert!(matches!(
            pm.delete_persisted(&p.id),
            Err(ProfileError::InUse)
        ));
        drop(lease);
        assert!(!other.is_open(&p.id));
        drop(other.acquire(&p.id).unwrap());
        pm.delete_persisted(&p.id).unwrap();
        assert!(matches!(pm.get(&p.id), Err(ProfileError::Unknown)));
        let _ = std::fs::remove_dir_all(r);
    }

    #[test]
    fn sweep_removes_orphaned_private_profiles_only() {
        let r = root("sweep");
        let pm = ProfileManager::new(r.clone());
        let persisted = pm.create_persisted("keep", true).unwrap();
        let kept_dir = pm.dir_of(&persisted);
        std::fs::create_dir_all(&kept_dir).unwrap();
        std::fs::write(kept_dir.join("cookies.sqlite"), b"x").unwrap();
        let (_live_id, live_dir, live) = pm.new_private().unwrap();
        let (dead_id, dead_dir, dead) = pm.new_private().unwrap();
        std::fs::write(dead_dir.join("x"), b"x").unwrap();
        // The crash: the lease (lock) is gone, the directory stays.
        drop(dead);
        assert!(dead_dir.exists());
        // Another window starts: it removes the orphan and leaves the live session and durable data.
        let other = ProfileManager::new(r.clone());
        assert_eq!(other.sweep_private(), 1);
        assert!(!dead_dir.exists(), "{dead_id}");
        assert!(live_dir.exists());
        assert!(kept_dir.join("cookies.sqlite").exists());
        drop(live);
        assert_eq!(other.sweep_private(), 1);
        assert!(kept_dir.join("cookies.sqlite").exists());
        let _ = std::fs::remove_dir_all(r);
    }

    #[test]
    fn mode_rules() {
        // Defaults and overrides.
        assert!(effective_headless(true, false, None, false, false).unwrap());
        assert!(!effective_headless(false, false, None, false, false).unwrap());
        assert!(effective_headless(true, false, Some(false), false, false).is_err());
        assert!(!effective_headless(true, true, Some(false), false, false).unwrap());
        // A manual login is always visible, and impossible on a host without a display.
        assert!(!effective_headless(true, false, None, true, false).unwrap());
        assert!(effective_headless(true, false, None, true, true).is_err());
        // A display-less host forces headless.
        assert!(effective_headless(false, true, Some(false), false, true).unwrap());
    }

    #[test]
    fn the_store_survives_a_new_manager_and_rejects_bad_names() {
        let r = root("store");
        let pm = ProfileManager::new(r.clone());
        let p = pm.create_persisted("work", false).unwrap();
        pm.grant(&p.id, "c1").unwrap();
        pm.set_mode(&p.id, Some(true), Some(true)).unwrap();
        let again = ProfileManager::new(r.clone()).get(&p.id).unwrap();
        assert_eq!(again.grants, vec!["c1".to_owned()]);
        assert!(again.headless && again.allow_mode_override);
        assert!(
            pm.create_persisted("work", true).is_err(),
            "duplicate label"
        );
        assert!(pm.create_persisted("", true).is_err());
        let _ = std::fs::remove_dir_all(r);
    }
}
