//! Launching Camoufox and managing its contexts and tabs.

use crate::conn::Connection;
use crate::error::{Error, Result};
use crate::page::{COMMAND_TIMEOUT, Page};
use crate::spawn::{Process, SpawnSpec, spawn};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::watch;

const READY_LINE: &str = "Juggler listening to the pipe";

/// How to start one browser process.
#[derive(Debug, Clone)]
pub struct LaunchOptions {
    /// Path of `camoufox` (or `camoufox.exe`).
    pub executable: PathBuf,
    /// Profile directory; the caller decides whether it is persistent or disposable.
    pub profile_dir: PathBuf,
    /// Run without a window.
    pub headless: bool,
    /// Extra browser arguments.
    pub args: Vec<String>,
    /// Environment for the browser (fingerprint configuration, display).
    pub env: BTreeMap<String, String>,
    /// Firefox preferences written to `user.js`.
    pub prefs: Vec<(String, Value)>,
    /// The profile keeps cookies and storage: tabs open in the default browser context.
    pub persistent: bool,
    /// Time allowed for the browser to open its pipe.
    pub ready_timeout: Duration,
}

/// A running Camoufox process.
pub struct Browser {
    conn: Arc<Connection>,
    process: Process,
    version: String,
    user_agent: String,
    persistent: bool,
    downloads: Arc<std::sync::Mutex<Vec<Value>>>,
}

