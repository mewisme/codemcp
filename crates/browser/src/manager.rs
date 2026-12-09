//! Session registry and operations: ownership, workspace-generation fencing, cancellation, origin policy.
//!
//! The manager is backend-neutral: a session is one DevTools connection plus the single page it owns, whether the
//! page lives in the editor's Integrated Browser or in an installed browser the user opted into. Admission into the
//! coordinator's operation journal happens in the gateway before an operation reaches this module; here every side
//! effect is fenced AGAIN against the live workspace generation, immediately before it is sent to the browser.

use crate::adapter::{
    AdapterId, AdapterStatus, Cap, Capabilities, IntegratedProvider, external_capabilities,
    integrated_capabilities,
};
use crate::detect::{ProbeOutcome, detect_executable, probe_executable};
use crate::error::BrowserError;
use crate::launch::{
    CALL, Connection, ExternalLaunch, SharedBrowser, connect_integrated, launch_external,
    open_shared, record_name,
};
use crate::page::{SNAPSHOT_JS, focus_js, locate_js, valid_ref};
use crate::policy::{check_url, within_origins};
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
    /// Tab (DevTools target) id.
    pub tab_id: String,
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

struct Session {
    id: String,
    owner: String,
    workspace: String,
    generation: Option<u64>,
    window_id: String,
    adapter: AdapterId,
    provider: Option<String>,
    auth_profile: Option<String>,
    task_id: Option<String>,
    allowed_origins: Option<Vec<String>>,
    created_ms: u64,
    last_used_ms: AtomicU64,
    conn: Connection,
    op: tokio::sync::Mutex<()>,
    closing: watch::Sender<bool>,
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
}

/// Owns every browser session of one gateway.
#[derive(Clone)]
pub struct Manager {
    inner: Arc<Inner>,
}

