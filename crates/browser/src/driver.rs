//! What a session drives: a Camoufox browser over the Juggler pipe.
//!
//! The manager talks to this type only, so the page operations have one shape whatever the engine.

use crate::profile::ProfileLease;
use codemcp_camoufox::{Browser, Page};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// One tab of a Camoufox session. The id is the tab id callers see; it is not the engine target id.
pub(crate) struct CfTab {
    pub id: String,
    pub page: Page,
    /// Init scripts registered for this tab (they accumulate and end with the tab).
    pub inits: Mutex<Vec<String>>,
}

struct TabSet {
    list: Vec<Arc<CfTab>>,
    active: String,
}

/// One Camoufox browser that several sessions of the same durable provider profile share (one tab each): a profile
/// directory has exactly one owning browser, however many managed agents use the account at once. When the last session
/// leaves, a background browser waits `linger` for the next one (a readiness check, the next agent) before it closes and
/// frees the profile: starting Camoufox is the slow, visible part, so checks that follow each other share one start.
pub(crate) struct CfShared {
    pub browser: Arc<Browser>,
    pub headless: bool,
    pub main_world: bool,
    /// How long an idle background browser stays up (zero: it closes with its last session).
    linger: Duration,
    /// `(sessions using the browser, retired, epoch)`; the epoch changes with every join, so a pending close that was
    /// started before it knows it is outdated.
    state: Mutex<(usize, bool, u64)>,
    /// The first tab of every session: a new session opens its tab in the window of one that is still open.
    openers: Mutex<Vec<std::sync::Weak<CfTab>>>,
    /// Tabs are opened one at a time, so each one is told apart from the others by the tab that opened it.
    open_gate: tokio::sync::Mutex<()>,
    lease: Mutex<Option<ProfileLease>>,
    gone: tokio::sync::watch::Sender<bool>,
}

/// What joining a shared browser came to.
pub(crate) enum Join {
    /// The caller is now one of its users and must `release` it exactly once.
    Joined,
    /// It runs in another window mode (or world) than the caller needs.
    Mismatch { headless: bool },
    /// It ended (or is ending); start a new one after `wait_gone`.
    Gone,
}

impl CfShared {
    fn new(
        browser: Browser,
        headless: bool,
        main_world: bool,
        lease: ProfileLease,
        linger: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            browser: Arc::new(browser),
            headless,
            main_world,
            // A visible window belongs to the person: it closes with its last session.
            linger: if headless { linger } else { Duration::ZERO },
            state: Mutex::new((0, false, 0)),
            openers: Mutex::default(),
            open_gate: tokio::sync::Mutex::new(()),
            lease: Mutex::new(Some(lease)),
            gone: tokio::sync::watch::channel(false).0,
        })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, (usize, bool, u64)> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Joins as a user when the browser is alive and runs the way the caller needs.
    pub(crate) fn join(&self, headless: bool, main_world: bool) -> Join {
        let mut st = self.state();
        if st.1 || !self.browser.is_running() {
            return Join::Gone;
        }
        if self.headless != headless || self.main_world != main_world {
            return Join::Mismatch {
                headless: self.headless,
            };
        }
        st.0 += 1;
        st.2 += 1;
        Join::Joined
    }

    fn register_opener(&self, tab: &Arc<CfTab>) {
        let mut o = self
            .openers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        o.retain(|w| w.upgrade().is_some_and(|t| !t.page.is_closed()));
        o.push(Arc::downgrade(tab));
    }

    /// A tab that is still open, whose window a new tab can join.
    fn opener(&self) -> Option<Arc<CfTab>> {
        self.openers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter_map(std::sync::Weak::upgrade)
            .find(|t| !t.page.is_closed())
    }

    /// No session uses the browser (it may be waiting out its linger).
    pub(crate) fn is_idle(&self) -> bool {
        let st = self.state();
        st.0 == 0 && !st.1
    }

    /// A user leaves; after the last one the browser closes, at once or once its linger passed unused.
    pub(crate) async fn release(self: &Arc<Self>) {
        let epoch = {
            let mut st = self.state();
            st.0 = st.0.saturating_sub(1);
            if st.0 != 0 {
                return;
            }
            st.2
        };
        if self.linger.is_zero() {
            self.retire().await;
            return;
        }
        // The timer does not keep the browser alive: when its owner is gone the browser goes with it.
        let (me, linger) = (Arc::downgrade(self), self.linger);
        tokio::spawn(async move {
            tokio::time::sleep(linger).await;
            let Some(me) = me.upgrade() else { return };
            let due = {
                let st = me.state();
                st.0 == 0 && st.2 == epoch
            };
            if due {
                me.retire().await;
            }
        });
    }

    /// Ends the browser and frees the profile. Safe to repeat.
    pub(crate) async fn retire(&self) {
        let first = {
            let mut st = self.state();
            !std::mem::replace(&mut st.1, true)
        };
        if first {
            self.browser.close().await;
            self.lease
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            self.gone.send_replace(true);
        }
    }

    /// Waits until a retired browser freed the profile.
    pub(crate) async fn wait_gone(&self) {
        self.retire_if_dead().await;
        let mut rx = self.gone.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(15), rx.wait_for(|g| *g)).await;
    }

    async fn retire_if_dead(&self) {
        if !self.browser.is_running() {
            self.retire().await;
        }
    }
}

