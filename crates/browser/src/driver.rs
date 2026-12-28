//! What a session drives: a Camoufox browser over the Juggler pipe.
//!
//! The manager talks to this type only, so the page operations have one shape whatever the engine.

use crate::ops::MAX_TABS;
use crate::profile::ProfileLease;
use codemcp_camoufox::{Browser, Page};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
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
    /// Number of the next tab id.
    next: u64,
    /// Pages the site opened that were closed because the session was full.
    refused: usize,
}

impl TabSet {
    /// Takes a page in as the newest tab; the active tab stays.
    fn add(&mut self, page: Page) -> Arc<CfTab> {
        let tab = Arc::new(CfTab {
            id: format!("t{}", self.next),
            page,
            inits: Mutex::default(),
        });
        self.next += 1;
        self.list.push(tab.clone());
        tab
    }

    /// Forgets tabs that are gone (closed by the page itself or by a person); the newest remaining tab becomes active
    /// when the active one is among them. A set whose tabs are all gone stays: the session has ended.
    fn sweep(&mut self) {
        if self.list.iter().all(|t| t.page.is_closed()) {
            return;
        }
        self.list.retain(|t| !t.page.is_closed());
        if !self.list.iter().any(|t| t.id == self.active)
            && let Some(last) = self.list.last()
        {
            self.active.clone_from(&last.id);
        }
    }
}

/// Where the tabs stood before an input, to tell which ones it opened.
pub(crate) struct TabMark {
    next: u64,
    refused: usize,
}

fn lock_tabs(tabs: &Mutex<TabSet>) -> std::sync::MutexGuard<'_, TabSet> {
    tabs.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Makes every page the site opens (a link that opens a new tab, `window.open`) a tab of the session, so it can be
/// listed, used and closed; one more than [`MAX_TABS`] is closed at once.
fn adopt_opened_pages(browser: &Browser, tabs: &Arc<Mutex<TabSet>>) {
    let mut opened = browser.opened_pages();
    let tabs = Arc::downgrade(tabs);
    tokio::spawn(async move {
        while let Some(page) = opened.recv().await {
            let Some(tabs) = tabs.upgrade() else { return };
            let mut t = lock_tabs(&tabs);
            if t.list.iter().filter(|x| !x.page.is_closed()).count() < MAX_TABS {
                t.add(page);
            } else {
                t.refused += 1;
                tokio::spawn(async move {
                    let _ = page.close().await;
                });
            }
        }
    });
}

/// The profile a browser runs on: its directory and the right to use it. A disposable directory goes with the hold,
/// also when a launch or a session is abandoned halfway.
pub(crate) struct ProfileHold {
    dir: PathBuf,
    disposable: bool,
    lease: Option<ProfileLease>,
    removed: AtomicBool,
}

impl ProfileHold {
    pub(crate) fn new(dir: PathBuf, disposable: bool, lease: ProfileLease) -> Self {
        Self {
            dir,
            disposable,
            lease: Some(lease),
            removed: AtomicBool::new(false),
        }
    }

    /// Removes a disposable directory now; the browser that used it has ended.
    async fn discard(&self) {
        if self.disposable && !self.removed.load(Ordering::SeqCst) {
            remove_dir(&self.dir).await;
            self.removed.store(true, Ordering::SeqCst);
        }
    }
}

impl Drop for ProfileHold {
    fn drop(&mut self) {
        if !self.disposable || self.removed.load(Ordering::SeqCst) {
            return;
        }
        // Without a runtime (the gateway is exiting) the next start sweeps the directory.
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let (dir, lease) = (std::mem::take(&mut self.dir), self.lease.take());
            rt.spawn(async move {
                remove_dir(&dir).await;
                drop(lease);
            });
        }
    }
}

/// A Camoufox browser process and the tabs a session owns.
pub(crate) struct Conn {
    pub browser: Browser,
    /// Context every tab of a private session opens in (one window: tabs share cookies and storage); `None` is the
    /// default context that owns a persistent profile.
    context: Option<String>,
    tabs: Arc<Mutex<TabSet>>,
    /// Declared after the browser: the process is ended before its profile is given up.
    profile: ProfileHold,
    /// The browser was started with `allowMainWorld`: `mw:` scripts may run in the page's own world.
    pub main_world: bool,
}

