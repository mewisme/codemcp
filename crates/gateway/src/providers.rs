//! Provider registry, non-secret authentication records and the user-led sign-in flow.
//!
//! What this module does NOT do: it never types a credential, never reads cookies or tokens, never calls a provider
//! endpoint, and never opens a browser to refresh a status. The person signs in by hand in a tab CodeMCP opened; while
//! that tab is open and the person presses Verify, one fixed read-only script reports four booleans about the page
//! (composer present, login controls present, challenge page, host). Closing the tab keeps the profile but ages the
//! verification: after the TTL the status is `unknown_stale`, never silently `connected`.

use codemcp_browser::{AdapterId, BrowserError, Manager, OpenSpec};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Principal that owns login contexts: the person at the editor, not an MCP caller (`~` cannot appear in a caller id).
pub const USER_OWNER: &str = "~editor-user";

/// How long a verification stays "recent" once no tab is open to renew it.
pub const DEFAULT_TTL_MS: u64 = 12 * 60 * 60 * 1000;

/// What a provider may be used for. `blocked_by_terms` outranks every test result.
#[derive(Debug, Clone, Copy)]
pub struct ProviderDef {
    /// Stable id (also the persistent profile name).
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// The only origin automated observation may read from.
    pub origin: &'static str,
    /// Where the sign-in tab starts.
    pub login_url: &'static str,
    /// Highest grade the reviewed terms allow for unattended use.
    pub unattended_grade: &'static str,
    /// Grade of what the extension actually offers.
    pub grade: &'static str,
    /// Date the terms were read.
    pub terms_reviewed: &'static str,
    /// The terms document read.
    pub terms_source: &'static str,
    /// Privacy mode CodeMCP asks for before anything is sent.
    pub privacy_mode: &'static str,
}

/// The two providers. Claude Chat is NOT Claude Code on the web.
pub const PROVIDERS: [ProviderDef; 2] = [
    ProviderDef {
        id: "chatgpt-web",
        name: "ChatGPT Web",
        origin: "https://chatgpt.com",
        login_url: "https://chatgpt.com/",
        unattended_grade: "blocked_by_terms",
        grade: "interactive_chat",
        terms_reviewed: "2026-12-09",
        terms_source: "OpenAI Terms of Use, effective 2026-01-01",
        privacy_mode: "temporary-chat-unpersonalized",
    },
    ProviderDef {
        id: "claude-chat",
        name: "Claude Chat",
        origin: "https://claude.ai",
        login_url: "https://claude.ai/login",
        unattended_grade: "blocked_by_terms",
        grade: "interactive_chat",
        terms_reviewed: "2026-12-09",
        terms_source: "Anthropic Consumer Terms, effective 2025-10-08",
        privacy_mode: "incognito-chat",
    },
];

/// Looks a provider up by id.
pub fn provider(id: &str) -> Option<&'static ProviderDef> {
    PROVIDERS.iter().find(|p| p.id == id)
}

/// Authentication status of a provider profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// Never signed in through CodeMCP, or disconnected.
    NotConnected,
    /// A sign-in tab is (or was just) open.
    LoginInProgress,
    /// Verifying right now.
    Verifying,
    /// An authenticated page was seen recently.
    ConnectedVerified,
    /// Verified once, but not recently and no tab is open to renew it.
    UnknownStale,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::NotConnected => "not_connected",
            Self::LoginInProgress => "login_in_progress",
            Self::Verifying => "verifying",
            Self::ConnectedVerified => "connected_verified",
            Self::UnknownStale => "unknown_stale",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "login_in_progress" => Self::LoginInProgress,
            "verifying" => Self::Verifying,
            "connected_verified" => Self::ConnectedVerified,
            "unknown_stale" => Self::UnknownStale,
            _ => Self::NotConnected,
        }
    }
}

