//! Session lifecycle: launch, ownership, generation fencing, operations, shutdown.

use crate::cdp::Cdp;
use crate::detect::{Availability, detect_executable};
use crate::page::{SNAPSHOT_JS, focus_js, locate_js, valid_ref};
use crate::policy::check_url;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

const CALL: Duration = Duration::from_secs(20);

/// Failures of browser operations. None of them carries page content, URLs or file paths.
#[derive(Debug, thiserror::Error)]
pub enum BrowserError {
    /// No browser can be started here.
    #[error("{0}")]
    Unavailable(String),
    /// Bad arguments, or a session that does not exist for this caller.
    #[error("{0}")]
    InvalidRequest(String),
    /// Session limits reached.
    #[error("{0}")]
    Capacity(String),
    /// The session belongs to an earlier workspace activation and was closed.
    #[error("the session belonged to an earlier workspace activation and was closed")]
    Stale,
    /// The browser exited or crashed; the session was removed.
    #[error("the browser session ended unexpectedly and was removed")]
    Crashed,
    /// A policy refusal (for example typing into a password field).
    #[error("{0}")]
    Refused(String),
    /// Anything else the browser reported.
    #[error("{0}")]
    Failed(String),
}

/// Manager settings.
#[derive(Debug, Clone)]
pub struct Config {
    /// Browser program; `None` auto-detects.
    pub executable: Option<PathBuf>,
    /// Run without a visible window (CI, servers). Interactive sign-in needs `false`.
    pub headless: bool,
    /// Sessions open at once.
    pub max_sessions: usize,
    /// Sessions one caller may have open.
    pub max_per_owner: usize,
    /// Directory for throw-away profiles (outside any project).
    pub profile_root: PathBuf,
}

impl Config {
    /// Conservative defaults: visible window, 3 sessions, 2 per caller.
    pub fn new(profile_root: PathBuf) -> Self {
        Self {
            executable: None,
            headless: false,
            max_sessions: 3,
            max_per_owner: 2,
            profile_root,
        }
    }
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
}

/// A page snapshot as JSON: `url`, `title`, `text`, `elements`.
pub type Snapshot = Value;

struct Session {
    id: String,
    owner: String,
    generation: u64,
    pid: Option<u32>,
    child: Mutex<Option<Child>>,
    dir: PathBuf,
    cdp: Cdp,
    page: String,
    op: tokio::sync::Mutex<()>,
}

struct Inner {
    cfg: Config,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    seq: AtomicU64,
    launching: AtomicU64,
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

impl Manager {
    /// Creates a manager; nothing is launched until a session is opened.
    pub fn new(cfg: Config) -> Self {
        Self {
            inner: Arc::new(Inner {
                cfg,
                sessions: Mutex::default(),
                seq: AtomicU64::new(1),
                launching: AtomicU64::new(0),
            }),
        }
    }

    /// Whether a browser is installed (checked live).
    pub fn availability(&self) -> Availability {
        let exe = detect_executable(self.inner.cfg.executable.as_deref());
        Availability::of(exe.as_deref(), self.inner.cfg.executable.is_some())
    }

    /// Starts an isolated session for `owner` in `generation`, optionally navigating to `url`.
    pub async fn open(
        &self,
        owner: &str,
        generation: u64,
        url: Option<&str>,
    ) -> Result<SessionInfo, BrowserError> {
        if let Some(u) = url {
            check_url(u)?;
        }
        let exe = detect_executable(self.inner.cfg.executable.as_deref()).ok_or_else(|| {
            BrowserError::Unavailable(format!(
                "{} Browser tools need a local Chrome, Edge or Chromium; all other CodeMCP tools are unaffected. \
                 Alternatives: use a web-fetch capability of your MCP client, or set CODEMCP_BROWSER_PATH.",
                self.availability().reason.unwrap_or_default()
            ))
        })?;
        {
            let s = lock(&self.inner.sessions);
            let launching =
                usize::try_from(self.inner.launching.load(Ordering::SeqCst)).unwrap_or(0);
            if s.len() + launching >= self.inner.cfg.max_sessions {
                return Err(BrowserError::Capacity(format!(
                    "at most {} browser sessions may be open at once; close one first",
                    self.inner.cfg.max_sessions
                )));
            }
            if s.values().filter(|x| x.owner == owner).count() >= self.inner.cfg.max_per_owner {
                return Err(BrowserError::Capacity(format!(
                    "you already have {} browser sessions open; close one first",
                    self.inner.cfg.max_per_owner
                )));
            }
        }
        self.inner.launching.fetch_add(1, Ordering::SeqCst);
        let made = self.launch(&exe, owner, generation).await;
        self.inner.launching.fetch_sub(1, Ordering::SeqCst);
        let session = made?;
        let id = session.id.clone();
        lock(&self.inner.sessions).insert(id.clone(), session.clone());
        if let Some(u) = url
            && let Err(e) = self.navigate(owner, generation, &id, u).await
        {
            self.close(owner, &id).await;
            return Err(e);
        }
        self.describe(&session).await
    }

