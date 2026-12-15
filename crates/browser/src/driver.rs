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

/// A Camoufox browser process and the tabs a session owns.
pub(crate) struct CfConn {
    pub browser: Browser,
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
            Self::Camoufox(c) => !c.browser.is_running(),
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
                    down.then_some("\r"),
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
            Self::Camoufox(c) => c.browser.is_running(),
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
}

/// Starts Camoufox for one session and opens its first tab.
pub(crate) async fn launch_camoufox(l: CfLaunch) -> Result<Conn, crate::error::BrowserError> {
    use crate::error::BrowserError;
    let mut env = l.env;
    if l.main_world {
        env.extend(
            codemcp_camoufox::CamouConfig::new()
                .allow_main_world(true)
                .env(),
        );
    }
    let options = codemcp_camoufox::LaunchOptions {
        executable: l.exe,
        profile_dir: l.profile.clone(),
        headless: l.headless,
        args: Vec::new(),
        env,
        prefs: Vec::new(),
        persistent: l.keep_profile,
        ready_timeout: Duration::from_secs(40),
    };
    let remove_dir = (!l.keep_profile).then(|| l.profile.clone());
    let cleanup = || async {
        if let Some(dir) = &remove_dir {
            crate::launch::remove_dir(dir).await;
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
    let page = match browser.new_page_in(context.as_deref()).await {
        Ok(p) => p,
        Err(e) => {
            browser.close().await;
            cleanup().await;
            return Err(BrowserError::Failed(format!("Camoufox opened no tab: {e}")));
        }
    };
    let first = Arc::new(CfTab {
        id: "t1".to_owned(),
        page,
        inits: Mutex::default(),
    });
    Ok(Conn::Camoufox(CfConn {
        browser,
        context,
        tabs: Mutex::new(TabSet {
            active: first.id.clone(),
            list: vec![first],
        }),
        seq: AtomicU64::new(2),
        remove_dir,
        _lease: Some(l.lease),
        main_world: l.main_world,
    }))
}