/// Non-secret metadata of one provider profile. No cookie, token, password or page text is ever stored.
#[derive(Debug, Clone)]
pub struct AuthRecord {
    /// Provider id.
    pub provider: String,
    /// Backend the profile lives in (`integrated` or `external`).
    pub adapter: Option<String>,
    /// Opaque reference of the profile (a directory name for the installed browser, `editor` for the Integrated Browser).
    pub profile_ref: Option<String>,
    /// Stored status (the effective status also depends on the TTL and on whether a tab is open).
    pub status: Status,
    /// When an authenticated page was last seen.
    pub last_verified_at: Option<u64>,
    /// How (`in-context-ui`).
    pub verification_method: Option<String>,
    /// Latest problem code.
    pub last_error_code: Option<String>,
    /// Last update.
    pub updated_at: u64,
}

impl AuthRecord {
    fn new(provider: &str, now: u64) -> Self {
        Self {
            provider: provider.to_owned(),
            adapter: None,
            profile_ref: None,
            status: Status::NotConnected,
            last_verified_at: None,
            verification_method: None,
            last_error_code: None,
            updated_at: now,
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "provider": self.provider, "adapter": self.adapter, "profileRef": self.profile_ref, "status": self.status.as_str(),
            "lastVerifiedAt": self.last_verified_at, "verificationMethod": self.verification_method,
            "lastErrorCode": self.last_error_code, "updatedAt": self.updated_at, "profileOwner": "local-user",
        })
    }

    fn from_json(v: &Value) -> Option<Self> {
        let provider = v["provider"].as_str()?.to_owned();
        super::providers::provider(&provider)?;
        let s = |k: &str| v[k].as_str().map(str::to_owned);
        Some(Self {
            provider,
            adapter: s("adapter"),
            profile_ref: s("profileRef"),
            status: Status::parse(v["status"].as_str().unwrap_or("")),
            last_verified_at: v["lastVerifiedAt"].as_u64(),
            verification_method: s("verificationMethod"),
            last_error_code: s("lastErrorCode"),
            updated_at: v["updatedAt"].as_u64().unwrap_or(0),
        })
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// Failures of the sign-in flow, in words for the person at the editor.
#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    /// Unknown provider id.
    #[error("unknown provider")]
    Unknown,
    /// Nothing may be done in this state (no tab, headless browser ...).
    #[error("{0}")]
    NeedsUser(String),
    /// The browser layer refused or failed.
    #[error("{0}")]
    Browser(BrowserError),
    /// The record could not be saved.
    #[error("the sign-in record could not be saved")]
    Store,
}

/// Evidence read from the page by the fixed script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    /// A message composer is on the page.
    pub composer: bool,
    /// Login or sign-up controls are on the page.
    pub login: bool,
    /// A bot-check or challenge page is showing.
    pub challenge: bool,
    /// The page is on the provider's own host.
    pub on_provider_host: bool,
}

impl Evidence {
    /// Positive evidence of an authenticated UI: the composer is there, no login controls, no challenge, right host.
    /// Anything else is NOT evidence of being signed in (and not evidence of being signed out either).
    pub fn authenticated(&self) -> bool {
        self.composer && !self.login && !self.challenge && self.on_provider_host
    }

    fn reason(&self) -> &'static str {
        if !self.on_provider_host {
            "off_provider_host"
        } else if self.challenge {
            "challenge"
        } else if self.login {
            "login_screen"
        } else {
            "no_composer"
        }
    }
}

/// Read-only: four booleans, nothing else leaves the page.
const CHATGPT_SCRIPT: &str = r#"(() => {
  const q = (s) => !!document.querySelector(s);
  const composer = q('#prompt-textarea') || q('[data-testid="composer"]') || q('textarea[placeholder*="Message"]');
  const login = q('[data-testid="login-button"]') || q('a[href*="/auth/login"]') || Array.from(document.querySelectorAll('button,a')).some((e) => /^(log in|sign up for free|continue with)/i.test((e.innerText || '').trim()));
  const challenge = /just a moment|verify you are human|attention required/i.test(document.title) || q('#challenge-form') || q('iframe[src*="challenges"]');
  return JSON.stringify({ composer: !!composer, login: !!login, challenge: !!challenge, host: location.host });
})()"#;

