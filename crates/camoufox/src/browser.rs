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
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::watch;

const READY_LINE: &str = "Juggler listening to the pipe";

/// Reads the browser's output to its end, so it never blocks on a full pipe, and says when the ready line came. The
/// output is read as bytes: a line that is not UTF-8 is no reason to stop.
async fn watch_output(output: impl AsyncRead + Unpin, ready: watch::Sender<bool>) {
    let mut reader = BufReader::new(output);
    let mut line = Vec::new();
    while reader
        .read_until(b'\n', &mut line)
        .await
        .is_ok_and(|n| n > 0)
    {
        if line
            .windows(READY_LINE.len())
            .any(|w| w == READY_LINE.as_bytes())
        {
            let _ = ready.send(true);
        }
        line.clear();
    }
}

/// Waits until the browser is ready, has exited (`exited` gives its code) or `deadline` passed.
async fn wait_ready(
    mut ready: watch::Receiver<bool>,
    mut exited: impl FnMut() -> Option<u32>,
    deadline: tokio::time::Instant,
) -> Result<()> {
    loop {
        if *ready.borrow() {
            return Ok(());
        }
        if let Some(code) = exited() {
            return Err(Error::Closed(format!(
                "the browser exited with code {code} before it was ready"
            )));
        }
        let timed_out = match tokio::time::timeout_at(deadline, ready.changed()).await {
            Ok(Ok(())) => false,
            // The output ended while the browser runs: nothing to wait on but the exit and the deadline.
            Ok(Err(_)) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                tokio::time::Instant::now() >= deadline
            }
            Err(_) => true,
        };
        if timed_out {
            return Err(Error::Timeout("the browser did not open its pipe".into()));
        }
    }
}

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
    own: Arc<OwnTargets>,
}

/// Targets this client asked for, so a page something else opened can be told apart from them.
#[derive(Default)]
struct OwnTargets {
    /// Held (shared) while a tab is being opened: its id is known only once the browser answered.
    opening: tokio::sync::RwLock<()>,
    ids: std::sync::Mutex<std::collections::HashSet<String>>,
}

impl OwnTargets {
    fn ids(&self) -> std::sync::MutexGuard<'_, std::collections::HashSet<String>> {
        self.ids
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Kills the browser when dropped without [`Self::release`]: for a launch that is abandoned, and for a runtime that ends
/// while the browser runs. Nobody else would end the process then.
struct KillOnDrop(Option<Process>);

impl KillOnDrop {
    fn release(mut self) {
        self.0 = None;
    }
}

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Some(p) = &self.0 {
            p.kill_tree();
        }
    }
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
        let abandoned = KillOnDrop(Some(process.clone()));

        let (ready_tx, ready_rx) = watch::channel(false);
        let stdout = spawned.stdout;
        // A runtime waits for its blocking reads before it is gone, and those on the pipes end only with the browser.
        let orphaned = KillOnDrop(Some(process.clone()));
        tokio::spawn(async move {
            watch_output(stdout, ready_tx).await;
            orphaned.release();
        });
        let conn = Arc::new(Connection::new(spawned.write, spawned.read));

        let deadline = tokio::time::Instant::now() + options.ready_timeout;
        wait_ready(ready_rx, || process.try_wait(), deadline).await?;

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
        let info = handshake?;
        let text = |k: &str| {
            info.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let downloads = Arc::new(std::sync::Mutex::new(Vec::new()));
        track_downloads(&conn, downloads.clone());
        abandoned.release();
        Ok(Self {
            conn,
            process,
            version: text("version"),
            user_agent: text("userAgent"),
            persistent: options.persistent,
            downloads,
            own: Arc::default(),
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

    /// Opens a tab in `context` (from [`Self::new_context`]); `None` is the default context, the one that owns the
    /// persistent profile storage.
    pub async fn new_page_in(&self, context: Option<&str>) -> Result<Page> {
        self.open_in(context.map(str::to_owned)).await
    }

    /// Sends a browser-scoped command (cookies, permissions, emulation, downloads ...).
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.conn.call(None, method, params, COMMAND_TIMEOUT).await
    }

    /// Pages that open from now on without [`Self::new_page`] or [`Self::new_page_in`]: links that open a new tab,
    /// `window.open`, windows a person opens. The channel ends with the browser; a later call replaces the earlier one.
    pub fn opened_pages(&self) -> tokio::sync::mpsc::UnboundedReceiver<Page> {
        let mut targets = self.conn.watch_targets();
        let (conn, own) = (Arc::downgrade(&self.conn), self.own.clone());
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(t) = targets.recv().await {
                if !t.has_opener {
                    drop(own.opening.write().await);
                    if own.ids().remove(&t.target_id) {
                        continue;
                    }
                }
                let Some(conn) = conn.upgrade() else { return };
                if tx.send(Page::attach(conn, t.session_id, t.events)).is_err() {
                    return;
                }
            }
        });
        rx
    }

    /// Subscribes to browser-wide events (downloads, targets).
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<crate::conn::Event> {
        self.conn.subscribe()
    }

    /// Opens a tab and waits until it reports its main frame. A tab whose content process never reports anything (seen
    /// now and then on a fresh browser, with no event at all) is closed and reported as a timeout, so the caller can
    /// start the browser again instead of holding a tab nothing can be done with.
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
        let target = {
            let _opening = self.own.opening.read().await;
            let reply = self
                .conn
                .call(None, "Browser.newPage", params, COMMAND_TIMEOUT)
                .await?;
            let target = reply
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Protocol("newPage returned no targetId".into()))?
                .to_owned();
            self.own.ids().insert(target.clone());
            target
        };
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
        Ok(Page::attach(self.conn.clone(), session, events))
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
                    let mut d = Value::clone(&e.params);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_line_that_is_not_text_does_not_hide_the_ready_line() {
        let output = [&b"\xff\xfe noise\n"[..], READY_LINE.as_bytes(), b"\n"].concat();
        let (tx, rx) = watch::channel(false);
        watch_output(&output[..], tx).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        wait_ready(rx, || None, deadline).await.unwrap();
    }

    #[tokio::test]
    async fn an_output_that_ends_early_is_not_polled_without_a_pause() {
        let (tx, rx) = watch::channel(false);
        watch_output(&b""[..], tx).await;
        let mut checks = 0;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
        let exited = || {
            checks += 1;
            None
        };
        let error = wait_ready(rx, exited, deadline).await.unwrap_err();
        assert!(matches!(error, Error::Timeout(_)), "{error}");
        assert!(checks <= 10, "{checks} checks in 300 ms");
    }
}
