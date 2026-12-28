//! Session registry and operations: ownership, workspace-generation fencing, cancellation, origin policy.
//!
//! A session is one Camoufox browser and the tabs it owns. Admission into the
//! coordinator's operation journal happens in the gateway before an operation reaches this module; here every side
//! effect is fenced AGAIN against the live workspace generation, immediately before it is sent to the browser.

use crate::adapter::{AdapterStatus, Cap, Capabilities, camoufox_capabilities};
use crate::driver::{CfLaunch, CfTab, Conn, ProfileHold, TabMark, launch_camoufox};
use crate::error::BrowserError;
use crate::page::{ElementRef, focus_js, locate_js, snapshot_js, valid_ref};
use crate::policy::{NetGuard, check_url};
use crate::profile::{
    ProfileError, ProfileKind, ProfileManager, ProfileRecord, effective_headless,
};
use crate::proxy::PinProxy;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

/// How long one page script or input call may take.
pub(crate) const CALL: Duration = Duration::from_secs(20);

/// The workspace generation that is active right now (`None` when nothing is active). Read before every side effect.
pub type CurrentGeneration = Arc<dyn Fn() -> Option<u64> + Send + Sync>;

/// How new sessions run. Changes apply to NEW sessions only.
#[derive(Debug, Clone)]
pub struct Settings {
    /// The host has no display (tests, servers): every window opens headless.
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
    /// Session settings.
    pub settings: Settings,
    /// Sessions open at once.
    pub max_sessions: usize,
    /// Sessions one caller may have open.
    pub max_per_owner: usize,
    /// Directory for throw-away and persistent profiles (outside any project).
    pub profile_root: PathBuf,
}

