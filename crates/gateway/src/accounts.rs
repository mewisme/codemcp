//! Account registry, non-secret authentication records and the user-led sign-in flow.
//!
//! An account is the sign-in of one web backend (`chatgpt-web`, `gemini-web`); its id is the backend id.
//! What this module does NOT do: it never types a credential, never reads cookies or tokens, never calls a provider
//! endpoint, and never opens a browser to refresh a status. The person signs in by hand in a tab CodeMCP opened; while
//! that tab is open and the person presses Verify, the site adapter's own read-only sign-in script (the same one the
//! managed backend uses, so there is one definition of "signed in" per site) and its challenge probe report a few
//! booleans about the page. Closing the tab keeps the profile but ages the verification: after the TTL the status is
//! `unknown_stale`, never silently `connected`.

mod auto;
mod migrate;

pub use auto::{
    CredentialBroker, CredentialError, Credentials, FlowOutcome, FormFlow, LoginFlow, Secret,
    UserAction, WindowBroker, unsupported_reason,
};

use codemcp_browser::{BrowserError, Manager, OpenExtras, OpenSpec, ProfileChoice, SessionInfo};
use codemcp_web_agent::sites::{chatgpt::ChatGpt, gemini::Gemini};
use codemcp_web_agent::{AuthEvidence, ChallengeProbe, SessionTab, SiteAdapter, eval_json};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Bound of one sign-in script.
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(15);

/// Principal that owns login contexts: the person at the editor, not an MCP caller (`~` cannot appear in a caller id).
pub const USER_OWNER: &str = "~editor-user";

/// How long a verification stays "recent" once no tab is open to renew it.
pub const DEFAULT_TTL_MS: u64 = 12 * 60 * 60 * 1000;

/// What an account may be used for. `blocked_by_terms` outranks every test result.
#[derive(Debug, Clone, Copy)]
pub struct AccountDef {
    /// Stable id.
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// The only origin automated observation may read from.
    pub origin: &'static str,
    /// Where the sign-in tab starts.
    pub login_url: &'static str,
    /// Cookie domains (and their subdomains) that hold the sign-in inside the shared browser profile; forgetting the
    /// account removes exactly these.
    pub cookie_domains: &'static [&'static str],
    /// Highest grade the reviewed terms allow for unattended use.
    pub unattended_grade: &'static str,
    /// Grade of what the extension actually offers.
    pub grade: &'static str,
    /// Date the terms were read.
    pub terms_reviewed: &'static str,
    /// The terms document read.
    pub terms_source: &'static str,
    /// An interactive chat task (a person-sent chat in a private tab) can be started on this account. Accounts that are
    /// managed-only have no privacy mode and no chat address.
    pub chat: bool,
    /// Privacy mode CodeMCP asks for before anything is sent (empty without a chat).
    pub privacy_mode: &'static str,
    /// Where a new chat starts (empty without a chat).
    pub chat_url: &'static str,
    /// Name of the privacy mode as the provider's own UI shows it (empty without a chat).
    pub privacy_label: &'static str,
}

/// Moves the state file of the sign-in records from its former name (`providers.json`) to `accounts.json`, once: only
/// when the new file does not exist, and a failure leaves everything as it was.
pub fn migrate_state_file(state_dir: &std::path::Path) {
    let (old, new) = (
        state_dir.join("providers.json"),
        state_dir.join("accounts.json"),
    );
    if old.is_file() && !new.exists() {
        let _ = std::fs::rename(&old, &new);
    }
}

/// The accounts.
pub const ACCOUNTS: [AccountDef; 2] = [
    AccountDef {
        id: "chatgpt-web",
        name: "ChatGPT Web",
        origin: "https://chatgpt.com",
        login_url: "https://chatgpt.com/",
        cookie_domains: &["chatgpt.com", "openai.com"],
        unattended_grade: "blocked_by_terms",
        grade: "interactive_chat",
        terms_reviewed: "2026-12-09",
        terms_source: "OpenAI Terms of Use, effective 2026-01-01",
        chat: true,
        privacy_mode: "temporary-chat-unpersonalized",
        chat_url: "https://chatgpt.com/",
        privacy_label: "Temporary Chat",
    },
    // Gemini Web is managed-only: it has no interactive chat task, so no privacy mode and no chat address. Terms read
    // 2026-12-15; the managed backend repeats them and needs the owner's acknowledgement.
    AccountDef {
        id: "gemini-web",
        name: "Gemini Web",
        origin: "https://gemini.google.com",
        login_url: "https://gemini.google.com/app",
        cookie_domains: &["google.com"],
        unattended_grade: "blocked_by_terms",
        grade: "sign_in_only",
        terms_reviewed: "2026-12-15",
        terms_source: "Google Terms of Service and Generative AI Additional Terms of Service",
        chat: false,
        privacy_mode: "",
        chat_url: "",
        privacy_label: "",
    },
];

/// Looks an account up by id.
pub fn account(id: &str) -> Option<&'static AccountDef> {
    ACCOUNTS.iter().find(|p| p.id == id)
}