    async fn launch(
        &self,
        exe: &std::path::Path,
        owner: &str,
        generation: u64,
    ) -> Result<Arc<Session>, BrowserError> {
        let n = self.inner.seq.fetch_add(1, Ordering::SeqCst);
        let nonce =
            std::hash::BuildHasher::hash_one(&std::collections::hash_map::RandomState::new(), n);
        let id = format!("br-{nonce:08x}");
        let dir = self.inner.cfg.profile_root.join(&id);
        tokio::fs::create_dir_all(&dir).await.map_err(|_| {
            BrowserError::Failed("could not create a browser profile directory".to_owned())
        })?;
        let mut cmd = Command::new(exe);
        cmd.arg(format!("--user-data-dir={}", dir.display())).args([
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-sync",
            "--disable-background-networking",
            "--disable-component-update",
            "--password-store=basic",
            "--window-size=1280,900",
        ]);
        if self.inner.cfg.headless {
            cmd.arg("--headless=new");
        }
        cmd.arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd
            .spawn()
            .map_err(|_| BrowserError::Failed("the browser could not be started".to_owned()))?;
        codemcp_cloudflare::adopt_into_kill_on_close_job(&child);
        let pid = child.id();
        let mut session = RawLaunch {
            child: Some(child),
            dir: dir.clone(),
            pid,
        };
        let ws = match wait_for_endpoint(&dir, &mut session).await {
            Ok(u) => u,
            Err(e) => {
                session.abandon().await;
                return Err(e);
            }
        };
        let cdp = match Cdp::connect(&ws).await {
            Ok(c) => c,
            Err(e) => {
                session.abandon().await;
                return Err(BrowserError::Failed(e));
            }
        };
        let page = match attach_page(&cdp).await {
            Ok(p) => p,
            Err(e) => {
                session.abandon().await;
                return Err(BrowserError::Failed(e));
            }
        };
        Ok(Arc::new(Session {
            id,
            owner: owner.to_owned(),
            generation,
            pid,
            child: Mutex::new(session.child.take()),
            dir,
            cdp,
            page,
            op: tokio::sync::Mutex::new(()),
        }))
    }

    /// Looks a session up for `owner`; other callers' sessions and unknown ids are indistinguishable.
    async fn session(
        &self,
        owner: &str,
        generation: u64,
        id: &str,
    ) -> Result<Arc<Session>, BrowserError> {
        let s = lock(&self.inner.sessions).get(id).cloned();
        let unknown = || BrowserError::InvalidRequest("no such browser session".to_owned());
        let s = s.filter(|s| s.owner == owner).ok_or_else(unknown)?;
        if s.generation != generation {
            self.close(owner, id).await;
            return Err(BrowserError::Stale);
        }
        if s.cdp.is_closed() {
            self.close(owner, id).await;
            return Err(BrowserError::Crashed);
        }
        Ok(s)
    }

    async fn eval(&self, s: &Session, expression: &str) -> Result<String, BrowserError> {
        let r = s
            .cdp
            .call(
                "Runtime.evaluate",
                json!({"expression": expression, "returnByValue": true, "awaitPromise": false}),
                Some(&s.page),
                CALL,
            )
            .await
            .map_err(|e| self.failed(s, &e))?;
        if r.get("exceptionDetails").is_some() {
            return Err(BrowserError::Failed(
                "the page rejected the operation".to_owned(),
            ));
        }
        Ok(r["result"]["value"].as_str().unwrap_or_default().to_owned())
    }