impl Config {
    /// Conservative defaults: 3 sessions, 2 per caller.
    pub fn new(profile_root: PathBuf) -> Self {
        Self {
            settings: Settings {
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
    /// Activation generation the session is bound to. `None` belongs to the user, not to a workspace activation (the
    /// owner's browser test): a handoff does not close it and it carries no tool authority.
    pub generation: Option<u64>,
    /// Task the session serves.
    pub task_id: Option<&'a str>,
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
}

/// What a session asks for beyond [`OpenSpec`]: its profile and how its window behaves.
#[derive(Debug, Clone, Copy, Default)]
pub struct OpenExtras<'a> {
    /// The profile; `Private` unless named.
    pub profile: ProfileChoice<'a>,
    /// A per-session headless (`true`) or headed (`false`) override; refused unless the profile allows it.
    pub headless: Option<bool>,
    /// Start the browser with main-world access, so `browser_evaluate` and init scripts may run in the page's own
    /// JavaScript world. Off by default: the default world is isolated from page scripts.
    pub main_world: bool,
}

/// How long a click or a submit may take to begin a navigation.
const INPUT_GRACE: Duration = Duration::from_millis(400);
/// How long the document such a navigation leads to is waited for.
const INPUT_LOAD_TIMEOUT: Duration = Duration::from_secs(10);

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

/// Public description of a session.
#[derive(Debug, Clone)]
pub struct SessionInfo {
    /// Session id.
    pub id: String,
    /// Current URL (query and fragment removed).
    pub url: String,
    /// Page title.
    pub title: String,
    /// The tab the page address and title describe.
    pub tab_id: String,
    /// Opaque profile id (Camoufox sessions).
    pub profile_id: Option<String>,
    /// Tabs the page opened because of this click or submit; they do not become the active tab.
    pub opened_tabs: Vec<String>,
    /// Further pages it opened that were closed because the session had no room for another tab.
    pub refused_tabs: usize,
}

/// A picture of a page, small enough for a tool result.
#[derive(Debug, Clone)]
pub struct Screenshot {
    /// The picture, base64-encoded.
    pub data: String,
    /// `image/png`, or `image/jpeg` when the PNG was too large.
    pub mime: &'static str,
}

/// Raw image bytes one answer may carry: base64 makes them a third larger, and the whole answer has a limit.
pub const MAX_IMAGE_BYTES: usize = 600 * 1024;

/// Captures as PNG, then as JPEG of falling quality until the picture fits [`MAX_IMAGE_BYTES`].
async fn capture_to_fit<F: Future<Output = Result<Vec<u8>, BrowserError>>>(
    capture: impl Fn(Option<u8>) -> F,
) -> Result<Screenshot, BrowserError> {
    use base64::Engine as _;
    for jpeg_quality in [None, Some(80), Some(50), Some(25)] {
        let bytes = capture(jpeg_quality).await?;
        if bytes.len() <= MAX_IMAGE_BYTES {
            return Ok(Screenshot {
                data: base64::engine::general_purpose::STANDARD.encode(bytes),
                mime: if jpeg_quality.is_some() {
                    "image/jpeg"
                } else {
                    "image/png"
                },
            });
        }
    }
    Err(BrowserError::InvalidRequest(
        "the picture of this page is too large to return, even as a low-quality JPEG; take it without fullPage, scroll and take the parts one by one, or set a smaller viewport"
            .to_owned(),
    ))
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
    /// Bound generation (`None`: bound to no workspace activation).
    pub generation: Option<u64>,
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
    /// Browser capabilities.
    pub capabilities: Capabilities,
}

/// A page snapshot as JSON: `url`, `title`, `text`, `elements`.
pub type Snapshot = Value;

pub(crate) struct Session {
    pub(crate) id: String,
    pub(crate) owner: String,
    pub(crate) workspace: String,
    pub(crate) generation: Option<u64>,
    pub(crate) task_id: Option<String>,
    pub(crate) profile: Option<(String, ProfileKind)>,
    pub(crate) headless: Option<bool>,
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
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    seq: AtomicU64,
    /// The owner of every browser that is starting and has no session yet. Locked after `sessions`.
    launching: Mutex<Vec<String>>,
    profiles: ProfileManager,
    /// The destination policy (SEC-01).
    net: Arc<NetGuard>,
    /// The filtering proxy, started with the first browser that needs it.
    proxy: tokio::sync::OnceCell<PinProxy>,
}

/// One of the places for a session, taken by its owner while its browser starts. Dropping it gives the place back,
/// also when the caller stopped waiting.
struct LaunchSlot {
    inner: Arc<Inner>,
    owner: String,
}

impl Drop for LaunchSlot {
    fn drop(&mut self) {
        let mut launching = lock(&self.inner.launching);
        if let Some(at) = launching.iter().position(|o| *o == self.owner) {
            launching.swap_remove(at);
        }
    }
}

/// A registered session whose caller has not been told its id yet. Dropped before [`Self::hand_over`] it closes the
/// session: nobody else could.
struct Unclaimed {
    manager: Manager,
    session: Option<Arc<Session>>,
}

impl Unclaimed {
    fn hand_over(mut self) {
        self.session = None;
    }
}

impl Drop for Unclaimed {
    fn drop(&mut self) {
        let Some(s) = self.session.take() else { return };
        let known = lock(&self.manager.inner.sessions).remove(&s.id).is_some();
        if known && let Ok(rt) = tokio::runtime::Handle::try_current() {
            let m = self.manager.clone();
            rt.spawn(async move { m.shut(&s).await });
        }
    }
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

impl Manager {
    /// Creates a manager; nothing is launched until a session is opened.
    pub fn new(cfg: Config, current: CurrentGeneration) -> Self {
        let profiles = ProfileManager::new(cfg.profile_root.clone());
        let net = Arc::new(NetGuard::new(cfg.settings.allow_private_network));
        // A window or gateway that died left its disposable profiles behind; no live browser owns them any more.
        profiles.sweep_private();
        Self {
            inner: Arc::new(Inner {
                settings: RwLock::new(cfg.settings.clone()),
                cfg,
                current,
                sessions: Mutex::default(),
                seq: AtomicU64::new(1),
                launching: Mutex::default(),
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

    /// The current settings.
    pub fn settings(&self) -> Settings {
        self.inner
            .settings
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Applies new settings; sessions that are already open keep theirs.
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

    /// State of the Camoufox backend: it is usable exactly when its executable is installed.
    pub fn status(&self) -> AdapterStatus {
        let installed = self
            .settings()
            .camoufox_executable
            .is_some_and(|p| p.is_file());
        AdapterStatus {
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

    /// Opens and closes one throw-away session to prove the browser works (a user's "Test" action). Uses exactly the
    /// rules of a real session.
    pub async fn probe_browser(&self) -> Result<(), BrowserError> {
        let spec = OpenSpec {
            owner: "settings-test",
            workspace: "",
            generation: None,
            task_id: None,
            url: None,
        };
        let _slot = self.admit(&spec)?;
        let made = self.connect(&spec, &OpenExtras::default()).await?;
        made.conn.shut().await;
        Ok(())
    }

    /// Starts a session for `spec.owner` bound to `spec.generation`, optionally navigating to `spec.url`.
    pub async fn open(&self, spec: OpenSpec<'_>) -> Result<SessionInfo, BrowserError> {
        self.open_inner(spec, OpenExtras::default()).await
    }

    /// Like [`Self::open`], with a profile and window mode.
    pub async fn open_with(
        &self,
        spec: OpenSpec<'_>,
        extras: OpenExtras<'_>,
    ) -> Result<SessionInfo, BrowserError> {
        self.open_inner(spec, extras).await
    }

    async fn open_inner(
        &self,
        spec: OpenSpec<'_>,
        extras: OpenExtras<'_>,
    ) -> Result<SessionInfo, BrowserError> {
        if let Some(u) = spec.url {
            check_url(u)?;
            self.inner.net.check(u).await?;
        }
        let slot = self.admit(&spec)?;
        let id = self.new_id();
        let Connected {
            conn,
            profile,
            headless,
        } = self.connect(&spec, &extras).await?;
        let (closing, _) = watch::channel(false);
        let session = Arc::new(Session {
            id: id.clone(),
            owner: spec.owner.to_owned(),
            workspace: spec.workspace.to_owned(),
            generation: spec.generation,
            task_id: spec.task_id.map(str::to_owned),
            profile,
            headless,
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
        {
            // The place becomes the session's own in one step.
            let mut sessions = lock(&self.inner.sessions);
            sessions.insert(id.clone(), session.clone());
            drop(slot);
        }
        let unclaimed = Unclaimed {
            manager: self.clone(),
            session: Some(session.clone()),
        };
        let shown = match spec.url {
            Some(u) => self.navigate(spec.owner, spec.generation, &id, u).await,
            None => self.describe(&session).await,
        };
        match shown {
            Ok(info) => {
                unclaimed.hand_over();
                Ok(info)
            }
            Err(e) => {
                self.close(spec.owner, &id).await;
                Err(e)
            }
        }
    }

    fn new_id(&self) -> String {
        let n = self.inner.seq.fetch_add(1, Ordering::SeqCst);
        let nonce =
            std::hash::BuildHasher::hash_one(&std::collections::hash_map::RandomState::new(), n);
        format!("br-{nonce:08x}")
    }

    /// Takes a place for one more session, within the limits on open sessions.
    fn admit(&self, spec: &OpenSpec<'_>) -> Result<LaunchSlot, BrowserError> {
        let s = lock(&self.inner.sessions);
        let mut launching = lock(&self.inner.launching);
        if s.len() + launching.len() >= self.inner.cfg.max_sessions {
            return Err(BrowserError::Capacity(format!(
                "at most {} browser sessions may be open at once; close one first",
                self.inner.cfg.max_sessions
            )));
        }
        let cap = self.inner.cfg.max_per_owner;
        let held = s.values().filter(|x| x.owner == spec.owner).count()
            + launching.iter().filter(|o| *o == spec.owner).count();
        if held >= cap {
            return Err(BrowserError::Capacity(format!(
                "you already have {cap} browser sessions open; close one first"
            )));
        }
        launching.push(spec.owner.to_owned());
        Ok(LaunchSlot {
            inner: self.inner.clone(),
            owner: spec.owner.to_owned(),
        })
    }

    async fn connect(
        &self,
        spec: &OpenSpec<'_>,
        extras: &OpenExtras<'_>,
    ) -> Result<Connected, BrowserError> {
        let exe = self.camoufox_exe()?;
        self.connect_camoufox(spec, extras, exe, self.settings().headless)
            .await
    }

    fn camoufox_exe(&self) -> Result<PathBuf, BrowserError> {
        self.settings()
            .camoufox_executable
            .filter(|p| p.is_file())
            .ok_or_else(|| {
                BrowserError::Unavailable(
                    "the Camoufox browser is not installed yet. Install it in Runtimes & Assets."
                        .to_owned(),
                )
            })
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
        let mode = |default, allow| {
            effective_headless(default, allow, extras.headless, host_headless)
                .map_err(profile_failure)
        };
        match extras.profile {
            ProfileChoice::Private => {
                let headless = mode(self.settings().private_headless, true)?;
                let (pid, dir, lease) = pm.new_private().map_err(profile_failure)?;
                let hold = ProfileHold::new(dir, true, lease);
                let conn = self
                    .start_camoufox(exe, hold, headless, extras.main_world)
                    .await?;
                Ok(Connected {
                    conn,
                    profile: Some((pid, ProfileKind::ToolPrivate)),
                    headless: Some(headless),
                })
            }
            ProfileChoice::Persisted(pid) => {
                let rec = pm
                    .authorize_tool(pid, spec.owner)
                    .map_err(profile_failure)?;
                let headless = mode(rec.headless, rec.allow_mode_override)?;
                let lease = pm.acquire(&rec.id).map_err(profile_failure)?;
                let hold = ProfileHold::new(pm.dir_of(&rec), false, lease);
                let conn = self
                    .start_camoufox(exe, hold, headless, extras.main_world)
                    .await?;
                Ok(Connected {
                    conn,
                    profile: Some((rec.id, rec.kind)),
                    headless: Some(headless),
                })
            }
        }
    }

    async fn start_camoufox(
        &self,
        exe: PathBuf,
        profile: ProfileHold,
        headless: bool,
        main_world: bool,
    ) -> Result<Conn, BrowserError> {
        launch_camoufox(CfLaunch {
            exe,
            profile,
            headless,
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

    /// Maps an engine failure. A timeout of an effectful step is `Uncertain`: it may have happened.
    pub(crate) fn failed(
        &self,
        s: &Session,
        e: &codemcp_camoufox::Error,
        effect: bool,
    ) -> BrowserError {
        engine_failure(s.conn.is_closed(), e, effect)
    }
}

/// What a failed engine call means to the caller. `effect` says the call could have changed something.
fn engine_failure(closed: bool, e: &codemcp_camoufox::Error, effect: bool) -> BrowserError {
    if closed {
        BrowserError::Crashed
    } else if matches!(e, codemcp_camoufox::Error::Timeout(_)) {
        if effect {
            BrowserError::Uncertain(format!(
                "the browser did not confirm an action in time; it may or may not have happened ({e})"
            ))
        } else {
            BrowserError::Timeout(e.to_string())
        }
    } else {
        BrowserError::Failed(e.to_string())
    }
}

impl Manager {
    /// Reads the page address and title, and judges the address the page ENDED on (after redirects and scripts) again:
    /// a page that landed on a private destination is blanked and refused.
    pub(crate) async fn describe(&self, s: &Session) -> Result<SessionInfo, BrowserError> {
        let v = self
            .eval(
                s,
                "JSON.stringify({url: location.href, title: document.title})",
            )
            .await?;
        let v: Value = serde_json::from_str(&v).unwrap_or_default();
        let url = v["url"].as_str().unwrap_or("");
        if let Err(e) = self.inner.net.check(url).await {
            let _ = s.conn.navigate("about:blank").await;
            return Err(e);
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
            opened_tabs: Vec::new(),
            refused_tabs: 0,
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
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        self.navigate_active(&s, url).await
    }

    /// Navigates the active tab; the caller holds the operation lock and checked the URL.
    pub(crate) async fn navigate_active(
        &self,
        s: &Session,
        url: &str,
    ) -> Result<SessionInfo, BrowserError> {
        self.inner.net.check(url).await?;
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
        // Completion is read from the page itself.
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

    /// Makes `tab` the one operations act on (the session's active tab when `None`). Tabs that closed since the last
    /// operation are forgotten first.
    pub(crate) fn select_tab(&self, s: &Session, tab: Option<&str>) -> Result<(), BrowserError> {
        s.conn.sweep();
        let Some(tab) = tab else { return Ok(()) };
        if s.conn.set_active(tab) {
            Ok(())
        } else {
            Err(BrowserError::InvalidRequest(
                "no such tab in this session".to_owned(),
            ))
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
        self.locate_by(s, pick, locate_js).await
    }

    /// [`Self::locate`] with the script that finds and reports the element.
    pub(crate) async fn locate_by(
        &self,
        s: &Session,
        pick: Pick<'_>,
        script: fn(ElementRef<'_>) -> String,
    ) -> Result<Value, BrowserError> {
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
            serde_json::from_str(&self.eval(s, &script(target)).await?).unwrap_or_default();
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
        let tab = s.conn.active_tab();
        let mark = tab.page.input_mark();
        let tabs = s.conn.tab_mark();
        self.mouse(&s, "mouseMoved", x, y).await?;
        self.mouse(&s, "mousePressed", x, y).await?;
        if let Err(e) = self.mouse(&s, "mouseReleased", x, y).await {
            // A click that closes its own page (the end of a pop-up) worked, though the page could not confirm it.
            if !tab.page.closes_within(INPUT_GRACE).await || s.conn.is_closed() {
                return Err(e);
            }
        }
        self.after_input(&s, &tab, mark, &tabs).await
    }

    /// Waits for what a click or a submit leads to and describes it: the page, and the tabs it opened. When the page
    /// closed itself, the tab that is active now is described.
    async fn after_input(
        &self,
        s: &Session,
        tab: &CfTab,
        mark: u64,
        tabs: &TabMark,
    ) -> Result<SessionInfo, BrowserError> {
        tab.page
            .settle_after_input(mark, INPUT_GRACE, INPUT_LOAD_TIMEOUT)
            .await;
        s.conn.sweep();
        let mut info = self.describe(s).await?;
        (info.opened_tabs, info.refused_tabs) = s.conn.opened_since(tabs);
        Ok(info)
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
            let tab = s.conn.active_tab();
            let mark = tab.page.input_mark();
            let tabs = s.conn.tab_mark();
            for down in [true, false] {
                self.fence_effect(&s).await?;
                s.conn
                    .key_enter(down)
                    .await
                    .map_err(|e| self.failed(&s, &e, true))?;
            }
            return self.after_input(&s, &tab, mark, &tabs).await;
        }
        self.describe(&s).await
    }

    /// The visible page as a picture.
    pub async fn screenshot(
        &self,
        owner: &str,
        generation: Option<u64>,
        id: &str,
    ) -> Result<Screenshot, BrowserError> {
        self.screenshot_in(&Tgt::new(owner, generation, id), false)
            .await
    }

    /// The viewport of the named tab, or the whole scrollable page with `full_page`: a PNG, or a JPEG when the PNG is
    /// larger than [`MAX_IMAGE_BYTES`].
    pub async fn screenshot_in(
        &self,
        t: &Tgt<'_>,
        full_page: bool,
    ) -> Result<Screenshot, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let s = &s;
        capture_to_fit(|jpeg_quality| async move {
            s.conn.capture(full_page, jpeg_quality).await.map_err(|e| {
                if e.to_string().contains("screenshot larger than") {
                    BrowserError::InvalidRequest(
                        "the page is too long for one picture (at most 32767 pixels a side); take it without fullPage, and scroll to take the other parts"
                            .to_owned(),
                    )
                } else {
                    self.failed(s, &e, false)
                }
            })
        })
        .await
    }

    /// OS process id of a session's browser (for health checks and tests).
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
                capabilities: camoufox_capabilities(Cap::Yes),
            })
            .collect();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }

    /// Closes a session of `owner` and says whether there was one; an unknown id and another caller's session are the
    /// same "no". Operations still waiting on the session are cancelled.
    pub async fn close(&self, owner: &str, id: &str) -> bool {
        let s = {
            let mut m = lock(&self.inner.sessions);
            if m.get(id).is_some_and(|s| s.owner == owner) {
                m.remove(id)
            } else {
                None
            }
        };
        let Some(s) = s else { return false };
        self.shut(&s).await;
        true
    }

    async fn shut(&self, s: &Session) {
        s.closing.send_replace(true);
        s.conn.shut().await;
    }

    /// Closes every workspace-bound session whose generation differs from `current` (all of them when `None`).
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

    /// Closes everything (the gateway is going away).
    /// (Disposable profiles go with their sessions; durable ones are never touched.)
    pub async fn shutdown(&self) {
        let all: Vec<Arc<Session>> = lock(&self.inner.sessions).drain().map(|(_, s)| s).collect();
        for s in all {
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

    /// Deletes a durable profile and its data (the user confirmed). Refused while a browser owns it.
    pub fn delete_profile(&self, profile_id: &str) -> Result<(), ProfileError> {
        self.inner.profiles.delete(profile_id)
    }

    /// Whether a session exists and is still alive (closing the tab or the browser by hand ends it).
    pub fn is_alive(&self, id: &str) -> bool {
        lock(&self.inner.sessions)
            .get(id)
            .is_some_and(|s| !s.conn.is_closed() && !*s.closing.borrow())
    }

    /// Whether the session's page still exists: a closed browser or window ends it.
    fn page_exists(&self, s: &Session) -> bool {
        s.conn.page_exists()
    }

    /// Removes sessions whose browser or tab has gone away (the user closed it) and returns their ids.
    pub async fn reap_dead(&self) -> Vec<String> {
        let all: Vec<Arc<Session>> = lock(&self.inner.sessions).values().cloned().collect();
        let mut dead = Vec::new();
        for s in all {
            if !self.page_exists(&s) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_camoufox::Error;

    #[test]
    fn an_engine_timeout_is_a_timeout_and_after_an_effect_it_is_uncertain() {
        let slow = Error::Timeout("Runtime.evaluate".to_owned());
        assert!(matches!(
            engine_failure(false, &slow, false),
            BrowserError::Timeout(_)
        ));
        assert!(matches!(
            engine_failure(false, &slow, true),
            BrowserError::Uncertain(_)
        ));
        assert!(matches!(
            engine_failure(true, &slow, true),
            BrowserError::Crashed
        ));
        let refused = Error::Protocol("the script timed out".to_owned());
        assert!(matches!(
            engine_failure(false, &refused, true),
            BrowserError::Failed(_)
        ));
    }

    #[tokio::test]
    async fn a_browser_that_is_still_starting_counts_against_its_owner() {
        let root = std::env::temp_dir().join(format!("cm-admit-{}", std::process::id()));
        let mut config = Config::new(root.clone());
        (config.max_sessions, config.max_per_owner) = (3, 2);
        let manager = Manager::new(config, Arc::new(|| None));
        let admit = |owner| {
            manager.admit(&OpenSpec {
                owner,
                workspace: "",
                generation: None,
                task_id: None,
                url: None,
            })
        };
        let first = admit("a").unwrap();
        let _second = admit("a").unwrap();
        assert!(matches!(admit("a"), Err(BrowserError::Capacity(_))));
        let _other = admit("b").unwrap();
        assert!(matches!(admit("b"), Err(BrowserError::Capacity(_))));
        drop(first);
        admit("a").unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    /// A page whose PNG takes `png` bytes and whose JPEG takes `per_quality` bytes for each step of quality.
    async fn shot(png: usize, per_quality: usize) -> Result<Screenshot, BrowserError> {
        capture_to_fit(async |q| Ok(vec![0; q.map_or(png, |q: u8| usize::from(q) * per_quality)]))
            .await
    }

    #[tokio::test]
    async fn a_large_screenshot_is_recompressed_until_it_fits_or_says_what_to_do() {
        let small = shot(MAX_IMAGE_BYTES, 0).await.unwrap();
        assert_eq!(small.mime, "image/png");
        assert_eq!(small.data.len(), MAX_IMAGE_BYTES / 3 * 4);
        let large = shot(MAX_IMAGE_BYTES + 1, 10_000).await.unwrap();
        assert_eq!(large.mime, "image/jpeg");
        assert!(large.data.len() <= MAX_IMAGE_BYTES / 3 * 4);
        let e = shot(MAX_IMAGE_BYTES + 1, MAX_IMAGE_BYTES)
            .await
            .unwrap_err()
            .to_string();
        assert!(e.contains("without fullPage"), "{e}");
    }
}