/// The site adapter whose scripts define "signed in" for an account: the production site, or a local fixture origin when
/// a test replaced it.
fn site_for(id: &str, test_origin: Option<&str>) -> Option<Arc<dyn SiteAdapter>> {
    Some(match (id, test_origin) {
        ("chatgpt-web", None) => Arc::new(ChatGpt::new()),
        ("chatgpt-web", Some(o)) => Arc::new(ChatGpt::for_test_origin(o)),
        ("gemini-web", None) => Arc::new(Gemini::new()),
        ("gemini-web", Some(o)) => Arc::new(Gemini::for_test_origin(o)),
        _ => return None,
    })
}

/// Authentication status of an account profile.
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
    /// A login screen was seen where an authenticated page was expected.
    Expired,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::NotConnected => "not_connected",
            Self::LoginInProgress => "login_in_progress",
            Self::Verifying => "verifying",
            Self::ConnectedVerified => "connected_verified",
            Self::UnknownStale => "unknown_stale",
            Self::Expired => "expired",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "login_in_progress" => Self::LoginInProgress,
            "verifying" => Self::Verifying,
            "connected_verified" => Self::ConnectedVerified,
            "unknown_stale" => Self::UnknownStale,
            "expired" => Self::Expired,
            _ => Self::NotConnected,
        }
    }
}

/// Non-secret metadata of one account profile. No cookie, token, password or page text is ever stored.
#[derive(Debug, Clone)]
pub struct AuthRecord {
    /// Account id (a web backend id; `provider` in the wire shape).
    pub account: String,
    /// Opaque reference of the profile (the account id; every account lives in the one shared `managed-agent` profile).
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
    fn new(account: &str, now: u64) -> Self {
        Self {
            account: account.to_owned(),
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
            "provider": self.account, "profileRef": self.profile_ref, "status": self.status.as_str(),
            "lastVerifiedAt": self.last_verified_at, "verificationMethod": self.verification_method,
            "lastErrorCode": self.last_error_code, "updatedAt": self.updated_at, "profileOwner": "local-user",
        })
    }

    fn from_json(v: &Value) -> Option<Self> {
        let account = v["provider"].as_str()?.to_owned();
        super::accounts::account(&account)?;
        let s = |k: &str| v[k].as_str().map(str::to_owned);
        // A sign-in made in the removed Integrated or installed browser says nothing about the Camoufox profile: the
        // account starts over. (The old browser's own profile directory is never touched.)
        let legacy = matches!(v["adapter"].as_str(), Some("integrated" | "external"));
        Some(Self {
            account,
            profile_ref: if legacy { None } else { s("profileRef") },
            status: if legacy {
                Status::NotConnected
            } else {
                Status::parse(v["status"].as_str().unwrap_or(""))
            },
            last_verified_at: if legacy {
                None
            } else {
                v["lastVerifiedAt"].as_u64()
            },
            verification_method: if legacy {
                None
            } else {
                s("verificationMethod")
            },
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
pub enum AccountError {
    /// Unknown account id.
    #[error("unknown account")]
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

/// Evidence read from the page by the site adapter's scripts: its sign-in proof and its challenge probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    /// The page is on the site's own origin.
    pub origin_ok: bool,
    /// The site's own session proof says signed in.
    pub signed_in: bool,
    /// The session proof answered definitively (signed in, or signed out).
    pub known: bool,
    /// A login form is showing.
    pub login: bool,
    /// A bot-check or challenge page is showing.
    pub challenge: bool,
}

impl Evidence {
    fn read(auth: &AuthEvidence, probe: &ChallengeProbe) -> Self {
        Self {
            origin_ok: auth.origin_ok,
            signed_in: auth.authenticated,
            known: auth.auth_known,
            login: probe.login,
            challenge: probe.challenge,
        }
    }

    /// Positive evidence of an authenticated session: the site's own proof, on its own origin, with no challenge in
    /// the way. Anything else is NOT evidence of being signed in (and not always evidence of being signed out).
    pub fn authenticated(&self) -> bool {
        self.origin_ok && self.signed_in && !self.challenge
    }

    fn reason(&self) -> &'static str {
        if !self.origin_ok {
            "off_provider_host"
        } else if self.challenge {
            "challenge"
        } else if self.login || (self.known && !self.signed_in) {
            "login_screen"
        } else {
            "no_composer"
        }
    }
}

/// Read-only: whether the provider's privacy mode is showing. Booleans and one enum only; no page text leaves the page.
const CHATGPT_MODE_SCRIPT: &str = r#"(() => {
  const text = (document.body ? document.body.innerText : '').slice(0, 4000);
  const q = (s) => !!document.querySelector(s);
  const composer = q('#prompt-textarea') || q('[data-testid="composer"]') || q('textarea[placeholder*="Message"]');
  const login = q('[data-testid="login-button"]') || q('a[href*="/auth/login"]');
  const privacy = /temporary chat/i.test(text);
  const personalization = /unpersonalized/i.test(text) ? 'unpersonalized' : (/personalized/i.test(text) ? 'personalized' : 'unknown');
  return JSON.stringify({ composer: !!composer, login: !!login, privacy, personalization, host: location.host });
})()"#;