const CLAUDE_SCRIPT: &str = r#"(() => {
  const q = (s) => !!document.querySelector(s);
  const composer = q('[data-testid="chat-input"]') || q('div.ProseMirror[contenteditable="true"]') || q('#prompt-textarea');
  const login = q('a[href*="/login"]') || q('[data-testid="login-with-google"]') || Array.from(document.querySelectorAll('button,a')).some((e) => /^(continue with|log in|sign up)/i.test((e.innerText || '').trim()));
  const challenge = /just a moment|verify you are human|attention required/i.test(document.title) || q('#challenge-form') || q('iframe[src*="challenges"]');
  return JSON.stringify({ composer: !!composer, login: !!login, challenge: !!challenge, host: location.host });
})()"#;

fn script_for(id: &str) -> Option<&'static str> {
    match id {
        "chatgpt-web" => Some(CHATGPT_SCRIPT),
        "claude-chat" => Some(CLAUDE_SCRIPT),
        _ => None,
    }
}

fn host_of(origin: &str) -> &str {
    origin.split_once("://").map_or(origin, |(_, r)| r)
}

/// The providers' records and the operations on them.
pub struct Providers {
    path: PathBuf,
    records: Mutex<BTreeMap<String, AuthRecord>>,
    /// Login sessions this process opened (never persisted: a restart has no open tabs).
    logins: Mutex<HashMap<String, String>>,
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    ttl_ms: u64,
    verify_in_context: AtomicBool,
    /// Test-only origin overrides (a local mock page); empty in production.
    overrides: HashMap<String, (String, String)>,
}

impl Providers {
    /// Opens (or creates) the record file. A corrupt file is ignored, never fatal and never trusted.
    pub fn open(path: PathBuf, ttl_ms: u64, overrides: HashMap<String, (String, String)>) -> Self {
        let mut records = BTreeMap::new();
        if let Ok(text) = std::fs::read_to_string(&path)
            && let Ok(v) = serde_json::from_str::<Value>(&text)
        {
            for r in v["records"].as_array().into_iter().flatten() {
                if let Some(rec) = AuthRecord::from_json(r) {
                    records.insert(rec.provider.clone(), rec);
                }
            }
        }
        Self {
            path,
            records: Mutex::new(records),
            logins: Mutex::default(),
            gates: Mutex::default(),
            ttl_ms,
            verify_in_context: AtomicBool::new(true),
            overrides,
        }
    }

    /// Whether Verify may read the page (the owner can turn the observation off entirely).
    pub fn set_verify_in_context(&self, on: bool) {
        self.verify_in_context.store(on, Ordering::SeqCst);
    }

    fn origin(&self, p: &ProviderDef) -> String {
        self.overrides
            .get(p.id)
            .map_or_else(|| p.origin.to_owned(), |o| o.0.clone())
    }

    fn login_url(&self, p: &ProviderDef) -> String {
        self.overrides
            .get(p.id)
            .map_or_else(|| p.login_url.to_owned(), |o| o.1.clone())
    }

    fn gate(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut g = self
            .gates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        g.entry(id.to_owned()).or_default().clone()
    }