/// A Camoufox browser process and the tabs a session owns.
pub(crate) struct Conn {
    pub browser: Arc<Browser>,
    /// The shared browser of a durable provider profile (`None`: this session owns its browser).
    pub shared: Option<Arc<CfShared>>,
    /// Context every tab of a private session opens in (one window: tabs share cookies and storage); `None` is the
    /// default context that owns a persistent profile.
    context: Option<String>,
    tabs: Mutex<TabSet>,
    seq: AtomicU64,
    /// Disposable profile directory removed when the session ends (`None` keeps it).
    pub remove_dir: Option<PathBuf>,
    /// The right to run a browser on the profile; released when the session is dropped.
    pub _lease: Option<ProfileLease>,
    /// The browser was started with `allowMainWorld`: `mw:` scripts may run in the page's own world.
    pub main_world: bool,
}

impl Conn {
    fn tabs(&self) -> std::sync::MutexGuard<'_, TabSet> {
        self.tabs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The browser context the tabs live in (`None`: the default context of a persistent profile).
    pub(crate) fn context(&self) -> Option<&str> {
        self.context.as_deref()
    }

    /// The tab operations act on.
    pub(crate) fn active_tab(&self) -> Arc<CfTab> {
        let t = self.tabs();
        t.list
            .iter()
            .find(|x| x.id == t.active)
            .or_else(|| t.list.first())
            .cloned()
            .expect("a Camoufox session always has a tab")
    }

    pub(crate) fn tab(&self, id: &str) -> Option<Arc<CfTab>> {
        self.tabs().list.iter().find(|x| x.id == id).cloned()
    }

    pub(crate) fn tab_list(&self) -> Vec<Arc<CfTab>> {
        self.tabs().list.clone()
    }

    pub(crate) fn active_id(&self) -> String {
        self.active_tab().id.clone()
    }

    pub(crate) fn set_active(&self, id: &str) -> bool {
        let mut t = self.tabs();
        if t.list.iter().any(|x| x.id == id) {
            t.active = id.to_owned();
            true
        } else {
            false
        }
    }

    /// Opens one more tab (same window: same storage) and makes it the active one.
    pub(crate) async fn open_tab(&self) -> Result<Arc<CfTab>, String> {
        let page = self
            .browser
            .new_page_in(self.context.as_deref())
            .await
            .map_err(|e| e.to_string())?;
        let id = format!("t{}", self.seq.fetch_add(1, Ordering::SeqCst));
        let tab = Arc::new(CfTab {
            id: id.clone(),
            page,
            inits: Mutex::default(),
        });
        let mut t = self.tabs();
        t.list.push(tab.clone());
        t.active = id;
        Ok(tab)
    }