    fn failed(&self, s: &Session, e: &str) -> BrowserError {
        if s.cdp.is_closed() {
            BrowserError::Crashed
        } else {
            BrowserError::Failed(e.to_owned())
        }
    }

    async fn describe(&self, s: &Session) -> Result<SessionInfo, BrowserError> {
        let v = self
            .eval(
                s,
                "JSON.stringify({url: location.href, title: document.title})",
            )
            .await?;
        let v: Value = serde_json::from_str(&v).unwrap_or_default();
        Ok(SessionInfo {
            id: s.id.clone(),
            url: strip_query(v["url"].as_str().unwrap_or("")),
            title: v["title"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(200)
                .collect(),
        })
    }

    /// Navigates and waits for the load event (at most 30 s).
    pub async fn navigate(
        &self,
        owner: &str,
        generation: u64,
        id: &str,
        url: &str,
    ) -> Result<SessionInfo, BrowserError> {
        check_url(url)?;
        let s = self.session(owner, generation, id).await?;
        let _g = s.op.lock().await;
        let mut events = s.cdp.subscribe();
        let r = s
            .cdp
            .call("Page.navigate", json!({"url": url}), Some(&s.page), CALL)
            .await
            .map_err(|e| self.failed(&s, &e))?;
        if r.get("errorText").is_some() {
            return Err(BrowserError::Failed(
                "the page could not be loaded".to_owned(),
            ));
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        while let Ok(Ok(ev)) = tokio::time::timeout(
            deadline.saturating_duration_since(Instant::now()),
            events.recv(),
        )
        .await
        {
            if ev["method"] == "Page.loadEventFired" && ev["sessionId"] == s.page.as_str() {
                break;
            }
        }
        self.describe(&s).await
    }

    /// Text and interactive elements of the page. The content is UNTRUSTED input from the web.
    pub async fn snapshot(
        &self,
        owner: &str,
        generation: u64,
        id: &str,
    ) -> Result<Snapshot, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = s.op.lock().await;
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
        s.cdp
            .call("Input.dispatchMouseEvent", p, Some(&s.page), CALL)
            .await
            .map(|_| ())
            .map_err(|e| self.failed(s, &e))
    }

    /// Clicks an element of the latest snapshot with real mouse events.
    pub async fn click(
        &self,
        owner: &str,
        generation: u64,
        id: &str,
        reference: &str,
    ) -> Result<SessionInfo, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = s.op.lock().await;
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
        generation: u64,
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
        let _g = s.op.lock().await;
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
        s.cdp
            .call(
                "Input.insertText",
                json!({"text": text}),
                Some(&s.page),
                CALL,
            )
            .await
            .map_err(|e| self.failed(&s, &e))?;
        if submit {
            for kind in ["keyDown", "keyUp"] {
                let mut p = json!({"type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13});
                if kind == "keyDown" {
                    p["text"] = json!("\r");
                }
                s.cdp
                    .call("Input.dispatchKeyEvent", p, Some(&s.page), CALL)
                    .await
                    .map_err(|e| self.failed(&s, &e))?;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        self.describe(&s).await
    }

    /// PNG of the visible page, base64-encoded.
    pub async fn screenshot(
        &self,
        owner: &str,
        generation: u64,
        id: &str,
    ) -> Result<String, BrowserError> {
        let s = self.session(owner, generation, id).await?;
        let _g = s.op.lock().await;
        let r = s
            .cdp
            .call(
                "Page.captureScreenshot",
                json!({"format": "png"}),
                Some(&s.page),
                Duration::from_secs(30),
            )
            .await
            .map_err(|e| self.failed(&s, &e))?;
        r["data"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| BrowserError::Failed("no screenshot data".to_owned()))
    }

    /// OS process id of a session's browser (for health checks and tests).
    pub fn process_id(&self, owner: &str, id: &str) -> Option<u32> {
        lock(&self.inner.sessions)
            .get(id)
            .filter(|s| s.owner == owner)
            .and_then(|s| s.pid)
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

    /// Closes a session of `owner`. Unknown ids are ignored.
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
            s.shut().await;
        }
    }

    /// Closes every session whose generation differs from `current` (all of them when `None`).
    pub async fn fence(&self, current: Option<u64>) {
        let stale: Vec<Arc<Session>> = {
            let mut m = lock(&self.inner.sessions);
            let ids: Vec<String> = m
                .values()
                .filter(|s| Some(s.generation) != current)
                .map(|s| s.id.clone())
                .collect();
            ids.iter().filter_map(|i| m.remove(i)).collect()
        };
        for s in stale {
            s.shut().await;
        }
    }

    /// Closes everything.
    pub async fn shutdown(&self) {
        self.fence(None).await;
    }
}

impl Session {
    async fn shut(&self) {
        let _ = self
            .cdp
            .call("Browser.close", json!({}), None, Duration::from_secs(2))
            .await;
        let child = lock(&self.child).take();
        if let Some(mut c) = child {
            if tokio::time::timeout(Duration::from_secs(3), c.wait())
                .await
                .is_err()
                && let Some(p) = self.pid
            {
                kill_tree(p).await;
                let _ = c.wait().await;
            }
            // The main process may exit while helper processes linger: sweep the tree once more.
            if let Some(p) = self.pid {
                kill_tree(p).await;
            }
        }
        remove_dir(&self.dir).await;
    }
}

struct RawLaunch {
    child: Option<Child>,
    dir: PathBuf,
    pid: Option<u32>,
}

impl RawLaunch {
    async fn abandon(&mut self) {
        if let Some(p) = self.pid {
            kill_tree(p).await;
        }
        if let Some(mut c) = self.child.take() {
            let _ = c.wait().await;
        }
        remove_dir(&self.dir).await;
    }
}

async fn remove_dir(dir: &std::path::Path) {
    // Windows keeps files locked for a moment after the process exits.
    for _ in 0..20 {
        if tokio::fs::remove_dir_all(dir).await.is_ok() || !dir.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    let (prog, args) = (
        "taskkill",
        vec![
            "/pid".to_owned(),
            pid.to_string(),
            "/T".to_owned(),
            "/F".to_owned(),
        ],
    );
    #[cfg(not(windows))]
    let (prog, args) = ("kill", vec!["-KILL".to_owned(), format!("-{pid}")]);
    let _ = Command::new(prog)
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

async fn wait_for_endpoint(
    dir: &std::path::Path,
    launch: &mut RawLaunch,
) -> Result<String, BrowserError> {
    let file = dir.join("DevToolsActivePort");
    let end = Instant::now() + Duration::from_secs(25);
    loop {
        if let Ok(text) = tokio::fs::read_to_string(&file).await {
            let mut l = text.lines();
            if let (Some(port), Some(path)) = (l.next(), l.next())
                && port.parse::<u16>().is_ok()
            {
                return Ok(format!("ws://127.0.0.1:{port}{path}"));
            }
        }
        if let Some(c) = launch.child.as_mut()
            && matches!(c.try_wait(), Ok(Some(_)))
        {
            return Err(BrowserError::Failed(
                "the browser exited during startup".to_owned(),
            ));
        }
        if Instant::now() > end {
            return Err(BrowserError::Failed(
                "the browser did not become ready in time".to_owned(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn attach_page(cdp: &Cdp) -> Result<String, String> {
    let t = cdp.call("Target.getTargets", json!({}), None, CALL).await?;
    let existing = t["targetInfos"]
        .as_array()
        .and_then(|a| a.iter().find(|x| x["type"] == "page"))
        .and_then(|x| x["targetId"].as_str())
        .map(str::to_owned);
    let target = match existing {
        Some(id) => id,
        None => cdp
            .call(
                "Target.createTarget",
                json!({"url": "about:blank"}),
                None,
                CALL,
            )
            .await?["targetId"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    };
    let a = cdp
        .call(
            "Target.attachToTarget",
            json!({"targetId": target, "flatten": true}),
            None,
            CALL,
        )
        .await?;
    let sid = a["sessionId"]
        .as_str()
        .ok_or("no target session")?
        .to_owned();
    cdp.call("Page.enable", json!({}), Some(&sid), CALL).await?;
    Ok(sid)
}