    fn save(&self) -> Result<(), ProviderError> {
        let recs: Vec<Value> = self
            .records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .map(AuthRecord::to_json)
            .collect();
        let text = serde_json::to_string_pretty(&json!({"records": recs}))
            .map_err(|_| ProviderError::Store)?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, text).map_err(|_| ProviderError::Store)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &self.path).map_err(|_| ProviderError::Store)
    }

    fn update<F: FnOnce(&mut AuthRecord)>(
        &self,
        id: &str,
        f: F,
    ) -> Result<AuthRecord, ProviderError> {
        let now = now_ms();
        let rec = {
            let mut m = self
                .records
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let r = m
                .entry(id.to_owned())
                .or_insert_with(|| AuthRecord::new(id, now));
            f(r);
            r.updated_at = now;
            r.clone()
        };
        self.save()?;
        Ok(rec)
    }

    fn record(&self, id: &str) -> AuthRecord {
        self.records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()
            .unwrap_or_else(|| AuthRecord::new(id, 0))
    }

    /// The status to SHOW: a verification older than the TTL with no open tab to renew it is stale, never connected.
    fn effective(&self, rec: &AuthRecord, tab_open: bool, now: u64) -> Status {
        match rec.status {
            Status::ConnectedVerified
                if !tab_open
                    && rec
                        .last_verified_at
                        .is_none_or(|t| now.saturating_sub(t) > self.ttl_ms) =>
            {
                Status::UnknownStale
            }
            s => s,
        }
    }

    /// Drops login tabs the person closed and settles their records.
    async fn sweep(&self, m: &Manager) {
        for gone in m.reap_dead().await {
            let provider = {
                let mut l = self
                    .logins
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let key = l.iter().find(|(_, v)| **v == gone).map(|(k, _)| k.clone());
                if let Some(k) = &key {
                    l.remove(k);
                }
                key
            };
            if let Some(p) = provider {
                let _ = self.update(&p, |r| {
                    if r.status == Status::LoginInProgress || r.status == Status::Verifying {
                        r.status = if r.last_verified_at.is_some() {
                            Status::ConnectedVerified
                        } else {
                            Status::NotConnected
                        };
                    }
                });
            }
        }
    }

    fn login_session(&self, m: &Manager, id: &str) -> Option<String> {
        let s = self
            .logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()?;
        m.is_alive(&s).then_some(s)
    }

    fn describe(&self, m: &Manager, p: &ProviderDef, now: u64) -> Value {
        let rec = self.record(p.id);
        let tab = self.login_session(m, p.id).is_some();
        let mut v = rec.to_json();
        v["status"] = json!(self.effective(&rec, tab, now).as_str());
        v["storedStatus"] = json!(rec.status.as_str());
        v["name"] = json!(p.name);
        v["id"] = json!(p.id);
        v["origin"] = json!(self.origin(p));
        v["grade"] = json!(p.grade);
        v["unattendedGrade"] = json!(p.unattended_grade);
        v["termsReviewed"] = json!(p.terms_reviewed);
        v["termsSource"] = json!(p.terms_source);
        v["privacyMode"] = json!(p.privacy_mode);
        v["loginTabOpen"] = json!(tab);
        v["ttlMs"] = json!(self.ttl_ms);
        v
    }

    /// Every provider with its effective status. Never opens a browser.
    pub async fn list(&self, m: &Manager) -> Value {
        self.sweep(m).await;
        let now = now_ms();
        json!({"providers": PROVIDERS.iter().map(|p| self.describe(m, p, now)).collect::<Vec<_>>()})
    }

    /// Opens (or reuses) the person's sign-in tab for a provider. The person authenticates by hand.
    pub async fn login(&self, m: &Manager, window: &str, id: &str) -> Result<Value, ProviderError> {
        let p = provider(id).ok_or(ProviderError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        self.sweep(m).await;
        if self.login_session(m, id).is_some() {
            return Ok(self.describe(m, p, now_ms()));
        }
        let settings = m.settings();
        let adapter = settings.backend;
        // The mock-origin test mode (never set outside tests) runs without a window.
        if adapter == AdapterId::External && settings.headless && self.overrides.is_empty() {
            return Err(ProviderError::NeedsUser(
                "the installed browser is set to run without a window; signing in needs a visible window".to_owned(),
            ));
        }
        let url = self.login_url(p);
        let session = m
            .open(OpenSpec {
                owner: USER_OWNER,
                workspace: "",
                generation: None,
                window_id: window,
                adapter,
                provider: Some(p.id),
                // Provider profiles are kept per provider and never shared; the Integrated Browser's storage belongs to the editor.
                auth_profile: (adapter == AdapterId::External).then_some(p.id),
                task_id: None,
                allowed_origins: None,
                url: Some(&url),
            })
            .await
            .map_err(ProviderError::Browser)?;
        self.logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id.to_owned(), session.id);
        self.update(id, |r| {
            r.adapter = Some(adapter.as_str().to_owned());
            r.profile_ref = Some(if adapter == AdapterId::External {
                p.id.to_owned()
            } else {
                "editor".to_owned()
            });
            r.status = Status::LoginInProgress;
            r.last_error_code = None;
        })?;
        Ok(self.describe(m, p, now_ms()))
    }

    /// Reads whether an authenticated page is showing in the OPEN sign-in tab. Without a tab nothing is opened.
    pub async fn verify(&self, m: &Manager, id: &str) -> Result<Value, ProviderError> {
        let p = provider(id).ok_or(ProviderError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        self.verify_locked(m, p).await
    }

    async fn verify_locked(&self, m: &Manager, p: &ProviderDef) -> Result<Value, ProviderError> {
        self.sweep(m).await;
        if !self.verify_in_context.load(Ordering::SeqCst) {
            return Err(ProviderError::NeedsUser(
                "reading the page to verify the sign-in is turned off in Settings".to_owned(),
            ));
        }
        let Some(session) = self.login_session(m, p.id) else {
            let _ = self.update(p.id, |r| {
                r.last_error_code = Some("no_login_tab".to_owned())
            });
            return Err(ProviderError::NeedsUser(
                "there is no sign-in tab open. Use Sign in to open one; CodeMCP never opens a browser just to check".to_owned(),
            ));
        };
        let script = script_for(p.id).ok_or(ProviderError::Unknown)?;
        let before = self.record(p.id).status;
        self.update(p.id, |r| r.status = Status::Verifying)?;
        let seen = m.observe(USER_OWNER, None, &session, script).await;
        let value = match seen {
            Ok(v) => v,
            Err(e) => {
                let _ = self.update(p.id, |r| {
                    r.status = before;
                    r.last_error_code = Some(e.kind().to_owned());
                });
                return Err(ProviderError::Browser(e));
            }
        };
        let ev = Evidence {
            composer: value["composer"].as_bool() == Some(true),
            login: value["login"].as_bool() == Some(true),
            challenge: value["challenge"].as_bool() == Some(true),
            on_provider_host: value["host"].as_str() == Some(host_of(&self.origin(p))),
        };
        let now = now_ms();
        self.update(p.id, |r| {
            if ev.authenticated() {
                r.status = Status::ConnectedVerified;
                r.last_verified_at = Some(now);
                r.verification_method = Some("in-context-ui".to_owned());
                r.last_error_code = None;
            } else {
                // Not seeing the composer is not proof of being signed out: stay in progress and say what was seen.
                r.status = Status::LoginInProgress;
                r.last_error_code = Some(ev.reason().to_owned());
            }
        })?;
        Ok(self.describe(m, p, now))
    }

    /// "Done": verify while the tab is still open, then close it. The profile stays.
    pub async fn finish(&self, m: &Manager, id: &str) -> Result<Value, ProviderError> {
        let p = provider(id).ok_or(ProviderError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        let verified = self.verify_locked(m, p).await;
        let session = self
            .logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id);
        if let Some(s) = session {
            m.close(USER_OWNER, &s).await;
        }
        self.update(id, |r| {
            if r.status == Status::LoginInProgress || r.status == Status::Verifying {
                r.status = if r.last_verified_at.is_some() {
                    Status::ConnectedVerified
                } else {
                    Status::NotConnected
                };
            }
        })?;
        verified.map(|_| self.describe(m, p, now_ms()))
    }

    /// Ends every CodeMCP use of the provider (tabs, chat sessions) and forgets the verification. The profile and the
    /// website's own sign-in are untouched.
    pub async fn disconnect(&self, m: &Manager, id: &str) -> Result<Value, ProviderError> {
        let p = provider(id).ok_or(ProviderError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        m.close_provider(p.id).await;
        self.logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id);
        self.update(id, |r| {
            r.status = Status::NotConnected;
            r.last_verified_at = None;
            r.verification_method = None;
            r.last_error_code = None;
        })?;
        Ok(self.describe(m, p, now_ms()))
    }

    /// Disconnects and deletes the profile CodeMCP owns for the installed browser. The Integrated Browser's storage
    /// belongs to the editor and is not deleted here.
    pub async fn forget(
        &self,
        m: &Manager,
        profile_root: &std::path::Path,
        id: &str,
    ) -> Result<Value, ProviderError> {
        let p = provider(id).ok_or(ProviderError::Unknown)?;
        self.disconnect(m, id).await?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        let dir = profile_root.join("auth").join(p.id);
        let deleted = dir.exists();
        if deleted {
            for _ in 0..20 {
                if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
        }
        self.update(id, |r| {
            r.adapter = None;
            r.profile_ref = None;
        })?;
        let mut v = self.describe(m, p, now_ms());
        v["profileDeleted"] = json!(deleted && !dir.exists());
        v["integratedStorageNote"] = json!(
            "The Integrated Browser's data belongs to the editor; sign out on the website or clear browser data in the editor to remove it."
        );
        Ok(v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cm-providers-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn evidence_needs_every_positive_sign_and_no_negative_one() {
        let ok = Evidence {
            composer: true,
            login: false,
            challenge: false,
            on_provider_host: true,
        };
        assert!(ok.authenticated());
        for e in [
            Evidence {
                composer: false,
                ..ok.clone()
            },
            Evidence {
                login: true,
                ..ok.clone()
            },
            Evidence {
                challenge: true,
                ..ok.clone()
            },
            Evidence {
                on_provider_host: false,
                ..ok.clone()
            },
        ] {
            assert!(!e.authenticated());
        }
    }

    #[test]
    fn a_verification_ages_into_unknown_never_into_connected() {
        let p = Providers::open(dir("ttl").join("providers.json"), 1000, HashMap::new());
        let mut r = AuthRecord::new("chatgpt-web", 0);
        r.status = Status::ConnectedVerified;
        r.last_verified_at = Some(10_000);
        assert_eq!(p.effective(&r, false, 10_500), Status::ConnectedVerified);
        assert_eq!(p.effective(&r, false, 11_001), Status::UnknownStale);
        assert_eq!(
            p.effective(&r, true, 99_999),
            Status::ConnectedVerified,
            "an open tab can renew it"
        );
        r.status = Status::NotConnected;
        assert_eq!(p.effective(&r, false, 99_999), Status::NotConnected);
        r.status = Status::ConnectedVerified;
        r.last_verified_at = None;
        assert_eq!(
            p.effective(&r, false, 5),
            Status::UnknownStale,
            "a connected record with no proof is stale"
        );
    }

    #[test]
    fn records_persist_without_secrets_and_ignore_garbage() {
        let d = dir("store");
        let path = d.join("providers.json");
        let p = Providers::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        p.update("claude-chat", |r| {
            r.status = Status::ConnectedVerified;
            r.last_verified_at = Some(42);
            r.verification_method = Some("in-context-ui".to_owned());
            r.adapter = Some("external".to_owned());
            r.profile_ref = Some("claude-chat".to_owned());
        })
        .unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        for forbidden in ["cookie", "token", "password", "Bearer", "html"] {
            assert!(
                !text.to_lowercase().contains(&forbidden.to_lowercase()),
                "{forbidden}"
            );
        }
        let again = Providers::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        assert_eq!(
            again.record("claude-chat").status,
            Status::ConnectedVerified
        );
        assert_eq!(again.record("claude-chat").last_verified_at, Some(42));
        assert_eq!(again.record("chatgpt-web").status, Status::NotConnected);
        std::fs::write(&path, "{ not json").unwrap();
        let broken = Providers::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        assert_eq!(
            broken.record("claude-chat").status,
            Status::NotConnected,
            "a corrupt file is never trusted"
        );
        std::fs::write(
            &path,
            r#"{"records":[{"provider":"not-a-provider","status":"connected_verified"}]}"#,
        )
        .unwrap();
        assert_eq!(
            Providers::open(path, DEFAULT_TTL_MS, HashMap::new())
                .records
                .lock()
                .unwrap()
                .len(),
            0
        );
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn the_registry_names_both_providers_with_their_terms_verdict() {
        assert_eq!(PROVIDERS.len(), 2);
        for p in &PROVIDERS {
            assert!(p.origin.starts_with("https://"));
            assert_eq!(p.unattended_grade, "blocked_by_terms", "{}", p.id);
            assert!(p.terms_reviewed.starts_with("2026-"));
            assert!(p.id.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'));
        }
        assert!(
            provider("claude-code-web").is_none(),
            "Claude Chat is not Claude Code on the web"
        );
        assert_eq!(provider("claude-chat").unwrap().origin, "https://claude.ai");
    }
}