fn mode_script_for(id: &str) -> Option<&'static str> {
    match id {
        "chatgpt-web" => Some(CHATGPT_MODE_SCRIPT),
        _ => None,
    }
}

/// What this provider's adapter can do, stated from the reviewed terms and from what was actually tested: nothing here is
/// inferred from a mock page. Unattended sending and reading is not offered for either provider.
pub fn chat_capabilities(p: &AccountDef) -> Value {
    if !p.chat {
        return json!({
            "domains": [host_of(p.origin)],
            "operations": {
                "openChat": "not_available", "verifyPrivacyMode": "not_available", "verifySignIn": "allowed",
                "sendPrompt": "not_available", "readReply": "not_available", "detectCompletion": "not_available", "attachments": "not_available",
            },
            "privacyMode": {"id": "", "label": "", "supported": false, "verifiedBeforeFirstMessage": false},
            "grade": p.grade,
            "unattendedGrade": p.unattended_grade,
            "terms": {"reviewed": p.terms_reviewed, "source": p.terms_source, "verdict": "automated access is not permitted by the terms; managed agents on this account need the owner's explicit acknowledgement"},
            "rateLimits": "not applicable: nothing is sent by CodeMCP from the account itself",
            "testedUiVersions": [],
            "accountTypes": "not established",
            "selectorsVerifiedOnLiveSite": false,
        });
    }
    json!({
        "domains": [host_of(p.origin)],
        "operations": {
            "openChat": "allowed", "verifyPrivacyMode": "allowed", "verifySignIn": "allowed",
            "sendPrompt": "person", "readReply": "person", "detectCompletion": "not_available", "attachments": "not_available",
        },
        "privacyMode": {"id": p.privacy_mode, "label": p.privacy_label, "supported": true, "verifiedBeforeFirstMessage": true},
        "grade": p.grade,
        "unattendedGrade": p.unattended_grade,
        "terms": {"reviewed": p.terms_reviewed, "source": p.terms_source, "verdict": "unattended automation and output extraction are not permitted"},
        "rateLimits": "not applicable: nothing is sent by CodeMCP",
        "testedUiVersions": [],
        "accountTypes": "not established",
        "selectorsVerifiedOnLiveSite": false,
    })
}

fn host_of(origin: &str) -> &str {
    origin.split_once("://").map_or(origin, |(_, r)| r)
}

/// One chat tab of one task attempt (the contract's ProviderChatSession; only the states a person-mediated chat reaches).
#[derive(Debug, Clone)]
struct Chat {
    session: String,
    provider: &'static str,
    agent_id: String,
    attempt: i64,
    workspace: String,
    generation: u64,
    mode_requested: &'static str,
    mode_verified: bool,
    regular_consent: bool,
    personalization: String,
    opened_at: u64,
    last_activity_at: u64,
}

/// The accounts' records and the operations on them.
pub struct Accounts {
    path: PathBuf,
    records: Mutex<BTreeMap<String, AuthRecord>>,
    /// Login sessions this process opened (never persisted: a restart has no open tabs).
    logins: Mutex<HashMap<String, String>>,
    /// Chat tabs by task attempt (`agent:attempt`): tab, privacy mode as requested and as verified, consent.
    chats: Mutex<HashMap<String, Chat>>,
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// One profile migration at a time (see [`migrate`]).
    migration: tokio::sync::Mutex<()>,
    ttl_ms: u64,
    verify_in_context: AtomicBool,
    /// Reviewed automatic sign-ins by account (none in production, see [`auto`]).
    flows: Mutex<HashMap<&'static str, Arc<dyn LoginFlow>>>,
    /// Test-only origin overrides (a local mock page); empty in production.
    overrides: HashMap<String, (String, String)>,
}

impl Accounts {
    /// Opens (or creates) the record file. A corrupt file is ignored, never fatal and never trusted.
    pub fn open(path: PathBuf, ttl_ms: u64, overrides: HashMap<String, (String, String)>) -> Self {
        let mut records = BTreeMap::new();
        if let Ok(text) = std::fs::read_to_string(&path)
            && let Ok(v) = serde_json::from_str::<Value>(&text)
        {
            for r in v["records"].as_array().into_iter().flatten() {
                if let Some(rec) = AuthRecord::from_json(r) {
                    records.insert(rec.account.clone(), rec);
                }
            }
        }
        Self {
            path,
            records: Mutex::new(records),
            logins: Mutex::default(),
            chats: Mutex::default(),
            gates: Mutex::default(),
            migration: tokio::sync::Mutex::new(()),
            ttl_ms,
            verify_in_context: AtomicBool::new(true),
            flows: Mutex::default(),
            overrides,
        }
    }

    /// Whether Verify may read the page (the owner can turn the observation off entirely).
    pub fn set_verify_in_context(&self, on: bool) {
        self.verify_in_context.store(on, Ordering::SeqCst);
    }