impl Browser {
    /// Starts the browser and completes the protocol handshake.
    pub async fn launch(options: &LaunchOptions) -> Result<Self> {
        std::fs::create_dir_all(&options.profile_dir)?;
        write_user_js(options)?;
        let mut args: Vec<String> = vec![
            "-no-remote".into(),
            "--profile".into(),
            options.profile_dir.to_string_lossy().into_owned(),
            "-juggler-pipe".into(),
        ];
        if options.headless {
            args.push("--headless".into());
        }
        // On Windows the program is a Firefox launcher that may exit at once; this keeps it running for as long as the browser.
        if cfg!(windows) {
            args.push("--wait-for-browser".into());
        }
        args.extend(options.args.iter().cloned());
        args.push("-silent".into());
        let spawned = spawn(&SpawnSpec {
            executable: &options.executable,
            args,
            env: options.env.clone(),
        })?;
        let process = spawned.process.clone();

        let (ready_tx, mut ready_rx) = watch::channel(false);
        let stdout = spawned.stdout;
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.contains(READY_LINE) {
                    let _ = ready_tx.send(true);
                }
            }
        });
        let conn = Arc::new(Connection::new(spawned.write, spawned.read));

        let deadline = tokio::time::Instant::now() + options.ready_timeout;
        loop {
            if *ready_rx.borrow() {
                break;
            }
            if let Some(code) = process.try_wait() {
                return Err(Error::Closed(format!(
                    "the browser exited with code {code} before it was ready"
                )));
            }
            if tokio::time::timeout_at(deadline, ready_rx.changed())
                .await
                .is_err()
            {
                process.kill_tree();
                return Err(Error::Timeout("the browser did not open its pipe".into()));
            }
        }

        let prefs: Vec<Value> = options
            .prefs
            .iter()
            .filter(|(_, v)| v.is_boolean() || v.is_number() || v.is_string())
            .map(|(name, value)| json!({"name": name, "value": value}))
            .collect();
        let handshake = async {
            conn.call(
                None,
                "Browser.enable",
                json!({"attachToDefaultContext": options.persistent, "userPrefs": prefs}),
                COMMAND_TIMEOUT,
            )
            .await?;
            conn.call(None, "Browser.getInfo", json!({}), COMMAND_TIMEOUT)
                .await
        }
        .await;
        let info = match handshake {
            Ok(info) => info,
            Err(error) => {
                process.kill_tree();
                return Err(error);
            }
        };
        let text = |k: &str| {
            info.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let downloads = Arc::new(std::sync::Mutex::new(Vec::new()));
        track_downloads(&conn, downloads.clone());
        Ok(Self {
            conn,
            process,
            version: text("version"),
            user_agent: text("userAgent"),
            persistent: options.persistent,
            downloads,
        })
    }

    /// Browser build string, e.g. `Camoufox/152.0.4`.
    pub fn version(&self) -> &str {
        &self.version
    }

    /// User agent the browser reports.
    pub fn user_agent(&self) -> &str {
        &self.user_agent
    }

    /// Operating-system id of the browser process.
    pub fn pid(&self) -> u32 {
        self.process.id()
    }

    /// Whether the browser process is still alive.
    pub fn is_running(&self) -> bool {
        self.process.try_wait().is_none()
    }

    /// Opens a tab in a fresh, isolated browser context.
    pub async fn new_page(&self) -> Result<Page> {
        if self.persistent {
            return self.open_in(None).await;
        }
        let context = self.new_context().await?;
        self.open_in(Some(context)).await
    }

    /// Creates an isolated browser context (own cookies, storage and cache) that disappears with the browser.
    /// Tabs opened with [`Self::new_page_in`] on the same context share that storage, like tabs of one window.
    pub async fn new_context(&self) -> Result<String> {
        let context = self
            .conn
            .call(
                None,
                "Browser.createBrowserContext",
                json!({"removeOnDetach": true}),
                COMMAND_TIMEOUT,
            )
            .await?;
        context
            .get("browserContextId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| Error::Protocol("createBrowserContext returned no id".into()))
    }

    /// Opens a tab in `context` (from [`Self::new_context`]); `None` is the default context.
    pub async fn new_page_in(&self, context: Option<&str>) -> Result<Page> {
        self.open_in(context.map(str::to_owned)).await
    }

    /// Sends a browser-scoped command (cookies, permissions, emulation, downloads ...).
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.conn.call(None, method, params, COMMAND_TIMEOUT).await
    }

    /// Subscribes to browser-wide events (downloads, targets).
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<crate::conn::Event> {
        self.conn.subscribe()
    }

    /// Opens a tab in the default context (the one that owns the persistent profile storage).
    pub async fn new_default_page(&self) -> Result<Page> {
        self.open_in(None).await
    }

    /// Opens a tab and waits until it reports its main frame. A tab whose content process never reports anything (seen
    /// now and then on a fresh browser, with no event at all) is closed and reported as a timeout, so the caller can
    /// start the browser again instead of holding a tab nothing can be done with.
    /// Opens a tab in the window of `opener` (the browser's own `newPage` always creates a window of its own, so two
    /// accounts in one browser would be two windows). The page is told to open an empty tab without a link back to it, so
    /// the new page cannot reach the tab that made it. The tab is in the opener's browser context.
    pub async fn new_tab_from(&self, opener: &Page) -> Result<Page> {
        let mut events = self.conn.subscribe();
        opener
            .evaluate(
                "(() => { window.open('about:blank', '_blank', 'noopener'); return true; })()",
            )
            .await?;
        let opener_id = opener.target_id().to_owned();
        let wait = async {
            loop {
                match events.recv().await {
                    Ok(e)
                        if e.method == "Browser.attachedToTarget"
                            && e.params.pointer("/targetInfo/type").and_then(Value::as_str)
                                == Some("page")
                            && e.params
                                .pointer("/targetInfo/openerId")
                                .and_then(Value::as_str)
                                == Some(opener_id.as_str()) =>
                    {
                        let session = e.params.get("sessionId").and_then(Value::as_str);
                        let target = e
                            .params
                            .pointer("/targetInfo/targetId")
                            .and_then(Value::as_str);
                        return session
                            .zip(target)
                            .map(|(s, t)| (s.to_owned(), t.to_owned()));
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return None,
                }
            }
        };
        let (session, target) = tokio::time::timeout(Duration::from_secs(15), wait)
            .await
            .map_err(|_| Error::Timeout("attachedToTarget".into()))?
            .ok_or_else(|| Error::Closed("the pipe closed while opening a tab".into()))?;
        let page = Page::attach(self.conn.clone(), session, target, events);
        if let Err(e) = page
            .wait_for("main frame", crate::page::FIRST_FRAME_TIMEOUT, |s| {
                s.main_frame.clone()
            })
            .await
        {
            let _ = page.close().await;
            return Err(e);
        }
        Ok(page)
    }

    async fn open_in(&self, context_id: Option<String>) -> Result<Page> {
        let page = self.open_once(context_id).await?;
        if let Err(e) = page
            .wait_for("main frame", crate::page::FIRST_FRAME_TIMEOUT, |s| {
                s.main_frame.clone()
            })
            .await
        {
            let _ = page.close().await;
            return Err(e);
        }
        Ok(page)
    }

    async fn open_once(&self, context_id: Option<String>) -> Result<Page> {
        let mut events = self.conn.subscribe();
        let mut params = json!({});
        if let Some(id) = context_id {
            params["browserContextId"] = Value::String(id);
        }
        let reply = self
            .conn
            .call(None, "Browser.newPage", params, COMMAND_TIMEOUT)
            .await?;
        let target = reply
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Protocol("newPage returned no targetId".into()))?
            .to_owned();
        let wait = async {
            loop {
                match events.recv().await {
                    Ok(e)
                        if e.method == "Browser.attachedToTarget"
                            && e.params
                                .pointer("/targetInfo/targetId")
                                .and_then(Value::as_str)
                                == Some(target.as_str()) =>
                    {
                        return e
                            .params
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return None,
                }
            }
        };
        let session = tokio::time::timeout(Duration::from_secs(15), wait)
            .await
            .map_err(|_| Error::Timeout("attachedToTarget".into()))?
            .ok_or_else(|| Error::Closed("the pipe closed while opening a tab".into()))?;
        Ok(Page::attach(self.conn.clone(), session, target, events))
    }

    /// Downloads the browser reported (newest last, bounded): `uuid`, `url`, `suggestedFileName`, `state`.
    pub fn downloads(&self) -> Vec<Value> {
        self.downloads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Where and whether downloads of a context are saved (`behavior`: `saveToDisk` into `dir`, or `cancel`).
    pub async fn set_download_behavior(
        &self,
        context: Option<&str>,
        behavior: &str,
        dir: Option<&std::path::Path>,
    ) -> Result<()> {
        let mut opts = json!({"behavior": behavior});
        if let Some(d) = dir {
            opts["downloadsDir"] = json!(d.to_string_lossy());
        }
        let mut p = json!({"downloadOptions": opts});
        if let Some(c) = context {
            p["browserContextId"] = json!(c);
        }
        self.call("Browser.setDownloadOptions", p).await.map(drop)
    }

    /// Every cookie of a context (`None` is the default context). The values are credentials: never show them to a model.
    pub async fn cookies(&self, context: Option<&str>) -> Result<Vec<Value>> {
        let p = context.map_or_else(|| json!({}), |c| json!({"browserContextId": c}));
        let r = self.call("Browser.getCookies", p).await?;
        Ok(r.get("cookies")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }

    /// Adds cookies to a context.
    pub async fn set_cookies(&self, context: Option<&str>, cookies: Vec<Value>) -> Result<()> {
        let mut p = json!({"cookies": cookies});
        if let Some(c) = context {
            p["browserContextId"] = json!(c);
        }
        self.call("Browser.setCookies", p).await.map(drop)
    }

    /// Closes the browser: polite request first, then the whole process tree.
    pub async fn close(&self) {
        self.conn.send_close().await;
        if tokio::time::timeout(Duration::from_secs(5), self.process.wait())
            .await
            .is_err()
        {
            self.process.kill_tree();
            self.process.wait().await;
        }
        // Helper processes that outlive the main one die with the tree.
        self.process.kill_tree();
    }

    /// Kills the process tree without a polite request.
    pub fn kill(&self) {
        self.process.kill_tree();
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.process.kill_tree();
    }
}

/// Keeps a bounded list of the downloads the browser reports.
fn track_downloads(conn: &Arc<Connection>, list: Arc<std::sync::Mutex<Vec<Value>>>) {
    let mut events = conn.subscribe();
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(e) if e.method == "Browser.downloadCreated" => {
                    let mut l = list
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if l.len() >= 100 {
                        l.remove(0);
                    }
                    let mut d = e.params.clone();
                    d["state"] = json!("started");
                    l.push(d);
                }
                Ok(e) if e.method == "Browser.downloadFinished" => {
                    let id = e.params.get("uuid").cloned();
                    let mut l = list
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if let Some(d) = l.iter_mut().find(|d| d.get("uuid") == id.as_ref()) {
                        let failed = e.params.get("canceled").and_then(Value::as_bool)
                            == Some(true)
                            || e.params
                                .get("error")
                                .and_then(Value::as_str)
                                .is_some_and(|x| !x.is_empty());
                        d["state"] = json!(if failed { "failed" } else { "finished" });
                    }
                }
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
    });
}

fn write_user_js(options: &LaunchOptions) -> Result<()> {
    let mut text = String::new();
    for (name, value) in &options.prefs {
        let value = serde_json::to_string(value).map_err(|e| Error::Protocol(e.to_string()))?;
        let name = serde_json::to_string(name).map_err(|e| Error::Protocol(e.to_string()))?;
        text.push_str(&format!("user_pref({name}, {value});\n"));
    }
    std::fs::write(options.profile_dir.join("user.js"), text)?;
    Ok(())
}
