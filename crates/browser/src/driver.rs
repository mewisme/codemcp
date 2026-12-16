//! What a session drives: a DevTools connection (transitional) or a Camoufox tab over the Juggler pipe.
//!
//! The manager talks to this type only, so the page operations have one shape whatever the engine.

use crate::launch::{CALL, Connection};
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
/// directory has exactly one owning browser, however many managed agents use the account at once. The last session to
/// leave closes the browser and frees the profile.
pub(crate) struct CfShared {
    pub browser: Arc<Browser>,
    pub headless: bool,
    pub main_world: bool,
    /// `(sessions using the browser, retired)`.
    state: Mutex<(usize, bool)>,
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
    fn new(browser: Browser, headless: bool, main_world: bool, lease: ProfileLease) -> Arc<Self> {
        Arc::new(Self {
            browser: Arc::new(browser),
            headless,
            main_world,
            state: Mutex::new((0, false)),
            lease: Mutex::new(Some(lease)),
            gone: tokio::sync::watch::channel(false).0,
        })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, (usize, bool)> {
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
        Join::Joined
    }

    /// A user leaves; the last one closes the browser.
    pub(crate) async fn release(&self) {
        let last = {
            let mut st = self.state();
            st.0 = st.0.saturating_sub(1);
            st.0 == 0
        };
        if last {
            self.retire().await;
        }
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
pub(crate) struct CfConn {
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

impl CfConn {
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

/// The engine behind one session.
pub(crate) enum Conn {
    /// Chromium over DevTools (Integrated Browser or an installed browser).
    Cdp(Connection),
    /// Camoufox over the Juggler pipe.
    Camoufox(CfConn),
}

impl Conn {
    pub(crate) fn is_closed(&self) -> bool {
        match self {
            Self::Cdp(c) => c.cdp.is_closed(),
            // A window the person closed ends the session just as a closed browser does.
            Self::Camoufox(c) => {
                !c.browser.is_running() || c.tab_list().iter().all(|t| t.page.is_closed())
            }
        }
    }

    pub(crate) fn target(&self) -> String {
        match self {
            Self::Cdp(c) => c.target.clone(),
            Self::Camoufox(c) => c.active_id(),
        }
    }

    /// Every tab id of the session.
    pub(crate) fn tab_ids(&self) -> Vec<String> {
        match self {
            Self::Cdp(c) => vec![c.target.clone()],
            Self::Camoufox(c) => c.tab_list().iter().map(|t| t.id.clone()).collect(),
        }
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        match self {
            Self::Cdp(c) => c.pid(),
            Self::Camoufox(c) => Some(c.browser.pid()),
        }
    }

    pub(crate) async fn shut(&self) {
        match self {
            Self::Cdp(c) => c.shut().await,
            Self::Camoufox(c) => {
                if let Some(shared) = &c.shared {
                    // Only this session's tabs go; the browser stays for the profile's other users.
                    for t in c.tab_list() {
                        if !t.page.is_closed() {
                            let _ = t.page.close().await;
                        }
                    }
                    shared.release().await;
                    return;
                }
                c.browser.close().await;
                if let Some(dir) = &c.remove_dir {
                    crate::launch::remove_dir(dir).await;
                }
            }
        }
    }

    /// Evaluates an expression and returns the reply in DevTools shape: `result.value` or `exceptionDetails`.
    pub(crate) async fn eval(
        &self,
        expression: &str,
        await_promise: bool,
        timeout: Duration,
    ) -> Result<Value, String> {
        match self {
            Self::Cdp(c) => {
                c.cdp
                    .call(
                        "Runtime.evaluate",
                        json!({"expression": expression, "returnByValue": true, "awaitPromise": await_promise}),
                        Some(&c.page),
                        timeout,
                    )
                    .await
            }
            Self::Camoufox(c) => c
                .active_tab()
                .page
                .evaluate_raw(expression, timeout)
                .await
                .map_err(|e| e.to_string()),
        }
    }

    /// Starts a navigation. The reply carries `errorText` when the page could not be loaded and `loaderId` when a new
    /// document replaced the old one; a Camoufox navigation has already waited for the load event.
    pub(crate) async fn navigate(&self, url: &str) -> Result<Value, String> {
        match self {
            Self::Cdp(c) => {
                c.cdp
                    .call("Page.navigate", json!({"url": url}), Some(&c.page), CALL)
                    .await
            }
            Self::Camoufox(c) => c
                .active_tab()
                .page
                .goto(url, Duration::from_secs(30))
                .await
                .map(|_| json!({"loaderId": "camoufox"}))
                .map_err(|e| e.to_string()),
        }
    }

    /// One pointer event: `mouseMoved`, `mousePressed` or `mouseReleased`.
    pub(crate) async fn mouse(&self, kind: &str, x: f64, y: f64) -> Result<(), String> {
        match self {
            Self::Cdp(c) => {
                let mut p =
                    json!({"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1});
                if kind == "mouseMoved" {
                    p["button"] = json!("none");
                    p["clickCount"] = json!(0);
                }
                c.cdp
                    .call("Input.dispatchMouseEvent", p, Some(&c.page), CALL)
                    .await
                    .map(|_| ())
            }
            Self::Camoufox(c) => {
                let kind = match kind {
                    "mousePressed" => "mousedown",
                    "mouseReleased" => "mouseup",
                    _ => "mousemove",
                };
                c.active_tab()
                    .page
                    .mouse_event(kind, x, y)
                    .await
                    .map_err(|e| e.to_string())
            }
        }
    }

    pub(crate) async fn insert_text(&self, text: &str) -> Result<(), String> {
        match self {
            Self::Cdp(c) => c
                .cdp
                .call(
                    "Input.insertText",
                    json!({"text": text}),
                    Some(&c.page),
                    CALL,
                )
                .await
                .map(|_| ()),
            Self::Camoufox(c) => c
                .active_tab()
                .page
                .insert_text(text)
                .await
                .map_err(|e| e.to_string()),
        }
    }

    /// Enter pressed (`down`) or released.
    pub(crate) async fn key_enter(&self, down: bool) -> Result<(), String> {
        match self {
            Self::Cdp(c) => {
                let mut p = json!({"type": if down { "keyDown" } else { "keyUp" }, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13});
                if down {
                    p["text"] = json!("\r");
                }
                c.cdp
                    .call("Input.dispatchKeyEvent", p, Some(&c.page), CALL)
                    .await
                    .map(|_| ())
            }
            Self::Camoufox(c) => c
                .active_tab()
                .page
                .key_event(
                    if down { "keydown" } else { "keyup" },
                    "Enter",
                    "Enter",
                    13,
                    None,
                )
                .await
                .map_err(|e| e.to_string()),
        }
    }

    /// Base64 PNG of the visible page.
    pub(crate) async fn screenshot(&self, full_page: bool) -> Result<String, String> {
        match self {
            Self::Cdp(c) => {
                let r = c
                    .cdp
                    .call(
                        "Page.captureScreenshot",
                        json!({"format": "png", "captureBeyondViewport": full_page}),
                        Some(&c.page),
                        Duration::from_secs(30),
                    )
                    .await?;
                r["data"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "no screenshot data".to_owned())
            }
            Self::Camoufox(c) => {
                use base64::Engine as _;
                let png = c
                    .active_tab()
                    .page
                    .screenshot(full_page)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(base64::engine::general_purpose::STANDARD.encode(png))
            }
        }
    }

    /// Whether the session's page still exists on the engine side.
    pub(crate) async fn page_exists(&self, integrated: bool) -> bool {
        match self {
            Self::Camoufox(c) => {
                c.browser.is_running() && c.tab_list().iter().any(|t| !t.page.is_closed())
            }
            Self::Cdp(c) => {
                if c.cdp.is_closed() {
                    return false;
                }
                if !integrated && c.pid().is_some() {
                    return true;
                }
                match c
                    .cdp
                    .call("Target.getTargets", json!({}), None, Duration::from_secs(5))
                    .await
                {
                    Ok(v) => v["targetInfos"].as_array().is_some_and(|a| {
                        a.iter()
                            .any(|t| t["targetId"].as_str() == Some(c.target.as_str()))
                    }),
                    Err(_) => !c.cdp.is_closed(),
                }
            }
        }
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
            crate::launch::remove_dir(&l.profile).await;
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
    let remove_dir = (!l.keep_profile).then(|| l.profile.clone());
    let mut last = String::new();
    for _ in 0..START_ATTEMPTS {
        let (browser, context) = start_browser(&l, remove_dir.is_some()).await?;
        match browser.new_page_in(context.as_deref()).await {
            Ok(page) => {
                return Ok(Conn::Camoufox(CfConn {
                    browser: Arc::new(browser),
                    shared: None,
                    context,
                    tabs: Mutex::new(first_tab(page)),
                    seq: AtomicU64::new(2),
                    remove_dir,
                    _lease: Some(l.lease),
                    main_world: l.main_world,
                }));
            }
            Err(e) => {
                last = e.to_string();
                browser.close().await;
            }
        }
    }
    if let Some(dir) = &remove_dir {
        crate::launch::remove_dir(dir).await;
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
                    CfShared::new(browser, l.headless, l.main_world, l.lease),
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
        None => shared.browser.new_default_page().await,
    };
    match page {
        Ok(page) => Ok(Conn::Camoufox(CfConn {
            browser: shared.browser.clone(),
            main_world: shared.main_world,
            shared: Some(shared),
            context: None,
            tabs: Mutex::new(first_tab(page)),
            seq: AtomicU64::new(2),
            remove_dir: None,
            _lease: None,
        })),
        Err(e) => {
            shared.release().await;
            Err(crate::error::BrowserError::Failed(format!(
                "Camoufox opened no tab: {e}"
            )))
        }
    }
}

/// The Firefox preferences that send every connection (loopback and names alike) through the filtering proxy, which
/// resolves names itself and connects to the address it checked.
fn proxy_prefs(proxy: Option<std::net::SocketAddr>) -> Vec<(String, Value)> {
    let Some(addr) = proxy else {
        return Vec::new();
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
