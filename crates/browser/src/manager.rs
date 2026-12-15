//! Session registry and operations: ownership, workspace-generation fencing, cancellation, origin policy.
//!
//! The manager is backend-neutral: a session is one DevTools connection plus the single page it owns, whether the
//! page lives in the editor's Integrated Browser or in an installed browser the user opted into. Admission into the
//! coordinator's operation journal happens in the gateway before an operation reaches this module; here every side
//! effect is fenced AGAIN against the live workspace generation, immediately before it is sent to the browser.

use crate::adapter::{
    AdapterId, AdapterStatus, Cap, Capabilities, IntegratedProvider, camoufox_capabilities,
    external_capabilities, integrated_capabilities,
};
use crate::detect::{ProbeOutcome, detect_executable, probe_executable};
use crate::driver::{CfLaunch, CfShared, Conn, Join, launch_camoufox, shared_conn, start_shared};
use crate::error::BrowserError;
use crate::launch::{
    CALL, Connection, ExternalLaunch, SharedBrowser, connect_integrated, launch_external,
    open_shared, record_name,
};
use crate::page::{ElementRef, focus_js, locate_js, snapshot_js, valid_ref};
use crate::policy::{NetGuard, check_url, within_origins};
use crate::profile::{
    ProfileError, ProfileKind, ProfileLease, ProfileManager, ProfileRecord, effective_headless,
};
use crate::proxy::PinProxy;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

/// The workspace generation that is active right now (`None` when nothing is active). Read before every side effect.
pub type CurrentGeneration = Arc<dyn Fn() -> Option<u64> + Send + Sync>;

/// Which backend new sessions use and how the external one may be used. Changes apply to NEW sessions only.
#[derive(Debug, Clone)]
pub struct Settings {
    /// The backend for sessions that do not name one. Never switches by itself.
    pub backend: AdapterId,
    /// The user turned the installed browser on.
    pub external_enabled: bool,
    /// The installed browser the user selected (a probed executable).
    pub external_executable: Option<PathBuf>,
    /// Run the installed browser without a window (tests, servers). Interactive sign-in needs `false`.
    pub headless: bool,
    /// The provisioned Camoufox executable, once it is installed.
    pub camoufox_executable: Option<PathBuf>,
    /// The mode a private Camoufox session starts in when the caller names none: without a window (`true`) or with one.
    pub private_headless: bool,
    /// Let browser tools reach private, loopback, link-local and internal destinations (off by default; owner-only).
    pub allow_private_network: bool,
}

/// Manager settings.
#[derive(Debug, Clone)]
pub struct Config {
    /// Backend selection.
    pub settings: Settings,
    /// Sessions open at once.
    pub max_sessions: usize,
    /// Sessions one caller may have open.
    pub max_per_owner: usize,
    /// Directory for throw-away and persistent provider profiles (outside any project).
    pub profile_root: PathBuf,
}

impl Config {
    /// Conservative defaults: Integrated Browser, installed browsers off, 3 sessions, 2 per caller.
    pub fn new(profile_root: PathBuf) -> Self {
        Self {
            settings: Settings {
                backend: AdapterId::Integrated,
                external_enabled: false,
                external_executable: None,
                headless: false,
                camoufox_executable: None,
                private_headless: true,
                allow_private_network: false,
            },
            max_sessions: 3,
            max_per_owner: 2,
            profile_root,
        }
    }
}

/// What to open.
#[derive(Debug, Clone)]
pub struct OpenSpec<'a> {
    /// Calling principal; the session belongs to it.
    pub owner: &'a str,
    /// Workspace identity of the activation the session is bound to.
    pub workspace: &'a str,
    /// Activation generation the session is bound to. `None` is a login-owned context that belongs to the user, not to
    /// a workspace activation: a handoff does not close it and it carries no tool authority (only its owner reaches it).
    pub generation: Option<u64>,
    /// The editor window that supplies the Integrated Browser.
    pub window_id: &'a str,
    /// The backend to use (the caller resolves the default; there is no fallback).
    pub adapter: AdapterId,
    /// Provider this session talks to, when it is a provider session.
    pub provider: Option<&'a str>,
    /// Persistent provider profile (external backend only); `None` is a throw-away profile.
    pub auth_profile: Option<&'a str>,
    /// Task the session serves.
    pub task_id: Option<&'a str>,
    /// Origins automated operations may stay in (provider sessions); `None` for general sessions.
    pub allowed_origins: Option<Vec<String>>,
    /// First page to load.
    pub url: Option<&'a str>,
}

/// Which profile a Camoufox session runs on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ProfileChoice<'a> {
    /// A disposable profile of this session (the default for `browser_*`).
    #[default]
    Private,
    /// A durable `tool-persisted` profile by opaque id; the caller's principal needs a grant for it.
    Persisted(&'a str),
    /// The `managed-agent` profile of a provider account. Only provider and managed-agent code may ask for this: no
    /// `browser_*` path constructs it.
    Managed(&'a str),
}

/// What a session asks for beyond [`OpenSpec`]: its profile and how its window behaves.
#[derive(Debug, Clone, Copy, Default)]
pub struct OpenExtras<'a> {
    /// The profile; `Private` unless named.
    pub profile: ProfileChoice<'a>,
    /// A per-session headless (`true`) or headed (`false`) override; refused unless the profile allows it.
    pub headless: Option<bool>,
    /// A person signs in by hand: the window is visible whatever the profile prefers.
    pub login: bool,
    /// Start the browser with main-world access, so `browser_evaluate` and init scripts may run in the page's own
    /// JavaScript world. Off by default: the default world is isolated from page scripts.
    pub main_world: bool,
}

/// Names what an operation acts on: the caller's session and, optionally, one of its tabs (the active tab otherwise).
#[derive(Debug, Clone, Copy)]
pub struct Tgt<'a> {
    /// Calling principal.
    pub owner: &'a str,
    /// Activation generation the caller is bound to.
    pub generation: Option<u64>,
    /// Session id.
    pub session: &'a str,
    /// Tab id; `None` is the active tab.
    pub tab: Option<&'a str>,
}

impl<'a> Tgt<'a> {
    /// The active tab of a session.
    pub fn new(owner: &'a str, generation: Option<u64>, session: &'a str) -> Self {
        Self {
            owner,
            generation,
            session,
            tab: None,
        }
    }

    /// The named tab (`None` keeps the active one).
    #[must_use]
    pub fn tab(mut self, tab: Option<&'a str>) -> Self {
        self.tab = tab;
        self
    }
}