    fn origin(&self, p: &AccountDef) -> String {
        self.overrides
            .get(p.id)
            .map_or_else(|| p.origin.to_owned(), |o| o.0.clone())
    }

    fn login_url(&self, p: &AccountDef) -> String {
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

    fn save(&self) -> Result<(), AccountError> {
        let recs: Vec<Value> = self
            .records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .map(AuthRecord::to_json)
            .collect();
        let text = serde_json::to_string_pretty(&json!({"records": recs}))
            .map_err(|_| AccountError::Store)?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, text).map_err(|_| AccountError::Store)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &self.path).map_err(|_| AccountError::Store)
    }

    fn update<F: FnOnce(&mut AuthRecord)>(
        &self,
        id: &str,
        f: F,
    ) -> Result<AuthRecord, AccountError> {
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
        let mut dead = m.reap_dead().await;
        // A tab that is no longer there for any other reason ends its sign-in the same way.
        dead.extend(
            self.logins
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
                .filter(|s| !m.is_alive(s))
                .cloned(),
        );
        for gone in dead {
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

    /// Whether the person's sign-in tab of the account is open (it holds the account's browser profile).
    pub fn login_open(&self, m: &Manager, id: &str) -> bool {
        self.login_session(m, id).is_some()
    }

    fn describe(&self, m: &Manager, p: &AccountDef, now: u64) -> Value {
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
        v["chat"] = json!(p.chat);
        v["loginTabOpen"] = json!(tab);
        v["ttlMs"] = json!(self.ttl_ms);
        v["capabilities"] = chat_capabilities(p);
        v["autoLogin"] = self.auto_login_json(p);
        v
    }

    /// The status an account shows now, as the wire says it (`not_connected` ... `expired`), without any tab: what the
    /// managed readiness quotes when it asks the person to sign in.
    pub fn status_of(&self, id: &str) -> &'static str {
        self.effective(&self.record(id), false, now_ms()).as_str()
    }

    /// Every provider with its effective status. Never opens a browser.
    pub async fn list(&self, m: &Manager) -> Value {
        self.sweep(m).await;
        let now = now_ms();
        json!({"providers": ACCOUNTS.iter().map(|p| self.describe(m, p, now)).collect::<Vec<_>>()})
    }

    /// Opens a provider session in the shared `managed-agent` profile (the one the managed agents use too), visibly
    /// when `login`.
    async fn open_provider(
        m: &Manager,
        spec: OpenSpec<'_>,
        login: bool,
    ) -> Result<SessionInfo, BrowserError> {
        match spec.provider {
            Some(_) => {
                m.open_with(
                    spec,
                    OpenExtras {
                        profile: ProfileChoice::Managed,
                        login,
                        ..OpenExtras::default()
                    },
                )
                .await
            }
            None => m.open(spec).await,
        }
    }

    /// Opens (or reuses) the person's sign-in tab for a provider. The person authenticates by hand.
    pub async fn login(&self, m: &Manager, id: &str) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        self.sweep(m).await;
        if self.login_session(m, id).is_some() {
            return Ok(self.describe(m, p, now_ms()));
        }
        let settings = m.settings();
        // The mock-origin test mode (never set outside tests) runs without a window.
        let windowed = self.overrides.is_empty();
        if settings.headless && windowed {
            return Err(AccountError::NeedsUser(
                "the browser is set to run without a window; signing in needs a visible window"
                    .to_owned(),
            ));
        }
        let url = self.login_url(p);
        let session = Self::open_provider(
            m,
            OpenSpec {
                owner: USER_OWNER,
                workspace: "",
                generation: None,
                provider: Some(p.id),
                auth_profile: None,
                task_id: None,
                allowed_origins: None,
                url: Some(&url),
            },
            // A person signs in by hand: Camoufox shows its window whatever the profile prefers afterwards.
            windowed,
        )
        .await
        .map_err(AccountError::Browser)?;
        self.logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id.to_owned(), session.id);
        self.update(id, |r| {
            r.profile_ref = Some(p.id.to_owned());
            r.status = Status::LoginInProgress;
            r.last_error_code = None;
        })?;
        Ok(self.describe(m, p, now_ms()))
    }

    /// Reads whether an authenticated page is showing in the OPEN sign-in tab. Without a tab nothing is opened.
    pub async fn verify(&self, m: &Manager, id: &str) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        self.verify_locked(m, p).await
    }

    async fn verify_locked(&self, m: &Manager, p: &AccountDef) -> Result<Value, AccountError> {
        self.sweep(m).await;
        if !self.verify_in_context.load(Ordering::SeqCst) {
            return Err(AccountError::NeedsUser(
                "reading the page to verify the sign-in is turned off in Settings".to_owned(),
            ));
        }
        let Some(session) = self.login_session(m, p.id) else {
            let _ = self.update(p.id, |r| {
                r.last_error_code = Some("no_login_tab".to_owned())
            });
            return Err(AccountError::NeedsUser(
                "there is no sign-in tab open. Use Sign in to open one; CodeMCP never opens a browser just to check".to_owned(),
            ));
        };
        let site = site_for(p.id, self.overrides.get(p.id).map(|o| o.0.as_str()))
            .ok_or(AccountError::Unknown)?;
        let tab = SessionTab::new(m.clone(), USER_OWNER, None, session);
        let before = self.record(p.id).status;
        self.update(p.id, |r| r.status = Status::Verifying)?;
        let ev = match read_evidence(&tab, site.as_ref()).await {
            Ok(ev) => ev,
            Err(e) => {
                let err = BrowserError::Failed(e.to_string());
                let _ = self.update(p.id, |r| {
                    r.status = before;
                    r.last_error_code = Some(err.kind().to_owned());
                });
                return Err(AccountError::Browser(err));
            }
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
    pub async fn finish(&self, m: &Manager, id: &str) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        let verified = self.verify_locked(m, p).await;
        // The answer describes the moment of the check, not the moment the tab finished closing.
        let checked_at = now_ms();
        // Only a verified sign-in ends the tab. If the page did not show a signed-in UI, the person's tab stays open so they
        // can finish (a captcha, a code, a consent page) and choose Done again.
        let done = self.record(id).status == Status::ConnectedVerified;
        if done {
            let session = self
                .logins
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(id);
            if let Some(s) = session {
                m.close(USER_OWNER, &s).await;
            }
        }
        verified.map(|_| self.describe(m, p, checked_at))
    }

    /// Ends every CodeMCP use of the provider (tabs, chat sessions) and forgets the verification. The profile and the
    /// website's own sign-in are untouched.
    pub async fn disconnect(&self, m: &Manager, id: &str) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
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

    /// Disconnects and removes the account's sign-in cookies from the shared Camoufox profile; the other accounts stay
    /// signed in.
    pub async fn forget(&self, m: &Manager, id: &str) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        self.disconnect(m, id).await?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        // The registered domains plus the host of the origin in use (a local fixture page in tests).
        let mut domains: Vec<String> = p.cookie_domains.iter().map(|d| (*d).to_owned()).collect();
        if let Some((host, _)) = codemcp_browser::host_port(&self.origin(p)) {
            domains.push(host);
        }
        let domains: Vec<&str> = domains.iter().map(String::as_str).collect();
        let removed = m
            .forget_cookies(&domains)
            .await
            .map_err(AccountError::Browser)?;
        self.update(id, |r| {
            r.profile_ref = None;
        })?;
        let mut v = self.describe(m, p, now_ms());
        v["cookiesRemoved"] = json!(removed);
        Ok(v)
    }

    /// Reads whether the account is signed in by opening a background tab of the shared profile on the provider's own
    /// page, then closes it. Unlike [`Self::verify`] this opens a browser by itself: only the profile migration asks.
    async fn probe_signed_in(&self, m: &Manager, id: &str) -> Result<Evidence, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        let gate = self.gate(id);
        let _g = gate.lock().await;
        let site = site_for(p.id, self.overrides.get(p.id).map(|o| o.0.as_str()))
            .ok_or(AccountError::Unknown)?;
        let url = self.login_url(p);
        let info = Self::open_provider(
            m,
            OpenSpec {
                owner: USER_OWNER,
                workspace: "",
                generation: None,
                provider: Some(p.id),
                auth_profile: None,
                task_id: None,
                allowed_origins: None,
                url: Some(&url),
            },
            false,
        )
        .await
        .map_err(AccountError::Browser)?;
        let tab = SessionTab::new(m.clone(), USER_OWNER, None, info.id.clone());
        let read = read_evidence(&tab, site.as_ref()).await;
        m.close(USER_OWNER, &info.id).await;
        let ev = read.map_err(|e| AccountError::Browser(BrowserError::Failed(e.to_string())))?;
        let now = now_ms();
        self.update(p.id, |r| {
            if ev.authenticated() {
                r.profile_ref = Some(p.id.to_owned());
                r.status = Status::ConnectedVerified;
                r.last_verified_at = Some(now);
                r.verification_method = Some("in-context-ui".to_owned());
                r.last_error_code = None;
            } else {
                r.last_error_code = Some(ev.reason().to_owned());
            }
        })?;
        Ok(ev)
    }
}