impl Conn {
    fn tabs(&self) -> std::sync::MutexGuard<'_, TabSet> {
        lock_tabs(&self.tabs)
    }

    /// Forgets tabs that are gone; see [`TabSet::sweep`]. Called between operations, never inside one: an operation
    /// must not move to another tab halfway.
    pub(crate) fn sweep(&self) {
        self.tabs().sweep();
    }

    pub(crate) fn tab_mark(&self) -> TabMark {
        let t = self.tabs();
        TabMark {
            next: t.next,
            refused: t.refused,
        }
    }

    /// The tabs the site opened since `mark` that are still there, and how many more it opened than fit.
    pub(crate) fn opened_since(&self, mark: &TabMark) -> (Vec<String>, usize) {
        let t = self.tabs();
        let new = t
            .list
            .iter()
            .filter(|x| {
                x.id[1..].parse::<u64>().is_ok_and(|n| n >= mark.next) && !x.page.is_closed()
            })
            .map(|x| x.id.clone())
            .collect();
        (new, t.refused - mark.refused)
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
        let mut t = self.tabs();
        let tab = t.add(page);
        t.active.clone_from(&tab.id);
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

    /// The ids of the session's open tabs.
    pub(crate) fn tab_ids(&self) -> Vec<String> {
        self.tab_list()
            .iter()
            .filter(|t| !t.page.is_closed())
            .map(|t| t.id.clone())
            .collect()
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        Some(self.browser.pid())
    }

    pub(crate) async fn shut(&self) {
        self.browser.close().await;
        self.profile.discard().await;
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

    /// The visible page, or the whole one: a JPEG of the given quality, or a PNG.
    pub(crate) async fn capture(
        &self,
        full_page: bool,
        jpeg_quality: Option<u8>,
    ) -> Result<Vec<u8>, String> {
        self.active_tab()
            .page
            .capture(full_page, jpeg_quality)
            .await
            .map_err(|e| e.to_string())
    }

    /// Whether the session's page still exists on the engine side.
    pub(crate) fn page_exists(&self) -> bool {
        self.browser.is_running() && self.tab_list().iter().any(|t| !t.page.is_closed())
    }
}

/// Removes a directory, retrying while Windows still holds files of an exited process.
async fn remove_dir(dir: &std::path::Path) {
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
    /// A kept profile stores cookies and storage in the default browser context; a disposable one is removed at the end.
    pub profile: ProfileHold,
    pub headless: bool,
    pub main_world: bool,
    pub env: std::collections::BTreeMap<String, String>,
    /// The filtering proxy every connection of the browser goes through (none: direct).
    pub proxy: Option<std::net::SocketAddr>,
}

/// Starts the browser, makes its window context and blocks downloads.
async fn start_browser(
    l: &CfLaunch,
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
        profile_dir: l.profile.dir.clone(),
        headless: l.headless,
        args: Vec::new(),
        env,
        prefs: proxy_prefs(l.proxy),
        persistent: !l.profile.disposable,
        // A browser that is alive but slow (a saturated machine needs tens of seconds for a first start) is waited for; one that
        // dies is reported at once (the launch watches the process), so only a hung browser costs the whole wait.
        ready_timeout: Duration::from_secs(120),
    };
    let browser = Browser::launch(&options)
        .await
        .map_err(|e| BrowserError::Failed(format!("the Camoufox browser did not start: {e}")))?;
    let context = if options.persistent {
        None
    } else {
        match browser.new_context().await {
            Ok(c) => Some(c),
            Err(e) => {
                browser.close().await;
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
        return Err(BrowserError::Failed(format!(
            "Camoufox could not block downloads: {e}"
        )));
    }
    Ok((browser, context))
}

/// How many times a browser whose first tab never came alive is started again.
const START_ATTEMPTS: usize = 3;

/// Starts Camoufox for one session and opens its first tab. A failed start leaves no disposable profile behind.
pub(crate) async fn launch_camoufox(l: CfLaunch) -> Result<Conn, crate::error::BrowserError> {
    match start_with_tab(&l).await {
        Ok((browser, context, page)) => {
            let mut set = TabSet {
                list: Vec::new(),
                active: String::new(),
                next: 1,
                refused: 0,
            };
            set.active = set.add(page).id.clone();
            let tabs = Arc::new(Mutex::new(set));
            adopt_opened_pages(&browser, &tabs);
            Ok(Conn {
                browser,
                context,
                tabs,
                profile: l.profile,
                main_world: l.main_world,
            })
        }
        Err(e) => {
            l.profile.discard().await;
            Err(e)
        }
    }
}

/// A started browser with its first tab. One that cannot show a first tab (rare, and never better on a second tab) is
/// stopped and started again.
async fn start_with_tab(
    l: &CfLaunch,
) -> Result<(Browser, Option<String>, Page), crate::error::BrowserError> {
    let mut last = String::new();
    for _ in 0..START_ATTEMPTS {
        let (browser, context) = start_browser(l).await?;
        match browser.new_page_in(context.as_deref()).await {
            Ok(page) => return Ok((browser, context, page)),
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