/// How a tool points at a place on the page.
#[derive(Debug, Clone, Copy)]
pub enum Pick<'a> {
    /// A reference (`e3`) from the latest snapshot of the tab.
    Ref(&'a str),
    /// A CSS selector; the first visible match.
    Selector(&'a str),
    /// Exact viewport coordinates.
    Point(f64, f64),
}

/// A selector is plain bounded text (it is embedded in a script as a literal, never as code).
pub(crate) fn valid_selector(s: &str) -> Result<(), BrowserError> {
    if s.is_empty() || s.len() > 500 || s.chars().any(char::is_control) {
        return Err(BrowserError::InvalidRequest(
            "a selector is 1-500 characters without control characters".to_owned(),
        ));
    }
    Ok(())
}

/// An installed browser an owner-level runtime chose explicitly for its own sessions (independent of the user's
/// interactive browser settings). With `user_data_dir` every session is a new tab of the ONE browser that owns that
/// profile (reused when already running, never a second owner); without it each session gets a throw-away browser.
#[derive(Debug, Clone)]
pub struct ManagedBrowser {
    /// The program to start when no browser owns the profile yet (`None` = the first installed browser).
    pub exe: Option<PathBuf>,
    /// The persistent profile directory (never deleted or recreated by this crate).
    pub user_data_dir: Option<PathBuf>,
    /// Run without a window (tests and servers). A person's persistent profile is always started visibly: the gateway never sets this together with `user_data_dir`.
    pub headless: bool,
}

/// Public description of a session.
#[derive(Debug, Clone)]
pub struct SessionInfo {
    /// Session id.
    pub id: String,
    /// Current URL (query and fragment removed).
    pub url: String,
    /// Page title.
    pub title: String,
    /// Backend of the session.
    pub adapter: AdapterId,
    /// Provider, for provider sessions.
    pub provider: Option<String>,
    /// The tab the page address and title describe.
    pub tab_id: String,
    /// Opaque profile id (Camoufox sessions).
    pub profile_id: Option<String>,
}

/// Registry row for diagnostics (no page content).
#[derive(Debug, Clone)]
pub struct SessionSummary {
    /// Session id.
    pub id: String,
    /// Owning principal.
    pub owner: String,
    /// Workspace identity.
    pub workspace: String,
    /// Bound generation (`None` for a login-owned context).
    pub generation: Option<u64>,
    /// Editor window supplying the Integrated Browser.
    pub window_id: String,
    /// Backend.
    pub adapter: AdapterId,
    /// Provider.
    pub provider: Option<String>,
    /// Persistent profile reference (opaque).
    pub auth_profile: Option<String>,
    /// Task the session serves.
    pub task_id: Option<String>,
    /// Active tab id.
    pub tab_id: String,
    /// Every tab id of the session (Camoufox sessions have several).
    pub tab_ids: Vec<String>,
    /// Opaque profile id (Camoufox sessions).
    pub profile_id: Option<String>,
    /// Kind of the profile.
    pub profile_kind: Option<ProfileKind>,
    /// Whether the browser runs without a window (Camoufox sessions).
    pub headless: Option<bool>,
    /// Creation time.
    pub created_ms: u64,
    /// Last operation time.
    pub last_used_ms: u64,
    /// `ready` or `closing`.
    pub status: &'static str,
    /// Backend capabilities.
    pub capabilities: Capabilities,
}

/// A page snapshot as JSON: `url`, `title`, `text`, `elements`.
pub type Snapshot = Value;

pub(crate) struct Session {
    pub(crate) id: String,
    pub(crate) owner: String,
    pub(crate) workspace: String,
    pub(crate) generation: Option<u64>,
    pub(crate) window_id: String,
    pub(crate) adapter: AdapterId,
    pub(crate) provider: Option<String>,
    pub(crate) auth_profile: Option<String>,
    pub(crate) task_id: Option<String>,
    pub(crate) profile: Option<(String, ProfileKind)>,
    pub(crate) headless: Option<bool>,
    pub(crate) allowed_origins: Option<Vec<String>>,
    pub(crate) created_ms: u64,
    pub(crate) last_used_ms: AtomicU64,
    pub(crate) conn: Conn,
    pub(crate) op: tokio::sync::Mutex<()>,
    pub(crate) closing: watch::Sender<bool>,
    /// Snapshot generations handed out in this session.
    pub(crate) snap_seq: AtomicU64,
    /// Reference numbers handed out in this session (they continue across snapshots).
    pub(crate) ref_seq: AtomicU64,
    /// Latest snapshot generation per tab (element references are valid for exactly that one).
    pub(crate) gens: Mutex<HashMap<String, u64>>,
    /// The live viewer whose person holds exclusive control; agent operations are refused meanwhile.
    pub(crate) human: Mutex<Option<String>>,
}

impl Session {
    /// Generation of the latest snapshot of the active tab (`0` when none was taken).
    pub(crate) fn gen_of(&self) -> u64 {
        lock(&self.gens)
            .get(&self.conn.target())
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn next_gen(&self) -> u64 {
        self.snap_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn set_gen(&self, g: u64) {
        lock(&self.gens).insert(self.conn.target(), g);
    }

    /// First reference number of the next snapshot (wraps long before the 6-digit limit of the tool schema).
    pub(crate) fn ref_start(&self) -> u64 {
        let n = self.ref_seq.load(Ordering::SeqCst);
        if n > 900_000 {
            self.ref_seq.store(0, Ordering::SeqCst);
            return 0;
        }
        n
    }

    /// Records how many references a snapshot handed out.
    pub(crate) fn advance_refs(&self, v: &Value) {
        let n = v["elements"].as_array().map_or(0, Vec::len) as u64;
        self.ref_seq.fetch_add(n, Ordering::SeqCst);
    }

    /// Forgets the snapshot generation of a tab that was closed.
    pub(crate) fn forget_gen(&self, tab: &str) {
        lock(&self.gens).remove(tab);
    }
}

struct Inner {
    cfg: Config,
    settings: RwLock<Settings>,
    current: CurrentGeneration,
    integrated: Option<Arc<dyn IntegratedProvider>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// Latest DevTools probe result per canonical program path (a probe is always an explicit user action).
    probes: Mutex<HashMap<PathBuf, ProbeOutcome>>,
    seq: AtomicU64,
    launching: AtomicU64,
    /// Browsers that own a persistent profile directory, one per directory.
    shared: tokio::sync::Mutex<HashMap<PathBuf, SharedBrowser>>,
    /// The Camoufox browser of each durable provider profile (by profile id), shared by the sessions using it.
    cf_shared: tokio::sync::Mutex<HashMap<String, Arc<CfShared>>>,
    profiles: ProfileManager,
    /// The destination policy (SEC-01).
    net: Arc<NetGuard>,
    /// The filtering proxy, started with the first browser that needs it.
    proxy: tokio::sync::OnceCell<PinProxy>,
}

/// A started engine connection and what it runs on.
struct Connected {
    conn: Conn,
    profile: Option<(String, ProfileKind)>,
    headless: Option<bool>,
}

fn profile_failure(e: ProfileError) -> BrowserError {
    match e {
        ProfileError::Unknown => BrowserError::InvalidRequest("no such browser profile".to_owned()),
        ProfileError::Invalid(m) => BrowserError::InvalidRequest(m),
        ProfileError::InUse => BrowserError::Capacity(
            "that browser profile is already open in another session or window".to_owned(),
        ),
        ProfileError::Store(m) => {
            BrowserError::Failed(format!("the browser profile store failed: {m}"))
        }
    }
}

/// Owns every browser session of one gateway.
#[derive(Clone)]
pub struct Manager {
    inner: Arc<Inner>,
}

fn strip_query(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or("").to_owned()
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn valid_ref_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 40
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

impl Manager {
    /// Creates a manager; nothing is launched until a session is opened.
    pub fn new(
        cfg: Config,
        current: CurrentGeneration,
        integrated: Option<Arc<dyn IntegratedProvider>>,
    ) -> Self {
        let profiles = ProfileManager::new(cfg.profile_root.clone());
        let net = Arc::new(NetGuard::new(cfg.settings.allow_private_network));
        // A window or gateway that died left its disposable profiles behind; no live browser owns them any more.
        profiles.sweep_private();
        Self {
            inner: Arc::new(Inner {
                settings: RwLock::new(cfg.settings.clone()),
                cfg,
                current,
                integrated,
                sessions: Mutex::default(),
                probes: Mutex::default(),
                seq: AtomicU64::new(1),
                launching: AtomicU64::new(0),
                shared: tokio::sync::Mutex::new(HashMap::new()),
                cf_shared: tokio::sync::Mutex::new(HashMap::new()),
                net,
                proxy: tokio::sync::OnceCell::new(),
                profiles,
            }),
        }
    }

    /// The profile store: kinds, grants and modes (for the user's own views; never reachable from `browser_*` beyond
    /// the profiles granted to the caller).
    pub fn profiles(&self) -> &ProfileManager {
        &self.inner.profiles
    }

    /// The current backend settings.
    pub fn settings(&self) -> Settings {
        self.inner
            .settings
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Applies new settings; sessions that are already open keep their backend.
    pub fn configure(&self, settings: Settings) {
        self.inner
            .net
            .set_allow_private(settings.allow_private_network);
        *self
            .inner
            .settings
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = settings;
    }

    /// State of both backends for Settings and diagnostics. The Integrated Browser is probed through the window.
    pub async fn status(&self, window_id: Option<&str>) -> Vec<AdapterStatus> {
        vec![
            self.integrated_status(window_id).await,
            self.external_status(),
            self.camoufox_status(),
        ]
    }

    /// State of the Camoufox backend: it is usable exactly when its executable is installed.
    pub fn camoufox_status(&self) -> AdapterStatus {
        let installed = self
            .settings()
            .camoufox_executable
            .is_some_and(|p| p.is_file());
        AdapterStatus {
            adapter: AdapterId::Camoufox,
            state: if installed {
                "available"
            } else {
                "unavailable"
            },
            reason: (!installed).then(|| {
                "the Camoufox browser is not installed; install it in Runtimes & Assets".to_owned()
            }),
            capabilities: camoufox_capabilities(if installed { Cap::Yes } else { Cap::No }),
        }
    }

    async fn integrated_status(&self, window_id: Option<&str>) -> AdapterStatus {
        let unavailable = |state: &'static str, why: &str| AdapterStatus {
            adapter: AdapterId::Integrated,
            state,
            reason: Some(why.to_owned()),
            capabilities: integrated_capabilities(Cap::No),
        };
        let (Some(provider), Some(window)) = (self.inner.integrated.as_ref(), window_id) else {
            return unavailable(
                "requires_user_action",
                "no editor window is connected to ask for the Integrated Browser",
            );
        };
        match tokio::time::timeout(Duration::from_secs(10), provider.probe(window)).await {
            Ok(Ok(p)) if p.supported => AdapterStatus {
                adapter: AdapterId::Integrated,
                state: "available",
                reason: p.reason,
                capabilities: integrated_capabilities(if p.verified {
                    Cap::Yes
                } else {
                    Cap::Unknown
                }),
            },
            Ok(Ok(p)) => unavailable(
                "unsupported",
                p.reason
                    .as_deref()
                    .unwrap_or("this editor does not expose the Integrated Browser debug route"),
            ),
            Ok(Err(e)) => unavailable("unavailable", &e),
            Err(_) => unavailable("unavailable", "the editor did not answer in time"),
        }
    }

    /// State of the installed-browser backend (no editor round trip).
    pub fn external_status(&self) -> AdapterStatus {
        let s = self.settings();
        let st = |state: &'static str, why: &str, cap: Cap| AdapterStatus {
            adapter: AdapterId::External,
            state,
            reason: Some(why.to_owned()),
            capabilities: external_capabilities(cap),
        };
        if !s.external_enabled {
            return st(
                "disabled",
                "installed browsers are off; turn them on and pick one in Settings",
                Cap::No,
            );
        }
        match s.external_executable.as_deref() {
            None => st(
                "requires_user_action",
                "no installed browser is selected in Settings",
                Cap::No,
            ),
            Some(p) if detect_executable(Some(p)).is_none() => st(
                "unavailable",
                "the selected browser program no longer exists",
                Cap::No,
            ),
            Some(p) => match self.probe_result(p) {
                Some(r) if r.ok => AdapterStatus {
                    adapter: AdapterId::External,
                    state: "available",
                    reason: None,
                    capabilities: external_capabilities(Cap::Yes),
                },
                Some(r) => st(
                    "unavailable",
                    r.reason.as_deref().unwrap_or("the DevTools probe failed"),
                    Cap::No,
                ),
                None => st(
                    "available",
                    "selected but not probed yet; use Test to prove it can be driven",
                    Cap::Unknown,
                ),
            },
        }
    }

    /// Latest probe result for a program (looked up by canonical path).
    pub fn probe_result(&self, path: &std::path::Path) -> Option<ProbeOutcome> {
        let key = std::fs::canonicalize(path).ok()?;
        lock(&self.inner.probes).get(&key).cloned()
    }

    /// The user's "probe this browser" action: starts the program once in a private profile and remembers the result.
    pub async fn probe(&self, path: &std::path::Path, consent: bool) -> ProbeOutcome {
        let outcome = probe_executable(
            path,
            &self.inner.cfg.profile_root,
            consent,
            Duration::from_secs(25),
        )
        .await;
        // A refusal for lack of consent is not a verdict on the browser.
        if (outcome.ok
            || !outcome
                .reason
                .as_deref()
                .unwrap_or("")
                .starts_with("needs consent"))
            && let Ok(key) = std::fs::canonicalize(path)
        {
            lock(&self.inner.probes).insert(key, outcome.clone());
        }
        outcome
    }

    /// Opens and closes one throw-away connection on `adapter` to prove it works (a user's "Test" action). Uses exactly
    /// the rules of a real session: an installed browser is only started when it is enabled and selected.
    pub async fn probe_adapter(
        &self,
        adapter: AdapterId,
        window_id: &str,
    ) -> Result<(), BrowserError> {
        let spec = OpenSpec {
            owner: "settings-test",
            workspace: "",
            generation: None,
            window_id,
            adapter,
            provider: None,
            auth_profile: None,
            task_id: None,
            allowed_origins: None,
            url: None,
        };
        self.admit(&spec, false)?;
        let id = self.new_id();
        self.inner.launching.fetch_add(1, Ordering::SeqCst);
        let made = self.connect(&spec, &id, None, &OpenExtras::default()).await;
        self.inner.launching.fetch_sub(1, Ordering::SeqCst);
        let conn = made?.conn;
        conn.shut().await;
        if adapter == AdapterId::Integrated
            && let Some(p) = &self.inner.integrated
            && !lock(&self.inner.sessions)
                .values()
                .any(|x| x.adapter == AdapterId::Integrated && x.window_id == window_id)
        {
            p.release(window_id).await;
        }
        Ok(())
    }

    /// Starts a session for `spec.owner` bound to `spec.generation`, optionally navigating to `spec.url`.
    pub async fn open(&self, spec: OpenSpec<'_>) -> Result<SessionInfo, BrowserError> {
        self.open_inner(spec, None, OpenExtras::default()).await
    }

    /// Like [`Self::open`], with a profile and window mode (Camoufox sessions). Naming a profile or a mode on another
    /// backend is refused: nothing is silently ignored.
    pub async fn open_with(
        &self,
        spec: OpenSpec<'_>,
        extras: OpenExtras<'_>,
    ) -> Result<SessionInfo, BrowserError> {
        self.open_inner(spec, None, extras).await
    }

    /// Starts a session on an installed browser the CALLER chose (`browser`), not the user's interactive browser
    /// settings. The per-owner session cap does not apply (the caller enforces its own); the total cap does. With a
    /// persistent profile the session is one more tab of the browser that owns it, and closing it closes only that tab.
    pub async fn open_managed(
        &self,
        spec: OpenSpec<'_>,
        browser: &ManagedBrowser,
    ) -> Result<SessionInfo, BrowserError> {
        if spec.adapter != AdapterId::External {
            return Err(BrowserError::InvalidRequest(
                "a managed browser is an installed browser".to_owned(),
            ));
        }
        self.open_inner(spec, Some(browser), OpenExtras::default())
            .await
    }

    async fn open_inner(
        &self,
        spec: OpenSpec<'_>,
        managed: Option<&ManagedBrowser>,
        extras: OpenExtras<'_>,
    ) -> Result<SessionInfo, BrowserError> {
        if spec.adapter != AdapterId::Camoufox
            && (extras.profile != ProfileChoice::Private
                || extras.headless.is_some()
                || extras.login)
        {
            return Err(BrowserError::InvalidRequest(
                "a browser profile or window mode needs the Camoufox backend".to_owned(),
            ));
        }
        if let Some(u) = spec.url {
            check_url(u)?;
            match &spec.allowed_origins {
                Some(o) if !within_origins(u, o) => {
                    return Err(BrowserError::Denied(
                        "that address is outside the origins this session may use".to_owned(),
                    ));
                }
                Some(_) => {}
                None => self.inner.net.check(u).await?,
            }
        }
        if let Some(p) = spec.auth_profile
            && (!valid_ref_name(p) || spec.adapter == AdapterId::Integrated)
        {
            return Err(BrowserError::InvalidRequest(
                "a persistent profile needs the installed-browser backend and a plain profile name"
                    .to_owned(),
            ));
        }
        self.admit(&spec, managed.is_some())?;
        let id = self.new_id();
        self.inner.launching.fetch_add(1, Ordering::SeqCst);
        let made = self.connect(&spec, &id, managed, &extras).await;
        self.inner.launching.fetch_sub(1, Ordering::SeqCst);
        let Connected {
            conn,
            profile,
            headless,
        } = made?;
        let (closing, _) = watch::channel(false);
        let session = Arc::new(Session {
            id: id.clone(),
            owner: spec.owner.to_owned(),
            workspace: spec.workspace.to_owned(),
            generation: spec.generation,
            window_id: spec.window_id.to_owned(),
            adapter: spec.adapter,
            provider: spec.provider.map(str::to_owned),
            auth_profile: spec.auth_profile.map(str::to_owned),
            task_id: spec.task_id.map(str::to_owned),
            profile,
            headless,
            allowed_origins: spec.allowed_origins.clone(),
            created_ms: now_ms(),
            last_used_ms: AtomicU64::new(now_ms()),
            conn,
            op: tokio::sync::Mutex::new(()),
            closing,
            snap_seq: AtomicU64::new(0),
            ref_seq: AtomicU64::new(0),
            gens: Mutex::default(),
            human: Mutex::default(),
        });
        lock(&self.inner.sessions).insert(id.clone(), session.clone());
        if let Some(u) = spec.url
            && let Err(e) = self.navigate(spec.owner, spec.generation, &id, u).await
        {
            self.close(spec.owner, &id).await;
            return Err(e);
        }
        self.describe(&session).await
    }

    fn new_id(&self) -> String {
        let n = self.inner.seq.fetch_add(1, Ordering::SeqCst);
        let nonce =
            std::hash::BuildHasher::hash_one(&std::collections::hash_map::RandomState::new(), n);
        format!("br-{nonce:08x}")
    }

    /// Limits, and one browser per persistent profile (Chromium locks a profile directory).
    fn admit(&self, spec: &OpenSpec<'_>, skip_owner_cap: bool) -> Result<(), BrowserError> {
        let s = lock(&self.inner.sessions);
        let launching = usize::try_from(self.inner.launching.load(Ordering::SeqCst)).unwrap_or(0);
        if s.len() + launching >= self.inner.cfg.max_sessions {
            return Err(BrowserError::Capacity(format!(
                "at most {} browser sessions may be open at once; close one first",
                self.inner.cfg.max_sessions
            )));
        }
        if !skip_owner_cap
            && s.values().filter(|x| x.owner == spec.owner).count() >= self.inner.cfg.max_per_owner
        {
            return Err(BrowserError::Capacity(format!(
                "you already have {} browser sessions open; close one first",
                self.inner.cfg.max_per_owner
            )));
        }
        if let Some(p) = spec.auth_profile
            && s.values()
                .any(|x| x.auth_profile.as_deref() == Some(p) && x.adapter == spec.adapter)
        {
            return Err(BrowserError::Capacity(
                "that provider profile is already open in another session".to_owned(),
            ));
        }
        Ok(())
    }

    /// The tab of a managed session: a new tab of the browser that owns the persistent profile, or a throw-away browser.
    async fn connect_managed(
        &self,
        browser: &ManagedBrowser,
        id: &str,
    ) -> Result<Connection, BrowserError> {
        let exe = browser
            .exe
            .as_deref()
            .and_then(|p| detect_executable(Some(p)))
            .or_else(|| {
                if browser.exe.is_none() {
                    detect_executable(None)
                } else {
                    None
                }
            });
        let Some(dir) = browser.user_data_dir.clone() else {
            let exe = exe.ok_or_else(|| {
                BrowserError::Unavailable("no usable installed browser was found".to_owned())
            })?;
            return launch_external(ExternalLaunch {
                exe: &exe,
                dir: self.inner.cfg.profile_root.join(id),
                keep_dir: false,
                headless: browser.headless,
                startup: Duration::from_secs(25),
            })
            .await;
        };
        // The directory exists before it is keyed, so every call computes the same canonical key.
        tokio::fs::create_dir_all(&dir).await.map_err(|_| {
            BrowserError::Failed("could not create the browser profile directory".to_owned())
        })?;
        let key = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        let ws = {
            let mut g = self.inner.shared.lock().await;
            let alive = match g.get(&key) {
                Some(b) => b.reachable().await,
                None => false,
            };
            if !alive {
                // Drop a dead entry (its process is already gone) before attaching to or starting the profile's owner.
                g.remove(&key);
                let record = self
                    .inner
                    .cfg
                    .profile_root
                    .join("endpoints")
                    .join(record_name(&key));
                let b = open_shared(
                    exe.as_deref(),
                    &dir,
                    &record,
                    browser.headless,
                    Duration::from_secs(30),
                )
                .await?;
                g.insert(key.clone(), b);
            }
            g.get(&key).map(|b| b.ws.clone()).unwrap_or_default()
        };
        connect_integrated(&ws).await
    }

    async fn connect(
        &self,
        spec: &OpenSpec<'_>,
        id: &str,
        managed: Option<&ManagedBrowser>,
        extras: &OpenExtras<'_>,
    ) -> Result<Connected, BrowserError> {
        let plain = |conn: Conn| Connected {
            conn,
            profile: None,
            headless: None,
        };
        if let Some(b) = managed {
            return self.connect_managed(b, id).await.map(Conn::Cdp).map(plain);
        }
        match spec.adapter {
            AdapterId::Integrated => {
                let provider = self.inner.integrated.as_ref().ok_or_else(|| {
                    BrowserError::Unavailable(
                        "the Integrated Browser needs an editor window; none is connected. Nothing else is started in its place."
                            .to_owned(),
                    )
                })?;
                let ws = tokio::time::timeout(
                    Duration::from_secs(20),
                    provider.acquire(spec.window_id),
                )
                .await
                .map_err(|_| {
                    BrowserError::Unavailable("the editor did not provide the Integrated Browser in time".to_owned())
                })?
                .map_err(|e| {
                    BrowserError::Unavailable(format!(
                        "{e}. The Integrated Browser needs a recent VS Code with its browser debug route; no other browser is started in its place."
                    ))
                })?;
                connect_integrated(&ws).await.map(Conn::Cdp).map(plain)
            }
            AdapterId::Camoufox => {
                let st = self.settings();
                let exe = st
                    .camoufox_executable
                    .clone()
                    .filter(|p| p.is_file())
                    .ok_or_else(|| {
                        BrowserError::Unavailable(
                            "the Camoufox browser is not installed yet. Install it in Runtimes & Assets; nothing else is started in its place."
                                .to_owned(),
                        )
                    })?;
                self.connect_camoufox(spec, extras, exe, st.headless).await
            }
            AdapterId::External => {
                let st = self.settings();
                if !st.external_enabled {
                    return Err(BrowserError::Unavailable(
                        "installed browsers are turned off. Turn them on and choose one in Settings; nothing is started without that."
                            .to_owned(),
                    ));
                }
                let exe = st
                    .external_executable
                    .as_deref()
                    .and_then(|p| detect_executable(Some(p)))
                    .ok_or_else(|| {
                        BrowserError::Unavailable(
                            "no usable installed browser is selected in Settings".to_owned(),
                        )
                    })?;
                let (dir, keep) = match spec.auth_profile {
                    Some(p) => (self.inner.cfg.profile_root.join("auth").join(p), true),
                    None => (self.inner.cfg.profile_root.join(id), false),
                };
                launch_external(ExternalLaunch {
                    exe: &exe,
                    dir,
                    keep_dir: keep,
                    headless: st.headless,
                    startup: Duration::from_secs(25),
                })
                .await
                .map(Conn::Cdp)
                .map(plain)
            }
        }
    }

    /// Resolves the profile and mode of a Camoufox session, takes the profile's lease and starts the browser.
    async fn connect_camoufox(
        &self,
        spec: &OpenSpec<'_>,
        extras: &OpenExtras<'_>,
        exe: PathBuf,
        host_headless: bool,
    ) -> Result<Connected, BrowserError> {
        let pm = &self.inner.profiles;
        let choice = match (extras.profile, spec.auth_profile) {
            (ProfileChoice::Private, Some(name)) => ProfileChoice::Managed(name),
            (other, _) => other,
        };
        let mode = |default, allow| {
            effective_headless(default, allow, extras.headless, extras.login, host_headless)
                .map_err(profile_failure)
        };
        let (rec, headless, lease): (Option<ProfileRecord>, bool, ProfileLease) = match choice {
            ProfileChoice::Private => {
                if extras.login {
                    return Err(BrowserError::InvalidRequest(
                        "a sign-in needs a durable profile; a private profile is deleted when the session ends"
                            .to_owned(),
                    ));
                }
                let headless = mode(self.settings().private_headless, true)?;
                let (pid, dir, lease) = pm.new_private().map_err(profile_failure)?;
                let conn = self
                    .start_camoufox(exe, dir, false, headless, lease, extras.main_world)
                    .await?;
                return Ok(Connected {
                    conn,
                    profile: Some((pid, ProfileKind::ToolPrivate)),
                    headless: Some(headless),
                });
            }
            ProfileChoice::Persisted(pid) => {
                let rec = pm
                    .authorize_tool(pid, spec.owner)
                    .map_err(profile_failure)?;
                let headless = mode(rec.headless, rec.allow_mode_override)?;
                let lease = pm.acquire(&rec.id).map_err(profile_failure)?;
                (Some(rec), headless, lease)
            }
            ProfileChoice::Managed(name) => {
                let rec = pm.managed(name).map_err(profile_failure)?;
                let headless = mode(rec.headless, rec.allow_mode_override)?;
                let conn = self
                    .join_managed(&rec, exe, headless, extras.main_world)
                    .await?;
                return Ok(Connected {
                    conn,
                    profile: Some((rec.id, rec.kind)),
                    headless: Some(headless),
                });
            }
        };
        let rec = rec.ok_or_else(|| BrowserError::Failed("no profile".to_owned()))?;
        let dir = pm.dir_of(&rec);
        let conn = self
            .start_camoufox(exe, dir, true, headless, lease, extras.main_world)
            .await?;
        Ok(Connected {
            conn,
            profile: Some((rec.id, rec.kind)),
            headless: Some(headless),
        })
    }

    /// One more window of the browser that owns a provider profile, started when none runs. A running browser keeps
    /// the window mode it started with: a request that needs the other mode (a visible sign-in while agents run in
    /// the background, or the reverse) is refused instead of changing what the person sees.
    async fn join_managed(
        &self,
        rec: &ProfileRecord,
        exe: PathBuf,
        headless: bool,
        main_world: bool,
    ) -> Result<Conn, BrowserError> {
        let mut map = self.inner.cf_shared.lock().await;
        if let Some(existing) = map.get(&rec.id).cloned() {
            match existing.join(headless, main_world) {
                Join::Joined => {
                    drop(map);
                    return shared_conn(existing, None).await;
                }
                Join::Mismatch { headless: running } => {
                    return Err(BrowserError::Capacity(format!(
                        "that provider profile is already open in a {} window; finish that use first",
                        if running { "background" } else { "visible" }
                    )));
                }
                Join::Gone => {
                    existing.wait_gone().await;
                    map.remove(&rec.id);
                }
            }
        }
        let lease = self
            .inner
            .profiles
            .acquire(&rec.id)
            .map_err(profile_failure)?;
        let (shared, first) = start_shared(CfLaunch {
            exe,
            profile: self.inner.profiles.dir_of(rec),
            keep_profile: true,
            headless,
            lease,
            main_world,
            env: std::collections::BTreeMap::new(),
            proxy: self.filter_proxy().await?,
        })
        .await?;
        let Join::Joined = shared.join(headless, main_world) else {
            shared.retire().await;
            return Err(BrowserError::Failed(
                "the Camoufox browser ended while it was starting".to_owned(),
            ));
        };
        map.insert(rec.id.clone(), shared.clone());
        drop(map);
        shared_conn(shared, Some(first)).await
    }

    async fn start_camoufox(
        &self,
        exe: PathBuf,
        profile: PathBuf,
        keep_profile: bool,
        headless: bool,
        lease: ProfileLease,
        main_world: bool,
    ) -> Result<Conn, BrowserError> {
        launch_camoufox(CfLaunch {
            exe,
            profile,
            keep_profile,
            headless,
            lease,
            main_world,
            env: std::collections::BTreeMap::new(),
            proxy: self.filter_proxy().await?,
        })
        .await
    }

    /// The filtering proxy a new Camoufox browser is pointed at (none while private networks are allowed: the browser then
    /// connects directly).
    async fn filter_proxy(&self) -> Result<Option<std::net::SocketAddr>, BrowserError> {
        if self.inner.net.allows_private() {
            return Ok(None);
        }
        let proxy = self
            .inner
            .proxy
            .get_or_try_init(|| PinProxy::start(self.inner.net.clone()))
            .await
            .map_err(|_| {
                BrowserError::Failed("the destination filter could not start".to_owned())
            })?;
        Ok(Some(proxy.addr()))
    }

    /// The destination policy, for tests that need one local origin next to refused ones.
    #[doc(hidden)]
    pub fn net_guard(&self) -> &NetGuard {
        &self.inner.net
    }

    pub(crate) fn live(&self, s: &Session) -> Result<(), BrowserError> {
        if *s.closing.borrow() {
            return Err(BrowserError::Cancelled);
        }
        if let Some(g) = s.generation
            && (self.inner.current)() != Some(g)
        {
            return Err(BrowserError::Stale);
        }
        if s.conn.is_closed() {
            return Err(BrowserError::Crashed);
        }
        Ok(())
    }

    /// The fence immediately before a side effect: the generation must STILL be the active one.
    pub(crate) async fn fence_effect(&self, s: &Session) -> Result<(), BrowserError> {
        match self.live(s) {
            Ok(()) => {
                s.last_used_ms.store(now_ms(), Ordering::Relaxed);
                Ok(())
            }
            Err(e) => {
                if matches!(e, BrowserError::Stale | BrowserError::Crashed) {
                    self.close(&s.owner, &s.id).await;
                }
                Err(e)
            }
        }
    }

    /// Looks a session up for `owner`; other callers' sessions and unknown ids are indistinguishable.
    pub(crate) async fn session(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<Arc<Session>, BrowserError> {
        let s = lock(&self.inner.sessions).get(id).cloned();
        let unknown = || BrowserError::InvalidRequest("no such browser session".to_owned());
        let s = s.filter(|s| s.owner == owner).ok_or_else(unknown)?;
        if s.generation != generation {
            self.close(owner, id).await;
            return Err(BrowserError::Stale);
        }
        self.fence_effect(&s).await?;
        Ok(s)
    }

    pub(crate) async fn lock_op<'a>(
        &self,
        s: &'a Session,
    ) -> Result<tokio::sync::MutexGuard<'a, ()>, BrowserError> {
        let mut rx = s.closing.subscribe();
        if *rx.borrow() {
            return Err(BrowserError::Cancelled);
        }
        tokio::select! {
            g = s.op.lock() => {
                if *s.closing.borrow() {
                    Err(BrowserError::Cancelled)
                } else if lock(&s.human).is_some() {
                    Err(BrowserError::Denied(
                        "a person is controlling this browser from the editor; ask them to release control".to_owned(),
                    ))
                } else {
                    Ok(g)
                }
            }
            _ = rx.changed() => Err(BrowserError::Cancelled),
        }
    }

    pub(crate) async fn eval(&self, s: &Session, expression: &str) -> Result<String, BrowserError> {
        let r = s
            .conn
            .eval(expression, false, CALL)
            .await
            .map_err(|e| self.failed(s, &e, false))?;
        if r.get("exceptionDetails").is_some() {
            return Err(BrowserError::Failed(
                "the page rejected the operation".to_owned(),
            ));
        }
        Ok(r["result"]["value"].as_str().unwrap_or_default().to_owned())
    }

    /// Maps a DevTools failure. A timeout of an effectful step is `Uncertain`: it may have happened.
    pub(crate) fn failed(&self, s: &Session, e: &str, effect: bool) -> BrowserError {
        if s.conn.is_closed() {
            BrowserError::Crashed
        } else if e.ends_with("timed out") {
            if effect {
                BrowserError::Uncertain(format!(
                    "the browser did not confirm an action in time; it may or may not have happened ({e})"
                ))
            } else {
                BrowserError::Timeout(e.to_owned())
            }
        } else {
            BrowserError::Failed(e.to_owned())
        }
    }

    /// Reads the page address and title, and enforces the session's origin policy: a provider session that ended up
    /// outside its allowed origins (a redirect, a link) is closed and the operation is denied.
    pub(crate) async fn describe(&self, s: &Session) -> Result<SessionInfo, BrowserError> {
        let v = self
            .eval(
                s,
                "JSON.stringify({url: location.href, title: document.title})",
            )
            .await?;
        let v: Value = serde_json::from_str(&v).unwrap_or_default();
        let url = v["url"].as_str().unwrap_or("");
        match &s.allowed_origins {
            Some(allowed) if !within_origins(url, allowed) => {
                self.close(&s.owner, &s.id).await;
                return Err(BrowserError::Denied(
                    "the page left the origins this session may use; the session was closed"
                        .to_owned(),
                ));
            }
            Some(_) => {}
            // The address the page ENDED on (after redirects and scripts) is judged again: a page that landed on a
            // private destination is blanked and refused.
            None => {
                if let Err(e) = self.inner.net.check(url).await {
                    let _ = s.conn.navigate("about:blank").await;
                    return Err(e);
                }
            }
        }
        Ok(SessionInfo {
            id: s.id.clone(),
            tab_id: s.conn.target(),
            profile_id: s.profile.as_ref().map(|(i, _)| i.clone()),
            url: strip_query(url),
            title: v["title"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(200)
                .collect(),
            adapter: s.adapter,
            provider: s.provider.clone(),
        })
    }

    /// Navigates and waits for the load event (at most 30 s).
    pub async fn navigate(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        url: &str,
    ) -> Result<SessionInfo, BrowserError> {
        self.navigate_in(&Tgt::new(owner, generation, id), url)
            .await
    }

    /// Like [`Self::navigate`], in the named tab.
    pub async fn navigate_in(&self, t: &Tgt<'_>, url: &str) -> Result<SessionInfo, BrowserError> {
        check_url(url)?;
        let s = self.session(t.owner, t.generation, t.session).await?;
        if let Some(allowed) = &s.allowed_origins
            && !within_origins(url, allowed)
        {
            return Err(BrowserError::Denied(
                "that address is outside the origins this session may use".to_owned(),
            ));
        }
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        self.navigate_active(&s, url).await
    }

    /// Navigates the active tab; the caller holds the operation lock and checked the URL and origins.
    pub(crate) async fn navigate_active(
        &self,
        s: &Session,
        url: &str,
    ) -> Result<SessionInfo, BrowserError> {
        if s.allowed_origins.is_none() {
            self.inner.net.check(url).await?;
        }
        self.fence_effect(s).await?;
        // Mark the current document: the new one will not carry the mark, which tells "the new page is loaded" apart
        // from "the old page is still the one reporting `complete`" (a same-URL navigation or a not-yet-committed one).
        let marked = self
            .eval(s, "(() => { window.__cmNav = 1; return 'ok'; })()")
            .await
            .is_ok();
        let r = s
            .conn
            .navigate(url)
            .await
            .map_err(|e| self.failed(s, &e, true))?;
        if r.get("errorText").is_some() {
            return Err(BrowserError::Failed(
                "the page could not be loaded".to_owned(),
            ));
        }
        // The editor's DevTools proxy does not forward protocol events, so completion is read from the page itself.
        let cross_document = marked && r.get("loaderId").is_some();
        self.wait_loaded(s, cross_document).await?;
        self.describe(s).await
    }

    /// Waits (at most 30 s) until the document that `Page.navigate` committed has finished loading.
    async fn wait_loaded(&self, s: &Session, new_document: bool) -> Result<(), BrowserError> {
        let deadline = Instant::now() + Duration::from_secs(30);
        let probe = if new_document {
            "window.__cmNav ? 'stale' : document.readyState"
        } else {
            "document.readyState"
        };
        loop {
            let state = self.eval(s, probe).await?;
            if state == "complete" || Instant::now() >= deadline {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Makes `tab` the one operations act on (the session's active tab when `None`). Only a Camoufox session has more
    /// than one tab; the other backends accept just their own.
    pub(crate) fn select_tab(&self, s: &Session, tab: Option<&str>) -> Result<(), BrowserError> {
        let Some(tab) = tab else { return Ok(()) };
        match &s.conn {
            Conn::Camoufox(c) => {
                if c.set_active(tab) {
                    Ok(())
                } else {
                    Err(BrowserError::InvalidRequest(
                        "no such tab in this session".to_owned(),
                    ))
                }
            }
            Conn::Cdp(_) => {
                if tab == s.conn.target() {
                    Ok(())
                } else {
                    Err(BrowserError::InvalidRequest(
                        "this browser backend has one tab per session".to_owned(),
                    ))
                }
            }
        }
    }

    /// Text and interactive elements of the page. The content is UNTRUSTED input from the web.
    pub async fn snapshot(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<Snapshot, BrowserError> {
        self.snapshot_in(&Tgt::new(owner, generation, id), 0, false)
            .await
    }

    /// Like [`Self::snapshot`], in the named tab, with text paging (`offset` characters in) and optional element boxes.
    /// Takes a new snapshot generation: references of every earlier snapshot of the tab stop working.
    pub async fn snapshot_in(
        &self,
        t: &Tgt<'_>,
        offset: usize,
        annotate: bool,
    ) -> Result<Snapshot, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let g = s.next_gen();
        let raw = self
            .eval(
                &s,
                &snapshot_js(g, s.ref_start(), offset, 200, true, annotate),
            )
            .await?;
        let mut v: Value = serde_json::from_str(&raw)
            .map_err(|_| BrowserError::Failed("unreadable page snapshot".to_owned()))?;
        s.set_gen(g);
        s.advance_refs(&v);
        v["url"] = json!(strip_query(v["url"].as_str().unwrap_or("")));
        v["tabId"] = json!(s.conn.target());
        v["generation"] = json!(g);
        Ok(v)
    }

    /// Resolves an element by reference or selector and reports its centre and identity.
    pub(crate) async fn locate(&self, s: &Session, pick: Pick<'_>) -> Result<Value, BrowserError> {
        let target = match pick {
            Pick::Ref(r) => {
                if !valid_ref(r) {
                    return Err(BrowserError::InvalidRequest(
                        "ref must come from a snapshot (for example e3)".to_owned(),
                    ));
                }
                let g = s.gen_of();
                if g == 0 {
                    return Err(BrowserError::InvalidRequest(
                        "this tab has no snapshot yet; take a browser_snapshot first".to_owned(),
                    ));
                }
                ElementRef::Ref(r, g)
            }
            Pick::Selector(sel) => {
                valid_selector(sel)?;
                ElementRef::Selector(sel)
            }
            Pick::Point(..) => {
                return Err(BrowserError::InvalidRequest(
                    "a point is not an element".to_owned(),
                ));
            }
        };
        let v: Value =
            serde_json::from_str(&self.eval(s, &locate_js(target)).await?).unwrap_or_default();
        if let Some(m) = v["message"].as_str() {
            return Err(BrowserError::InvalidRequest(m.to_owned()));
        }
        Ok(v)
    }

    pub(crate) async fn mouse(
        &self,
        s: &Session,
        kind: &str,
        x: f64,
        y: f64,
    ) -> Result<(), BrowserError> {
        self.fence_effect(s).await?;
        s.conn
            .mouse(kind, x, y)
            .await
            .map_err(|e| self.failed(s, &e, true))
    }

    /// Clicks an element of the latest snapshot with real mouse events.
    pub async fn click(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        reference: &str,
    ) -> Result<SessionInfo, BrowserError> {
        self.click_in(
            &Tgt::new(owner, generation, id),
            Pick::Ref(reference),
            None,
            None,
        )
        .await
    }

    /// Clicks a reference, a visible selector match or exact viewport coordinates with real mouse events. With
    /// `expected_role` and/or `expected_name` the click is refused unless the resolved element is that one.
    pub async fn click_in(
        &self,
        t: &Tgt<'_>,
        pick: Pick<'_>,
        expected_role: Option<&str>,
        expected_name: Option<&str>,
    ) -> Result<SessionInfo, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let (x, y) = if let Pick::Point(x, y) = pick {
            if expected_role.is_some() || expected_name.is_some() {
                return Err(BrowserError::InvalidRequest(
                    "an expected role or name needs a ref or a selector, not coordinates"
                        .to_owned(),
                ));
            }
            (x, y)
        } else {
            let at = self.locate(&s, pick).await?;
            if at["disabled"] == true {
                return Err(BrowserError::InvalidRequest(
                    "that element is disabled".to_owned(),
                ));
            }
            let norm = |v: &str| {
                v.split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .to_lowercase()
            };
            if let Some(role) = expected_role
                && norm(role) != norm(at["role"].as_str().unwrap_or(""))
            {
                return Err(BrowserError::InvalidRequest(format!(
                    "the element's role is \"{}\", not \"{role}\"; take a new snapshot",
                    at["role"]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(40)
                        .collect::<String>()
                )));
            }
            if let Some(name) = expected_name
                && norm(name) != norm(at["name"].as_str().unwrap_or(""))
            {
                return Err(BrowserError::InvalidRequest(
                    "the element's accessible name is not the expected one; take a new snapshot"
                        .to_owned(),
                ));
            }
            (
                at["x"].as_f64().unwrap_or(0.0),
                at["y"].as_f64().unwrap_or(0.0),
            )
        };
        self.mouse(&s, "mouseMoved", x, y).await?;
        self.mouse(&s, "mousePressed", x, y).await?;
        self.mouse(&s, "mouseReleased", x, y).await?;
        tokio::time::sleep(Duration::from_millis(400)).await;
        self.describe(&s).await
    }

    /// Types into an input of the latest snapshot. Password fields are refused: signing in is the user's job.
    pub async fn type_text(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        reference: &str,
        text: &str,
        submit: bool,
    ) -> Result<SessionInfo, BrowserError> {
        self.type_in(
            &Tgt::new(owner, generation, id),
            Pick::Ref(reference),
            text,
            submit,
        )
        .await
    }

    /// Types into the element a reference or selector names. Password fields are refused.
    pub async fn type_in(
        &self,
        t: &Tgt<'_>,
        pick: Pick<'_>,
        text: &str,
        submit: bool,
    ) -> Result<SessionInfo, BrowserError> {
        if text.len() > 4000 {
            return Err(BrowserError::InvalidRequest(
                "text is limited to 4000 bytes".to_owned(),
            ));
        }
        match pick {
            Pick::Ref(r) if !valid_ref(r) => {
                return Err(BrowserError::InvalidRequest(
                    "ref must come from a snapshot (for example e3)".to_owned(),
                ));
            }
            Pick::Selector(sel) => valid_selector(sel)?,
            Pick::Point(..) => {
                return Err(BrowserError::InvalidRequest(
                    "typing needs a ref or a selector".to_owned(),
                ));
            }
            Pick::Ref(_) => {}
        }
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let at = self.locate(&s, pick).await?;
        if at["password"] == true {
            return Err(BrowserError::Refused(
                "typing into password fields is refused: sign in yourself in the browser window"
                    .to_owned(),
            ));
        }
        let target = match pick {
            Pick::Ref(r) => ElementRef::Ref(r, s.gen_of()),
            Pick::Selector(sel) => ElementRef::Selector(sel),
            Pick::Point(..) => unreachable!("rejected above"),
        };
        let f: Value =
            serde_json::from_str(&self.eval(&s, &focus_js(target)).await?).unwrap_or_default();
        match f["error"].as_str() {
            Some("password") => {
                return Err(BrowserError::Refused(
                    "typing into password fields is refused: sign in yourself in the browser window"
                        .to_owned(),
                ));
            }
            Some(_) => {
                return Err(BrowserError::InvalidRequest(
                    f["message"]
                        .as_str()
                        .unwrap_or("no such element")
                        .to_owned(),
                ));
            }
            None => {}
        }
        self.fence_effect(&s).await?;
        s.conn
            .insert_text(text)
            .await
            .map_err(|e| self.failed(&s, &e, true))?;
        if submit {
            for down in [true, false] {
                self.fence_effect(&s).await?;
                s.conn
                    .key_enter(down)
                    .await
                    .map_err(|e| self.failed(&s, &e, true))?;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        self.describe(&s).await
    }

    /// PNG of the visible page, base64-encoded.
    pub async fn screenshot(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<String, BrowserError> {
        self.screenshot_in(&Tgt::new(owner, generation, id), false)
            .await
    }

    /// PNG of the viewport, or of the whole scrollable page with `full_page`, of the named tab.
    pub async fn screenshot_in(
        &self,
        t: &Tgt<'_>,
        full_page: bool,
    ) -> Result<String, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        s.conn
            .screenshot(full_page)
            .await
            .map_err(|e| self.failed(&s, &e, false))
    }

    /// OS process id of a session's browser (for health checks and tests); none for Integrated Browser tabs.
    pub fn process_id(&self, owner: &str, id: &str) -> Option<u32> {
        lock(&self.inner.sessions)
            .get(id)
            .filter(|s| s.owner == owner)
            .and_then(|s| s.conn.pid())
    }

    /// The caller's open sessions.
    pub fn list(&self, owner: &str) -> Vec<String> {
        let mut v: Vec<String> = lock(&self.inner.sessions)
            .values()
            .filter(|s| s.owner == owner)
            .map(|s| s.id.clone())
            .collect();
        v.sort();
        v
    }

    /// A session by id, whoever owns it (only for the editor user's own window: never exposed to MCP callers).
    pub(crate) fn session_by_id(&self, id: &str) -> Option<Arc<Session>> {
        lock(&self.inner.sessions).get(id).cloned()
    }

    /// The session limits: all sessions at once, and one caller's sessions.
    #[must_use]
    pub fn limits(&self) -> (usize, usize) {
        (self.inner.cfg.max_sessions, self.inner.cfg.max_per_owner)
    }

    /// Open sessions of everyone (editor-user view and tests).
    pub fn count(&self) -> usize {
        lock(&self.inner.sessions).len()
    }

    /// Registry rows of everyone, for the editor user's diagnostics (never exposed to MCP callers).
    pub fn summaries(&self) -> Vec<SessionSummary> {
        let mut v: Vec<SessionSummary> = lock(&self.inner.sessions)
            .values()
            .map(|s| SessionSummary {
                id: s.id.clone(),
                owner: s.owner.clone(),
                workspace: s.workspace.clone(),
                generation: s.generation,
                window_id: s.window_id.clone(),
                adapter: s.adapter,
                provider: s.provider.clone(),
                auth_profile: s.auth_profile.clone(),
                task_id: s.task_id.clone(),
                tab_id: s.conn.target(),
                tab_ids: s.conn.tab_ids(),
                profile_id: s.profile.as_ref().map(|(i, _)| i.clone()),
                profile_kind: s.profile.as_ref().map(|(_, k)| *k),
                headless: s.headless,
                created_ms: s.created_ms,
                last_used_ms: s.last_used_ms.load(Ordering::Relaxed),
                status: if *s.closing.borrow() {
                    "closing"
                } else {
                    "ready"
                },
                capabilities: match s.adapter {
                    AdapterId::Integrated => integrated_capabilities(Cap::Yes),
                    AdapterId::External => external_capabilities(Cap::Yes),
                    AdapterId::Camoufox => camoufox_capabilities(Cap::Yes),
                },
            })
            .collect();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }

    /// Closes a session of `owner`. Unknown ids are ignored. Operations still waiting on it are cancelled.
    pub async fn close(&self, owner: &str, id: &str) {
        let s = {
            let mut m = lock(&self.inner.sessions);
            if m.get(id).is_some_and(|s| s.owner == owner) {
                m.remove(id)
            } else {
                None
            }
        };
        if let Some(s) = s {
            self.shut(&s).await;
        }
    }

    async fn shut(&self, s: &Session) {
        s.closing.send_replace(true);
        s.conn.shut().await;
        if s.adapter == AdapterId::Integrated
            && let Some(p) = &self.inner.integrated
            && !lock(&self.inner.sessions)
                .values()
                .any(|x| x.adapter == AdapterId::Integrated && x.window_id == s.window_id)
        {
            p.release(&s.window_id).await;
        }
    }

    /// Closes every workspace-bound session whose generation differs from `current` (all of them when `None`). Login-owned
    /// contexts belong to the user and stay.
    pub async fn fence(&self, current: Option<u64>) {
        let stale: Vec<Arc<Session>> = {
            let mut m = lock(&self.inner.sessions);
            let ids: Vec<String> = m
                .values()
                .filter(|s| s.generation.is_some_and(|g| Some(g) != current))
                .map(|s| s.id.clone())
                .collect();
            ids.iter().filter_map(|i| m.remove(i)).collect()
        };
        for s in stale {
            self.shut(&s).await;
        }
    }

    /// Closes everything, login-owned contexts included (the gateway is going away).
    /// (Disposable profiles go with their sessions; durable ones are never touched.)
    pub async fn shutdown(&self) {
        let all: Vec<Arc<Session>> = lock(&self.inner.sessions).drain().map(|(_, s)| s).collect();
        for s in all {
            self.shut(&s).await;
        }
    }

    /// Stops persistent-profile browsers THIS process launched (the gateway is going away). A browser that was only
    /// attached to is left running.
    pub async fn stop_shared(&self) {
        let all: Vec<SharedBrowser> = self
            .inner
            .shared
            .lock()
            .await
            .drain()
            .map(|(_, b)| b)
            .collect();
        for b in all {
            b.stop().await;
        }
    }

    /// Reads one fixed, read-only script's JSON answer from a session's page. Only a compile-time string can be run (no
    /// caller-supplied script), the answer is bounded, and the session's owner and scope apply as for every operation.
    pub async fn observe(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        script: &'static str,
    ) -> Result<Value, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        let raw = self.eval(&s, script).await?;
        if raw.len() > 2048 {
            return Err(BrowserError::Failed(
                "the page answer was too large".to_owned(),
            ));
        }
        serde_json::from_str(&raw)
            .map_err(|_| BrowserError::Failed("unreadable page answer".to_owned()))
    }

    /// Runs a script in a session's page and returns its JSON value (a returned promise is awaited). Meant for
    /// in-process page drivers (`codemcp-web-agent`) that compose their own scripts; no MCP-reachable path takes a
    /// caller-supplied script. Owner, generation and liveness are re-checked exactly as for every other operation, the
    /// answer is bounded by `max_bytes`, and a timeout is `Uncertain` because the script may have clicked something.
    pub async fn evaluate_value(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        expression: &str,
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<Value, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        let r = s
            .conn
            .eval(expression, true, timeout)
            .await
            .map_err(|e| self.failed(&s, &e, true))?;
        if let Some(ex) = r.get("exceptionDetails") {
            let text = ex["exception"]["description"]
                .as_str()
                .or_else(|| ex["text"].as_str())
                .unwrap_or("the page rejected the operation");
            return Err(BrowserError::Failed(text.chars().take(300).collect()));
        }
        let v = r["result"]["value"].clone();
        if v.to_string().len() > max_bytes {
            return Err(BrowserError::Failed(
                "the page answer was too large".to_owned(),
            ));
        }
        Ok(v)
    }

    /// Types `text` into the focused element with real input events (`Input.insertText`). Like
    /// [`Self::evaluate_value`]: only in-process page drivers compose what is typed. Fenced like every effect.
    pub async fn insert_text_value(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
        text: &str,
    ) -> Result<(), BrowserError> {
        if text.len() > 256 * 1024 {
            return Err(BrowserError::InvalidRequest(
                "text is limited to 256 KiB".to_owned(),
            ));
        }
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        self.fence_effect(&s).await?;
        s.conn
            .insert_text(text)
            .await
            .map_err(|e| self.failed(&s, &e, true))
    }

    /// Presses and releases Enter in the focused element with real key events. Like
    /// [`Self::insert_text_value`], for in-process page drivers only.
    pub async fn press_enter(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<(), BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        for down in [true, false] {
            self.fence_effect(&s).await?;
            s.conn
                .key_enter(down)
                .await
                .map_err(|e| self.failed(&s, &e, true))?;
        }
        Ok(())
    }

    /// Ids of the sessions that talk to `provider` (any owner), for the user's own views and for revocation.
    pub fn provider_sessions(&self, provider: &str) -> Vec<String> {
        let mut v: Vec<String> = lock(&self.inner.sessions)
            .values()
            .filter(|s| s.provider.as_deref() == Some(provider))
            .map(|s| s.id.clone())
            .collect();
        v.sort();
        v
    }

    /// Closes every session that talks to `provider` (sign-out of the product, not of the website).
    pub async fn close_provider(&self, provider: &str) {
        let gone: Vec<Arc<Session>> = {
            let mut m = lock(&self.inner.sessions);
            let ids: Vec<String> = m
                .values()
                .filter(|s| s.provider.as_deref() == Some(provider))
                .map(|s| s.id.clone())
                .collect();
            ids.iter().filter_map(|i| m.remove(i)).collect()
        };
        for s in gone {
            self.shut(&s).await;
        }
    }

    /// Ids of the sessions running on a profile (any owner), for the user's own views.
    pub fn profile_sessions(&self, profile_id: &str) -> Vec<String> {
        let mut v: Vec<String> = lock(&self.inner.sessions)
            .values()
            .filter(|s| s.profile.as_ref().is_some_and(|(i, _)| i == profile_id))
            .map(|s| s.id.clone())
            .collect();
        v.sort();
        v
    }

    /// Closes the sessions running on a profile, of one principal or of everyone. Returns their ids.
    pub async fn close_profile_sessions(
        &self,
        profile_id: &str,
        principal: Option<&str>,
    ) -> Vec<String> {
        let gone: Vec<Arc<Session>> = {
            let mut m = lock(&self.inner.sessions);
            let ids: Vec<String> = m
                .values()
                .filter(|s| {
                    s.profile.as_ref().is_some_and(|(i, _)| i == profile_id)
                        && principal.is_none_or(|p| s.owner == p)
                })
                .map(|s| s.id.clone())
                .collect();
            ids.iter().filter_map(|i| m.remove(i)).collect()
        };
        let ids = gone.iter().map(|s| s.id.clone()).collect();
        for s in gone {
            self.shut(&s).await;
        }
        ids
    }

    /// Takes a profile away from a principal and ends the sessions that used it. Returns the profile and the ids of
    /// the sessions that were closed.
    pub async fn revoke_profile(
        &self,
        profile_id: &str,
        principal: &str,
    ) -> Result<(ProfileRecord, Vec<String>), ProfileError> {
        let rec = self.inner.profiles.revoke(profile_id, principal)?;
        let closed = self
            .close_profile_sessions(profile_id, Some(principal))
            .await;
        Ok((rec, closed))
    }

    /// Changes a profile's default mode. A running browser keeps its mode: the change applies the next time the profile
    /// is opened, or now when `restart` is set, which CLOSES its live sessions (open tabs and unsaved page state are
    /// lost; cookies and storage on disk stay). Returns the profile and the ids of the sessions that were closed.
    pub async fn set_profile_mode(
        &self,
        profile_id: &str,
        headless: Option<bool>,
        allow_override: Option<bool>,
        restart: bool,
    ) -> Result<(ProfileRecord, Vec<String>), ProfileError> {
        let rec = self
            .inner
            .profiles
            .set_mode(profile_id, headless, allow_override)?;
        let closed = if restart {
            self.close_profile_sessions(profile_id, None).await
        } else {
            Vec::new()
        };
        Ok((rec, closed))
    }

    /// Deletes a `tool-persisted` profile and its data (the user confirmed). Refused while a browser owns it.
    pub fn delete_profile(&self, profile_id: &str) -> Result<(), ProfileError> {
        self.inner.profiles.delete_persisted(profile_id)
    }

    /// Whether a session exists and is still alive (closing the tab or the browser by hand ends it).
    pub fn is_alive(&self, id: &str) -> bool {
        lock(&self.inner.sessions)
            .get(id)
            .is_some_and(|s| !s.conn.is_closed() && !*s.closing.borrow())
    }

    /// Whether the session's page still exists: a closed browser ends its connection; a closed editor tab only removes
    /// the target, so the Integrated Browser is asked whether the tab is still there.
    async fn page_exists(&self, s: &Session) -> bool {
        s.conn.page_exists(s.adapter == AdapterId::Integrated).await
    }

    /// Removes sessions whose browser or tab has gone away (the user closed it) and returns their ids.
    pub async fn reap_dead(&self) -> Vec<String> {
        let all: Vec<Arc<Session>> = lock(&self.inner.sessions).values().cloned().collect();
        let mut dead = Vec::new();
        for s in all {
            if !self.page_exists(&s).await {
                dead.push(s);
            }
        }
        let mut ids = Vec::new();
        for s in dead {
            if lock(&self.inner.sessions).remove(&s.id).is_some() {
                ids.push(s.id.clone());
                self.shut(&s).await;
            }
        }
        ids
    }
}