/// Reads the site's own sign-in proof and its challenge probe from the page of `tab`. A page that has just loaded may
/// not show its signed-in controls yet, so it looks a few times before saying so.
async fn read_evidence(
    tab: &SessionTab,
    site: &dyn SiteAdapter,
) -> Result<Evidence, codemcp_web_agent::TabError> {
    let (auth_js, probe_js) = (site.auth_script(), site.challenge_script());
    let mut attempt = 0;
    loop {
        attempt += 1;
        let auth: AuthEvidence = eval_json(tab, &auth_js, SCRIPT_TIMEOUT).await?;
        let probe: ChallengeProbe = eval_json(tab, &probe_js, SCRIPT_TIMEOUT).await?;
        let ev = Evidence::read(&auth, &probe);
        if ev.authenticated() || ev.reason() != "no_composer" || attempt >= 4 {
            return Ok(ev);
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
}

/// What to open a chat for.
pub struct ChatSpec<'a> {
    /// Account id.
    pub account: &'a str,
    /// Task the chat serves.
    pub agent_id: &'a str,
    /// Attempt of the task (a new attempt is a NEW conversation).
    pub attempt: i64,
    /// Workspace identity of the activation the chat is bound to.
    pub workspace: &'a str,
    /// Activation generation the chat is bound to.
    pub generation: u64,
    /// The person agreed to use an ordinary, history-keeping chat when the privacy mode cannot be shown.
    pub allow_regular: bool,
}

fn chat_key(agent: &str, attempt: i64) -> String {
    format!("{agent}:{attempt}")
}

fn mode_evidence(v: &Value) -> (bool, bool, bool, String) {
    (
        v["composer"].as_bool() == Some(true),
        v["login"].as_bool() == Some(true),
        v["privacy"].as_bool() == Some(true),
        v["personalization"]
            .as_str()
            .unwrap_or("unknown")
            .to_owned(),
    )
}

impl Accounts {
    fn chat_json(&self, c: &Chat, alive: bool) -> Value {
        let ready = alive && (c.mode_verified || c.regular_consent);
        json!({
            "provider": c.provider, "browserSessionId": c.session, "conversationId": Value::Null, "agentId": c.agent_id,
            "attempt": c.attempt, "workspaceIdentity": c.workspace, "generation": c.generation,
            "modeRequested": c.mode_requested,
            "modeVerified": if c.mode_verified { json!(c.mode_requested) } else { json!(null) },
            "modeUsed": if c.mode_verified { c.mode_requested } else if c.regular_consent { "regular" } else { "none" },
            "regularChatConsent": c.regular_consent, "personalization": c.personalization,
            "state": if alive { "requires_user_action" } else { "interrupted" },
            "readyToSend": ready,
            "needs": if !alive { "the chat tab was closed" } else if ready { "send the prompt yourself in the tab, then paste the reply into CodeMCP" } else { "switch the chat to its privacy mode in the tab, or choose to use an ordinary chat" },
            "createdAt": c.opened_at, "lastActivityAt": c.last_activity_at,
        })
    }

    /// Opens a NEW chat tab for one task attempt and shows whether the privacy mode is on BEFORE anything can be sent.
    /// CodeMCP never sends the prompt: the person does. Without the mode, nothing is allowed unless the person says so.
    pub async fn chat_open(&self, m: &Manager, spec: ChatSpec<'_>) -> Result<Value, AccountError> {
        let p = account(spec.account).ok_or(AccountError::Unknown)?;
        if !p.chat {
            return Err(AccountError::NeedsUser(format!(
                "{} has no interactive chat task; it only runs managed agents",
                p.name
            )));
        }
        let gate = self.gate(p.id);
        let _g = gate.lock().await;
        self.sweep(m).await;
        let key = chat_key(spec.agent_id, spec.attempt);
        let existing = self
            .chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .cloned();
        if let Some(c) = existing {
            if m.is_alive(&c.session) {
                return Ok(self.chat_json(&c, true));
            }
            self.chats
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
        }
        let rec = self.record(p.id);
        let tab = self.login_session(m, p.id).is_some();
        match self.effective(&rec, tab, now_ms()) {
            Status::ConnectedVerified | Status::UnknownStale => {}
            _ => {
                return Err(AccountError::NeedsUser(
                    "awaiting_login: sign in to this account first (Control Center, Backends); a chat is only opened for a signed-in profile".to_owned(),
                ));
            }
        }
        if tab {
            return Err(AccountError::NeedsUser(
                "the sign-in tab still uses this provider's profile; finish it (Done) before a chat can open".to_owned(),
            ));
        }
        let session = Self::open_provider(
            m,
            OpenSpec {
                owner: USER_OWNER,
                workspace: spec.workspace,
                generation: Some(spec.generation),
                provider: Some(p.id),
                auth_profile: None,
                task_id: Some(spec.agent_id),
                allowed_origins: Some(vec![self.origin(p)]),
                url: Some(&self.chat_start(p)),
            },
            false,
        )
        .await
        .map_err(AccountError::Browser)?;
        let script = mode_script_for(p.id).ok_or(AccountError::Unknown)?;
        let seen = match m
            .observe(USER_OWNER, Some(spec.generation), &session.id, script)
            .await
        {
            Ok(v) => v,
            Err(e) => {
                m.close(USER_OWNER, &session.id).await;
                return Err(AccountError::Browser(e));
            }
        };
        let (composer, login, privacy, personalization) = mode_evidence(&seen);
        let on_host = seen["host"].as_str() == Some(host_of(&self.origin(p)));
        if login || !composer || !on_host {
            // A normal chat open is where an old verification gets tested again: the login screen means it is over.
            m.close(USER_OWNER, &session.id).await;
            let _ = self.update(p.id, |r| {
                if login {
                    r.status = Status::Expired;
                }
                r.last_error_code =
                    Some(if login { "login_screen" } else { "no_composer" }.to_owned());
            });
            return Err(AccountError::NeedsUser(
                "awaiting_login: the provider shows its sign-in page; sign in again (Control Center, Backends)".to_owned(),
            ));
        }
        let now = now_ms();
        let _ = self.update(p.id, |r| {
            r.status = Status::ConnectedVerified;
            r.last_verified_at = Some(now);
            r.verification_method = Some("in-context-ui".to_owned());
            r.last_error_code = None;
        });
        let chat = Chat {
            session: session.id,
            provider: p.id,
            agent_id: spec.agent_id.to_owned(),
            attempt: spec.attempt,
            workspace: spec.workspace.to_owned(),
            generation: spec.generation,
            mode_requested: p.privacy_mode,
            mode_verified: privacy,
            regular_consent: !privacy && spec.allow_regular,
            personalization,
            opened_at: now,
            last_activity_at: now,
        };
        self.chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key, chat.clone());
        Ok(self.chat_json(&chat, true))
    }

    /// Looks at the open chat tab again (the person may have switched the privacy mode on) and reports where it stands.
    pub async fn chat_recheck(
        &self,
        m: &Manager,
        agent_id: &str,
        attempt: i64,
        allow_regular: bool,
    ) -> Result<Value, AccountError> {
        let key = chat_key(agent_id, attempt);
        let chat = self
            .chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .cloned();
        let Some(mut c) = chat else {
            return Err(AccountError::NeedsUser(
                "there is no chat tab for this task attempt".to_owned(),
            ));
        };
        let p = account(c.provider).ok_or(AccountError::Unknown)?;
        if !m.is_alive(&c.session) {
            self.chats
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
            return Ok(self.chat_json(&c, false));
        }
        let script = mode_script_for(p.id).ok_or(AccountError::Unknown)?;
        let seen = m
            .observe(USER_OWNER, Some(c.generation), &c.session, script)
            .await
            .map_err(AccountError::Browser)?;
        let (_, login, privacy, personalization) = mode_evidence(&seen);
        if login {
            return Err(AccountError::NeedsUser(
                "awaiting_login: the provider shows its sign-in page".to_owned(),
            ));
        }
        c.mode_verified = privacy;
        c.regular_consent = !privacy && (allow_regular || c.regular_consent);
        c.personalization = personalization;
        c.last_activity_at = now_ms();
        self.chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key, c.clone());
        Ok(self.chat_json(&c, true))
    }

    /// Closes the chat tab of one attempt (the profile and the sign-in stay).
    pub async fn chat_close(&self, m: &Manager, agent_id: &str, attempt: i64) -> Value {
        let c = self
            .chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&chat_key(agent_id, attempt));
        if let Some(c) = &c {
            m.close(USER_OWNER, &c.session).await;
        }
        json!({"closed": c.is_some()})
    }

    /// Closes the chat tabs of every attempt of a task.
    pub async fn chat_close_task(&self, m: &Manager, agent_id: &str) {
        let keys: Vec<(String, String)> = self
            .chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter(|(_, c)| c.agent_id == agent_id)
            .map(|(k, c)| (k.clone(), c.session.clone()))
            .collect();
        for (k, s) in keys {
            self.chats
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&k);
            m.close(USER_OWNER, &s).await;
        }
    }

    /// The chats that are open now (a closed tab or a handoff makes a chat disappear).
    pub async fn chat_list(&self, m: &Manager) -> Value {
        self.sweep(m).await;
        let all: Vec<Chat> = self
            .chats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        let mut alive = Vec::new();
        for c in all {
            if m.is_alive(&c.session) {
                alive.push(self.chat_json(&c, true));
            } else {
                self.chats
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&chat_key(&c.agent_id, c.attempt));
            }
        }
        json!({"chats": alive})
    }

    fn chat_start(&self, p: &AccountDef) -> String {
        self.overrides
            .get(p.id)
            .map_or_else(|| p.chat_url.to_owned(), |o| format!("{}/", o.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cm-accounts-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn evidence_needs_the_sites_own_proof_on_its_own_origin_and_no_challenge() {
        let ok = Evidence {
            origin_ok: true,
            signed_in: true,
            known: true,
            login: false,
            challenge: false,
        };
        assert!(ok.authenticated());
        for e in [
            Evidence {
                signed_in: false,
                ..ok.clone()
            },
            Evidence {
                challenge: true,
                ..ok.clone()
            },
            Evidence {
                origin_ok: false,
                ..ok.clone()
            },
        ] {
            assert!(!e.authenticated());
        }
        let out = Evidence {
            signed_in: false,
            ..ok.clone()
        };
        assert_eq!(
            out.reason(),
            "login_screen",
            "a definitive signed-out answer"
        );
        let unknown = Evidence {
            signed_in: false,
            known: false,
            ..ok.clone()
        };
        assert_eq!(
            unknown.reason(),
            "no_composer",
            "an unanswered proof proves nothing either way"
        );
    }

    #[test]
    fn a_verification_ages_into_unknown_never_into_connected() {
        let p = Accounts::open(dir("ttl").join("accounts.json"), 1000, HashMap::new());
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
    fn the_state_file_is_renamed_once_and_never_over_a_newer_one() {
        let d = dir("migrate");
        let old = d.join("providers.json");
        let new = d.join("accounts.json");
        std::fs::write(&old, r#"{"records":[{"provider":"chatgpt-web","status":"connected_verified","lastVerifiedAt":7}]}"#).unwrap();
        migrate_state_file(&d);
        assert!(!old.exists() && new.exists());
        let a = Accounts::open(new.clone(), DEFAULT_TTL_MS, HashMap::new());
        assert_eq!(a.record("chatgpt-web").last_verified_at, Some(7));
        std::fs::write(&old, "stale").unwrap();
        migrate_state_file(&d);
        assert!(old.exists(), "an existing accounts.json is never replaced");
        assert!(
            std::fs::read_to_string(&new)
                .unwrap()
                .contains("chatgpt-web")
        );
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_sign_in_made_in_a_removed_browser_starts_over_and_a_camoufox_one_is_kept() {
        let d = dir("legacy");
        let path = d.join("accounts.json");
        std::fs::write(
            &path,
            r#"{"records":[
                {"provider":"chatgpt-web","adapter":"external","profileRef":"chatgpt-web","status":"connected_verified","lastVerifiedAt":7},
                {"provider":"claude-web","adapter":"camoufox","profileRef":"claude-web","status":"connected_verified","lastVerifiedAt":5},
                {"provider":"gemini-web","adapter":"camoufox","profileRef":"gemini-web","status":"connected_verified","lastVerifiedAt":9}]}"#,
        )
        .unwrap();
        let a = Accounts::open(path, DEFAULT_TTL_MS, HashMap::new());
        let old = a.record("chatgpt-web");
        assert_eq!(
            (old.status, old.last_verified_at, old.profile_ref),
            (Status::NotConnected, None, None)
        );
        // A record of the removed Claude Web backend is dropped, never loaded and never an error.
        assert_eq!(a.record("claude-web").status, Status::NotConnected);
        assert_eq!(a.records.lock().unwrap().len(), 2);
        let kept = a.record("gemini-web");
        assert_eq!(
            (kept.status, kept.last_verified_at),
            (Status::ConnectedVerified, Some(9))
        );
        assert!(kept.to_json().get("adapter").is_none());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn records_persist_without_secrets_and_ignore_garbage() {
        let d = dir("store");
        let path = d.join("accounts.json");
        let p = Accounts::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        p.update("chatgpt-web", |r| {
            r.status = Status::ConnectedVerified;
            r.last_verified_at = Some(42);
            r.verification_method = Some("in-context-ui".to_owned());
            r.profile_ref = Some("chatgpt-web".to_owned());
        })
        .unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        for forbidden in ["cookie", "token", "password", "Bearer", "html"] {
            assert!(
                !text.to_lowercase().contains(&forbidden.to_lowercase()),
                "{forbidden}"
            );
        }
        let again = Accounts::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        assert_eq!(
            again.record("chatgpt-web").status,
            Status::ConnectedVerified
        );
        assert_eq!(again.record("chatgpt-web").last_verified_at, Some(42));
        assert_eq!(again.record("gemini-web").status, Status::NotConnected);
        std::fs::write(&path, "{ not json").unwrap();
        let broken = Accounts::open(path.clone(), DEFAULT_TTL_MS, HashMap::new());
        assert_eq!(
            broken.record("chatgpt-web").status,
            Status::NotConnected,
            "a corrupt file is never trusted"
        );
        std::fs::write(
            &path,
            r#"{"records":[{"provider":"not-a-provider","status":"connected_verified"}]}"#,
        )
        .unwrap();
        assert_eq!(
            Accounts::open(path, DEFAULT_TTL_MS, HashMap::new())
                .records
                .lock()
                .unwrap()
                .len(),
            0
        );
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn the_registry_names_every_web_backend_with_its_terms_verdict() {
        assert_eq!(
            ACCOUNTS.iter().map(|a| a.id).collect::<Vec<_>>(),
            ["chatgpt-web", "gemini-web"]
        );
        for p in &ACCOUNTS {
            assert!(p.origin.starts_with("https://"));
            assert_eq!(p.unattended_grade, "blocked_by_terms", "{}", p.id);
            assert!(p.terms_reviewed.starts_with("2026-"));
            assert!(p.id.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'));
            let site = site_for(p.id, None).expect("every account has a site adapter");
            assert_eq!(site.id(), p.id);
            assert_eq!(site.origin(), p.origin, "{}: one origin per site", p.id);
            assert!(p.login_url.starts_with(p.origin));
            assert_eq!(
                p.chat,
                !p.chat_url.is_empty() && !p.privacy_mode.is_empty(),
                "{}",
                p.id
            );
        }
        assert_eq!(
            ACCOUNTS.iter().filter(|p| p.chat).count(),
            1,
            "Gemini Web is managed-only"
        );
        assert!(
            account("claude-web").is_none() && account("claude-code-web").is_none(),
            "Claude Web is not a backend"
        );
    }
}
