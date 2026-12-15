//! What a session drives: a DevTools connection (transitional) or a Camoufox tab over the Juggler pipe.
//!
//! The manager talks to this type only, so the page operations have one shape whatever the engine.

use crate::launch::{CALL, Connection};
use codemcp_camoufox::{Browser, Page};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;

/// A Camoufox browser process and the one tab a session owns.
pub(crate) struct CfConn {
    pub browser: Browser,
    pub page: Page,
    /// Disposable profile directory removed when the session ends (`None` keeps it).
    pub remove_dir: Option<PathBuf>,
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
            Self::Camoufox(c) => c.page.target_id().to_owned(),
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
                c.page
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
            Self::Camoufox(c) => c.page.insert_text(text).await.map_err(|e| e.to_string()),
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
    pub(crate) async fn screenshot(&self) -> Result<String, String> {
        match self {
            Self::Cdp(c) => {
                let r = c
                    .cdp
                    .call(
                        "Page.captureScreenshot",
                        json!({"format": "png"}),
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
                let png = c.page.screenshot(false).await.map_err(|e| e.to_string())?;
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

/// Starts Camoufox for one session. `profile` is disposable unless `keep_profile`; a kept profile stores cookies and
/// storage in the default browser context, a disposable one gets an isolated context.
pub(crate) async fn launch_camoufox(
    exe: PathBuf,
    profile: PathBuf,
    keep_profile: bool,
    headless: bool,
) -> Result<Conn, crate::error::BrowserError> {
    use crate::error::BrowserError;
    let options = codemcp_camoufox::LaunchOptions {
        executable: exe,
        profile_dir: profile.clone(),
        headless,
        args: Vec::new(),
        env: std::collections::BTreeMap::new(),
        prefs: Vec::new(),
        persistent: keep_profile,
        ready_timeout: Duration::from_secs(40),
    };
    let remove_dir = (!keep_profile).then(|| profile.clone());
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
    let page = match browser.new_page().await {
        Ok(p) => p,
        Err(e) => {
            browser.close().await;
            cleanup().await;
            return Err(BrowserError::Failed(format!("Camoufox opened no tab: {e}")));
        }
    };
    Ok(Conn::Camoufox(CfConn {
        browser,
        page,
        remove_dir,
    }))
}