fn strip_query(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or("").to_owned()
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> u64 {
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
            }),
        }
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
        ]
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
        let made = self.connect(&spec, &id, None).await;
        self.inner.launching.fetch_sub(1, Ordering::SeqCst);
        let conn = made?;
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
        self.open_inner(spec, None).await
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
        self.open_inner(spec, Some(browser)).await
    }

    async fn open_inner(
        &self,
        spec: OpenSpec<'_>,
        managed: Option<&ManagedBrowser>,
    ) -> Result<SessionInfo, BrowserError> {
        if let Some(u) = spec.url {
            check_url(u)?;
            if let Some(o) = &spec.allowed_origins
                && !within_origins(u, o)
            {
                return Err(BrowserError::Denied(
                    "that address is outside the origins this session may use".to_owned(),
                ));
            }
        }
        if let Some(p) = spec.auth_profile
            && (!valid_ref_name(p) || spec.adapter != AdapterId::External)
        {
            return Err(BrowserError::InvalidRequest(
                "a persistent profile needs the installed-browser backend and a plain profile name"
                    .to_owned(),
            ));
        }
        self.admit(&spec, managed.is_some())?;
        let id = self.new_id();
        self.inner.launching.fetch_add(1, Ordering::SeqCst);
        let made = self.connect(&spec, &id, managed).await;
        self.inner.launching.fetch_sub(1, Ordering::SeqCst);
        let conn = made?;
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
            allowed_origins: spec.allowed_origins.clone(),
            created_ms: now_ms(),
            last_used_ms: AtomicU64::new(now_ms()),
            conn,
            op: tokio::sync::Mutex::new(()),
            closing,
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
    ) -> Result<Connection, BrowserError> {
        if let Some(b) = managed {
            return self.connect_managed(b, id).await;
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
                connect_integrated(&ws).await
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
            }
        }
    }

    fn live(&self, s: &Session) -> Result<(), BrowserError> {
        if *s.closing.borrow() {
            return Err(BrowserError::Cancelled);
        }
        if let Some(g) = s.generation
            && (self.inner.current)() != Some(g)
        {
            return Err(BrowserError::Stale);
        }
        if s.conn.cdp.is_closed() {
            return Err(BrowserError::Crashed);
        }
        Ok(())
    }

    /// The fence immediately before a side effect: the generation must STILL be the active one.
    async fn fence_effect(&self, s: &Session) -> Result<(), BrowserError> {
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
    async fn session(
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

    async fn lock_op<'a>(
        &self,
        s: &'a Session,
    ) -> Result<tokio::sync::MutexGuard<'a, ()>, BrowserError> {
        let mut rx = s.closing.subscribe();
        if *rx.borrow() {
            return Err(BrowserError::Cancelled);
        }
        tokio::select! {
            g = s.op.lock() => {
                if *s.closing.borrow() { Err(BrowserError::Cancelled) } else { Ok(g) }
            }
            _ = rx.changed() => Err(BrowserError::Cancelled),
        }
    }

    async fn eval(&self, s: &Session, expression: &str) -> Result<String, BrowserError> {
        let r = s
            .conn
            .cdp
            .call(
                "Runtime.evaluate",
                json!({"expression": expression, "returnByValue": true, "awaitPromise": false}),
                Some(&s.conn.page),
                CALL,
            )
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
    fn failed(&self, s: &Session, e: &str, effect: bool) -> BrowserError {
        if s.conn.cdp.is_closed() {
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
    async fn describe(&self, s: &Session) -> Result<SessionInfo, BrowserError> {
        let v = self
            .eval(
                s,
                "JSON.stringify({url: location.href, title: document.title})",
            )
            .await?;
        let v: Value = serde_json::from_str(&v).unwrap_or_default();
        let url = v["url"].as_str().unwrap_or("");
        if let Some(allowed) = &s.allowed_origins
            && !within_origins(url, allowed)
        {
            self.close(&s.owner, &s.id).await;
            return Err(BrowserError::Denied(
                "the page left the origins this session may use; the session was closed".to_owned(),
            ));
        }
        Ok(SessionInfo {
            id: s.id.clone(),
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
        check_url(url)?;
        let s = self.session(owner, generation, id).await?;
        if let Some(allowed) = &s.allowed_origins
            && !within_origins(url, allowed)
        {
            return Err(BrowserError::Denied(
                "that address is outside the origins this session may use".to_owned(),
            ));
        }
        let _g = self.lock_op(&s).await?;
        self.fence_effect(&s).await?;
        // Mark the current document: the new one will not carry the mark, which tells "the new page is loaded" apart
        // from "the old page is still the one reporting `complete`" (a same-URL navigation or a not-yet-committed one).
        let marked = self
            .eval(&s, "(() => { window.__cmNav = 1; return 'ok'; })()")
            .await
            .is_ok();
        let r = s
            .conn
            .cdp
            .call(
                "Page.navigate",
                json!({"url": url}),
                Some(&s.conn.page),
                CALL,
            )
            .await
            .map_err(|e| self.failed(&s, &e, true))?;
        if r.get("errorText").is_some() {
            return Err(BrowserError::Failed(
                "the page could not be loaded".to_owned(),
            ));
        }
        // The editor's DevTools proxy does not forward protocol events, so completion is read from the page itself.
        let cross_document = marked && r.get("loaderId").is_some();
        self.wait_loaded(&s, cross_document).await?;
        self.describe(&s).await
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

    /// Text and interactive elements of the page. The content is UNTRUSTED input from the web.
    pub async fn snapshot(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<Snapshot, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        let raw = self.eval(&s, SNAPSHOT_JS).await?;
        let mut v: Value = serde_json::from_str(&raw)
            .map_err(|_| BrowserError::Failed("unreadable page snapshot".to_owned()))?;
        v["url"] = json!(strip_query(v["url"].as_str().unwrap_or("")));
        Ok(v)
    }

    async fn locate(&self, s: &Session, reference: &str) -> Result<Value, BrowserError> {
        if !valid_ref(reference) {
            return Err(BrowserError::InvalidRequest(
                "ref must come from a snapshot (for example e3)".to_owned(),
            ));
        }
        let v: Value =
            serde_json::from_str(&self.eval(s, &locate_js(reference)).await?).unwrap_or_default();
        if let Some(e) = v["error"].as_str() {
            return Err(BrowserError::InvalidRequest(e.to_owned()));
        }
        Ok(v)
    }

    async fn mouse(&self, s: &Session, kind: &str, x: f64, y: f64) -> Result<(), BrowserError> {
        let mut p = json!({"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1});
        if kind == "mouseMoved" {
            p["button"] = json!("none");
            p["clickCount"] = json!(0);
        }
        self.fence_effect(s).await?;
        s.conn
            .cdp
            .call("Input.dispatchMouseEvent", p, Some(&s.conn.page), CALL)
            .await
            .map(|_| ())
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
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        let at = self.locate(&s, reference).await?;
        if at["disabled"] == true {
            return Err(BrowserError::InvalidRequest(
                "that element is disabled".to_owned(),
            ));
        }
        let (x, y) = (
            at["x"].as_f64().unwrap_or(0.0),
            at["y"].as_f64().unwrap_or(0.0),
        );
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
        if text.len() > 4000 {
            return Err(BrowserError::InvalidRequest(
                "text is limited to 4000 bytes".to_owned(),
            ));
        }
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        if valid_ref(reference) {
            let at = self.locate(&s, reference).await?;
            if at["password"] == true {
                return Err(BrowserError::Refused("typing into password fields is refused: sign in yourself in the browser window".to_owned()));
            }
        }
        let f: Value = if valid_ref(reference) {
            serde_json::from_str(&self.eval(&s, &focus_js(reference)).await?).unwrap_or_default()
        } else {
            Value::Null
        };
        match f["error"].as_str() {
            Some("password") => return Err(BrowserError::Refused(
                "typing into password fields is refused: sign in yourself in the browser window"
                    .to_owned(),
            )),
            Some(e) => return Err(BrowserError::InvalidRequest(e.to_owned())),
            None if !valid_ref(reference) => {
                return Err(BrowserError::InvalidRequest(
                    "ref must come from a snapshot (for example e3)".to_owned(),
                ));
            }
            None => {}
        }
        self.fence_effect(&s).await?;
        s.conn
            .cdp
            .call(
                "Input.insertText",
                json!({"text": text}),
                Some(&s.conn.page),
                CALL,
            )
            .await
            .map_err(|e| self.failed(&s, &e, true))?;
        if submit {
            for kind in ["keyDown", "keyUp"] {
                let mut p = json!({"type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13});
                if kind == "keyDown" {
                    p["text"] = json!("\r");
                }
                self.fence_effect(&s).await?;
                s.conn
                    .cdp
                    .call("Input.dispatchKeyEvent", p, Some(&s.conn.page), CALL)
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
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        let r = s
            .conn
            .cdp
            .call(
                "Page.captureScreenshot",
                json!({"format": "png"}),
                Some(&s.conn.page),
                Duration::from_secs(30),
            )
            .await
            .map_err(|e| self.failed(&s, &e, false))?;
        r["data"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| BrowserError::Failed("no screenshot data".to_owned()))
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
                tab_id: s.conn.target.clone(),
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
        let _ = s.closing.send(true);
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

    /// Runs a script in a session's page and returns its JSON value (a returned promise is awaited). Crate-internal on
    /// purpose: only the in-process ChatGPT driver (`crate::chatgpt`) uses it, with scripts it composes itself; no
    /// MCP-reachable path takes a caller-supplied script. Owner, generation and liveness are re-checked exactly as for
    /// every other operation, the answer is bounded by `max_bytes`, and a timeout is `Uncertain` because the script may
    /// have clicked something.
    pub(crate) async fn evaluate_value(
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
            .cdp
            .call(
                "Runtime.evaluate",
                json!({"expression": expression, "returnByValue": true, "awaitPromise": true}),
                Some(&s.conn.page),
                timeout,
            )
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

    /// Types `text` into the focused element with real input events (`Input.insertText`). Crate-internal like
    /// [`Self::evaluate_value`]: only the in-process ChatGPT driver composes what is typed. Fenced like every effect.
    pub(crate) async fn insert_text_value(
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
            .cdp
            .call(
                "Input.insertText",
                json!({"text": text}),
                Some(&s.conn.page),
                CALL,
            )
            .await
            .map(|_| ())
            .map_err(|e| self.failed(&s, &e, true))
    }

    /// Presses and releases Enter in the focused element with real key events. Crate-internal (see
    /// [`Self::insert_text_value`]).
    pub(crate) async fn press_enter(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<(), BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = self.lock_op(&s).await?;
        for kind in ["keyDown", "keyUp"] {
            let mut p =
                json!({"type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13});
            if kind == "keyDown" {
                p["text"] = json!("\r");
            }
            self.fence_effect(&s).await?;
            s.conn
                .cdp
                .call("Input.dispatchKeyEvent", p, Some(&s.conn.page), CALL)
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

    /// Whether a session exists and is still alive (closing the tab or the browser by hand ends it).
    pub fn is_alive(&self, id: &str) -> bool {
        lock(&self.inner.sessions)
            .get(id)
            .is_some_and(|s| !s.conn.cdp.is_closed() && !*s.closing.borrow())
    }

    /// Whether the session's page still exists: a closed browser ends its connection; a closed editor tab only removes
    /// the target, so the Integrated Browser is asked whether the tab is still there.
    async fn page_exists(&self, s: &Session) -> bool {
        if s.conn.cdp.is_closed() {
            return false;
        }
        if s.adapter != AdapterId::Integrated && s.conn.pid().is_some() {
            return true;
        }
        match s
            .conn
            .cdp
            .call("Target.getTargets", json!({}), None, Duration::from_secs(5))
            .await
        {
            Ok(v) => v["targetInfos"].as_array().is_some_and(|a| {
                a.iter()
                    .any(|t| t["targetId"].as_str() == Some(s.conn.target.as_str()))
            }),
            Err(_) => !s.conn.cdp.is_closed(),
        }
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