    /// Forgets a tab (after it was closed); the newest remaining tab becomes active when it was the active one.
    pub(crate) fn drop_tab(&self, id: &str) {
        let mut t = self.tabs();
        t.list.retain(|x| x.id != id);
        if t.active == id
            && let Some(last) = t.list.last()
        {
            t.active = last.id.clone();
        }
    }
}

impl Conn {
    pub(crate) fn is_closed(&self) -> bool {
        // A window the person closed ends the session just as a closed browser does.
        !self.browser.is_running() || self.tab_list().iter().all(|t| t.page.is_closed())
    }

    pub(crate) fn target(&self) -> String {
        self.active_id()
    }

    /// Every tab id of the session.
    pub(crate) fn tab_ids(&self) -> Vec<String> {
        self.tab_list().iter().map(|t| t.id.clone()).collect()
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        Some(self.browser.pid())
    }

    pub(crate) async fn shut(&self) {
        if let Some(shared) = &self.shared {
            // Only this session's tabs go; the browser stays for the profile's other users.
            for t in self.tab_list() {
                if !t.page.is_closed() {
                    let _ = t.page.close().await;
                }
            }
            shared.release().await;
            return;
        }
        self.browser.close().await;
        if let Some(dir) = &self.remove_dir {
            remove_dir(dir).await;
        }
    }

    /// Evaluates an expression and returns the reply: `result.value` or `exceptionDetails`.
    pub(crate) async fn eval(
        &self,
        expression: &str,
        _await_promise: bool,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.active_tab()
            .page
            .evaluate_raw(expression, timeout)
            .await
            .map_err(|e| e.to_string())
    }

    /// Navigates and waits for the load event. The reply carries `loaderId` once a new document replaced the old one.
    pub(crate) async fn navigate(&self, url: &str) -> Result<Value, String> {
        self.active_tab()
            .page
            .goto(url, Duration::from_secs(30))
            .await
            .map(|_| json!({"loaderId": "camoufox"}))
            .map_err(|e| e.to_string())
    }

    /// One pointer event: `mouseMoved`, `mousePressed` or `mouseReleased`.
    pub(crate) async fn mouse(&self, kind: &str, x: f64, y: f64) -> Result<(), String> {
        let kind = match kind {
            "mousePressed" => "mousedown",
            "mouseReleased" => "mouseup",
            _ => "mousemove",
        };
        self.active_tab()
            .page
            .mouse_event(kind, x, y)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn insert_text(&self, text: &str) -> Result<(), String> {
        self.active_tab()
            .page
            .insert_text(text)
            .await
            .map_err(|e| e.to_string())
    }

    /// Enter pressed (`down`) or released.
    pub(crate) async fn key_enter(&self, down: bool) -> Result<(), String> {
        self.active_tab()
            .page
            .key_event(
                if down { "keydown" } else { "keyup" },
                "Enter",
                "Enter",
                13,
                None,
            )
            .await
            .map_err(|e| e.to_string())
    }

    /// Base64 PNG of the visible page.
    pub(crate) async fn screenshot(&self, full_page: bool) -> Result<String, String> {
        use base64::Engine as _;
        let png = self
            .active_tab()
            .page
            .screenshot(full_page)
            .await
            .map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(png))
    }

    /// Whether the session's page still exists on the engine side.
    pub(crate) fn page_exists(&self) -> bool {
        self.browser.is_running() && self.tab_list().iter().any(|t| !t.page.is_closed())
    }
}

/// Removes a directory, retrying while Windows still holds files of an exited process.
pub(crate) async fn remove_dir(dir: &std::path::Path) {
    for _ in 0..20 {
        if tokio::fs::remove_dir_all(dir).await.is_ok() || !dir.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// What starts one Camoufox session.
pub(crate) struct CfLaunch {
    pub exe: PathBuf,
    pub profile: PathBuf,
    /// A kept profile stores cookies and storage in the default browser context; a disposable one is removed at the end.
    pub keep_profile: bool,
    pub headless: bool,
    pub lease: ProfileLease,
    pub main_world: bool,
    pub env: std::collections::BTreeMap<String, String>,
    /// The filtering proxy every connection of the browser goes through (none: direct).
    pub proxy: Option<std::net::SocketAddr>,
    /// How long an idle background provider browser stays up (see [`CfShared`]).
    pub linger: Duration,
}

/// Starts the browser, makes its window context and blocks downloads. Cleans up after itself on failure.
async fn start_browser(
    l: &CfLaunch,
    remove_on_failure: bool,
) -> Result<(Browser, Option<String>), crate::error::BrowserError> {
    use crate::error::BrowserError;
    let mut env = l.env.clone();
    if l.main_world {
        env.extend(
            codemcp_camoufox::CamouConfig::new()
                .allow_main_world(true)
                .env(),
        );
    }
    let options = codemcp_camoufox::LaunchOptions {
        executable: l.exe.clone(),
        profile_dir: l.profile.clone(),
        headless: l.headless,
        args: Vec::new(),
        env,
        prefs: proxy_prefs(l.proxy),
        persistent: l.keep_profile,
        // A browser that is alive but slow (a saturated machine needs tens of seconds for a first start) is waited for; one that
        // dies is reported at once (the launch watches the process), so only a hung browser costs the whole wait.
        ready_timeout: Duration::from_secs(120),
    };
    let cleanup = || async {
        if remove_on_failure {
            remove_dir(&l.profile).await;
        }
    };
    let browser = match Browser::launch(&options).await {
        Ok(b) => b,
        Err(e) => {
            cleanup().await;
            return Err(BrowserError::Failed(format!(
                "the Camoufox browser did not start: {e}"
            )));
        }
    };
    let context = if l.keep_profile {
        None
    } else {
        match browser.new_context().await {
            Ok(c) => Some(c),
            Err(e) => {
                browser.close().await;
                cleanup().await;
                return Err(BrowserError::Failed(format!(
                    "Camoufox opened no window: {e}"
                )));
            }
        }
    };
    // Downloads are blocked (and reported): nothing a page serves may land in the person's own folders.
    if let Err(e) = browser
        .set_download_behavior(context.as_deref(), "cancel", None)
        .await
    {
        browser.close().await;
        cleanup().await;
        return Err(BrowserError::Failed(format!(
            "Camoufox could not block downloads: {e}"
        )));
    }
    Ok((browser, context))
}

/// How many times a browser whose first tab never came alive is started again.
const START_ATTEMPTS: usize = 3;

/// Starts Camoufox for one session and opens its first tab. A browser that cannot show a first tab (rare, and never
/// better on a second tab) is stopped and started again.
pub(crate) async fn launch_camoufox(l: CfLaunch) -> Result<Conn, crate::error::BrowserError> {
    use crate::error::BrowserError;
    let removable = (!l.keep_profile).then(|| l.profile.clone());
    let mut last = String::new();
    for _ in 0..START_ATTEMPTS {
        let (browser, context) = start_browser(&l, removable.is_some()).await?;
        match browser.new_page_in(context.as_deref()).await {
            Ok(page) => {
                return Ok(Conn {
                    browser: Arc::new(browser),
                    shared: None,
                    context,
                    tabs: Mutex::new(first_tab(page)),
                    seq: AtomicU64::new(2),
                    remove_dir: removable,
                    _lease: Some(l.lease),
                    main_world: l.main_world,
                });
            }
            Err(e) => {
                last = e.to_string();
                browser.close().await;
            }
        }
    }
    if let Some(dir) = &removable {
        remove_dir(dir).await;
    }
    Err(BrowserError::Failed(format!(
        "Camoufox opened no tab: {last}"
    )))
}

fn first_tab(page: Page) -> TabSet {
    let first = Arc::new(CfTab {
        id: "t1".to_owned(),
        page,
        inits: Mutex::default(),
    });
    TabSet {
        active: first.id.clone(),
        list: vec![first],
    }
}

/// Starts the browser that owns a durable provider profile and opens its first tab (retried like
/// [`launch_camoufox`]); the first session takes that tab.
pub(crate) async fn start_shared(
    l: CfLaunch,
) -> Result<(Arc<CfShared>, Page), crate::error::BrowserError> {
    let mut last = String::new();
    for _ in 0..START_ATTEMPTS {
        let (browser, _) = start_browser(&l, false).await?;
        match browser.new_default_page().await {
            Ok(page) => {
                return Ok((
                    CfShared::new(browser, l.headless, l.main_world, l.lease, l.linger),
                    page,
                ));
            }
            Err(e) => {
                last = e.to_string();
                browser.close().await;
            }
        }
    }
    Err(crate::error::BrowserError::Failed(format!(
        "Camoufox opened no tab: {last}"
    )))
}

/// A session that is one more window of a shared browser. The caller already joined it (and passes the first tab
/// when it just started the browser); a failure here releases that.
pub(crate) async fn shared_conn(
    shared: Arc<CfShared>,
    first: Option<Page>,
) -> Result<Conn, crate::error::BrowserError> {
    let page = match first {
        Some(p) => Ok(p),
        None => {
            // One window for the whole browser: the tab opens next to the ones that are open. The first tab of a browser
            // (and the one after every window was closed) has no window to join and gets one of its own.
            let _one_at_a_time = shared.open_gate.lock().await;
            let joined = match shared.opener() {
                Some(opener) => shared.browser.new_tab_from(&opener.page).await.ok(),
                None => None,
            };
            match joined {
                Some(p) => Ok(p),
                None => shared.browser.new_default_page().await,
            }
        }
    };
    match page {
        Ok(page) => {
            let tabs = first_tab(page);
            shared.register_opener(&tabs.list[0]);
            Ok(Conn {
                browser: shared.browser.clone(),
                main_world: shared.main_world,
                shared: Some(shared),
                context: None,
                tabs: Mutex::new(tabs),
                seq: AtomicU64::new(2),
                remove_dir: None,
                _lease: None,
            })
        }
        Err(e) => {
            shared.release().await;
            Err(crate::error::BrowserError::Failed(format!(
                "Camoufox opened no tab: {e}"
            )))
        }
    }
}

/// The Firefox preferences that send every connection (loopback and names alike) through the filtering proxy, which
/// resolves names itself and connects to the address it checked. A kept profile stores the preferences of its last run, so
/// a browser that connects directly must say so: otherwise it keeps pointing at the proxy port of an earlier gateway.
fn proxy_prefs(proxy: Option<std::net::SocketAddr>) -> Vec<(String, Value)> {
    let Some(addr) = proxy else {
        return vec![("network.proxy.type".to_owned(), json!(0))];
    };
    let (host, port) = (addr.ip().to_string(), i64::from(addr.port()));
    vec![
        ("network.proxy.type".to_owned(), json!(1)),
        ("network.proxy.http".to_owned(), json!(host)),
        ("network.proxy.http_port".to_owned(), json!(port)),
        ("network.proxy.ssl".to_owned(), json!(host)),
        ("network.proxy.ssl_port".to_owned(), json!(port)),
        ("network.proxy.no_proxies_on".to_owned(), json!("")),
        (
            "network.proxy.allow_hijacking_localhost".to_owned(),
            json!(true),
        ),
        ("network.proxy.failover_direct".to_owned(), json!(false)),
        ("network.dns.disablePrefetch".to_owned(), json!(true)),
        ("network.predictor.enabled".to_owned(), json!(false)),
        (
            "network.http.speculative-parallel-limit".to_owned(),
            json!(0),
        ),
    ]
}

#[cfg(test)]
mod proxy_pref_tests {
    use super::proxy_prefs;
    use serde_json::json;

    #[test]
    fn a_direct_browser_overrides_the_proxy_a_kept_profile_remembers() {
        assert_eq!(
            proxy_prefs(None),
            vec![("network.proxy.type".to_owned(), json!(0))]
        );
        let on = proxy_prefs(Some("127.0.0.1:4000".parse().unwrap()));
        assert!(on.contains(&("network.proxy.type".to_owned(), json!(1))));
        assert!(on.contains(&("network.proxy.http_port".to_owned(), json!(4000))));
    }
}
