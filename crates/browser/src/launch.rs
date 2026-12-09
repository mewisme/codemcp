//! Getting a DevTools connection and ONE owned page from each backend, and tearing it down again.

use crate::cdp::Cdp;
use crate::error::BrowserError;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

pub(crate) const CALL: Duration = Duration::from_secs(20);

/// How a session's browser is torn down.
pub(crate) enum Closer {
    /// A browser process this gateway started: its profile directory is removed unless it is a persistent one.
    Process(Box<ProcessCloser>),
    /// A tab in the editor's Integrated Browser: only the tab this session created is closed.
    Tab,
}

pub(crate) struct ProcessCloser {
    child: Option<Child>,
    pid: Option<u32>,
    dir: PathBuf,
    keep_dir: bool,
}

/// A live DevTools connection with the single page a session owns.
pub(crate) struct Connection {
    pub cdp: Cdp,
    /// Flat DevTools session id of the page.
    pub page: String,
    /// Target id of the page.
    pub target: String,
    pub closer: Mutex<Option<Closer>>,
}

/// How to start an installed browser.
pub(crate) struct ExternalLaunch<'a> {
    pub exe: &'a Path,
    pub dir: PathBuf,
    pub keep_dir: bool,
    pub headless: bool,
    /// How long the browser may take to publish its DevTools endpoint.
    pub startup: Duration,
}

/// Reserves a free loopback port for the DevTools endpoint. An explicit port (not `0`) keeps the browser's
/// page-visible automation state the same as a manually started one; the endpoint is read back over HTTP.
pub(crate) fn reserve_port() -> Result<u16, BrowserError> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|_| BrowserError::Failed("no free loopback port for the browser".to_owned()))?;
    l.local_addr()
        .map(|a| a.port())
        .map_err(|_| BrowserError::Failed("no free loopback port for the browser".to_owned()))
}

/// One plain `GET` to the loopback DevTools HTTP endpoint (bounded, no redirects, body only).
async fn http_get(port: u16, path: &str) -> Option<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let work = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .ok()?;
        let req =
            format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.ok()?;
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        // The browser may keep the connection open: stop at the end of the declared body.
        let (head, body) = loop {
            let n = s.read(&mut chunk).await.ok()?;
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf).into_owned();
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let want = head
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                if n == 0 || body.len() >= want {
                    break (head.to_owned(), body.to_owned());
                }
            } else if n == 0 || buf.len() > 256 * 1024 {
                return None;
            }
        };
        head.contains(" 200 ").then_some(body)
    };
    tokio::time::timeout(Duration::from_secs(2), work)
        .await
        .ok()
        .flatten()
}

/// The browser-level DevTools WebSocket published at `port`, when something there answers like a browser.
pub(crate) async fn ws_from_port(port: u16) -> Option<String> {
    let body = http_get(port, "/json/version").await?;
    let v: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    let ws = v["webSocketDebuggerUrl"].as_str()?.to_owned();
    crate::cdp::is_loopback_ws(&ws).then_some(ws)
}

async fn spawn_raw(
    exe: &Path,
    dir: &Path,
    keep_dir: bool,
    extra: &[&str],
    startup: Duration,
) -> Result<(String, RawLaunch, u16), BrowserError> {
    tokio::fs::create_dir_all(dir).await.map_err(|_| {
        BrowserError::Failed("could not create a browser profile directory".to_owned())
    })?;
    // A stale endpoint file from an earlier run of a persistent profile would point at a dead process.
    let _ = tokio::fs::remove_file(dir.join("DevToolsActivePort")).await;
    let port = reserve_port()?;
    let mut cmd = Command::new(exe);
    cmd.arg(format!("--user-data-dir={}", dir.display()))
        .arg(format!("--remote-debugging-port={port}"))
        .args(["--remote-debugging-address=127.0.0.1", "--no-first-run"])
        .arg("--no-default-browser-check")
        .args(extra)
        .arg("about:blank")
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
    let mut raw = RawLaunch {
        child: Some(child),
        dir: dir.to_path_buf(),
        keep_dir,
        pid,
    };
    match wait_for_endpoint(port, &mut raw, startup).await {
        Ok(ws) => Ok((ws, raw, port)),
        Err(e) => {
            raw.abandon().await;
            Err(e)
        }
    }
}

pub(crate) async fn launch_external(spec: ExternalLaunch<'_>) -> Result<Connection, BrowserError> {
    let mut extra = vec![
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--password-store=basic",
        "--window-size=1280,900",
    ];
    if spec.headless {
        extra.push("--headless=new");
    }
    let (ws, mut raw, _) =
        spawn_raw(spec.exe, &spec.dir, spec.keep_dir, &extra, spec.startup).await?;
    let pid = raw.pid;
    let cdp = match Cdp::connect(&ws).await {
        Ok(c) => c,
        Err(e) => {
            raw.abandon().await;
            return Err(BrowserError::Failed(e));
        }
    };
    let (page, target) = match attach_first_page(&cdp).await {
        Ok(p) => p,
        Err(e) => {
            raw.abandon().await;
            return Err(BrowserError::Failed(e));
        }
    };
    Ok(Connection {
        cdp,
        page,
        target,
        closer: Mutex::new(Some(Closer::Process(Box::new(ProcessCloser {
            child: raw.child.take(),
            pid,
            dir: spec.dir,
            keep_dir: spec.keep_dir,
        })))),
    })
}

/// Connects to an Integrated Browser proxy and opens a NEW tab that only this session controls. Tabs the user
/// already has are never attached to.
pub(crate) async fn connect_integrated(ws: &str) -> Result<Connection, BrowserError> {
    let cdp = Cdp::connect(ws).await.map_err(BrowserError::Failed)?;
    let created = cdp
        .call(
            "Target.createTarget",
            json!({"url": "about:blank"}),
            None,
            CALL,
        )
        .await
        .map_err(BrowserError::Failed)?;
    let target = created["targetId"].as_str().unwrap_or_default().to_owned();
    if target.is_empty() {
        return Err(BrowserError::Failed("the editor opened no tab".to_owned()));
    }
    match attach(&cdp, &target).await {
        Ok(page) => Ok(Connection {
            cdp,
            page,
            target,
            closer: Mutex::new(Some(Closer::Tab)),
        }),
        Err(e) => {
            let _ = cdp
                .call(
                    "Target.closeTarget",
                    json!({"targetId": target}),
                    None,
                    CALL,
                )
                .await;
            Err(BrowserError::Failed(e))
        }
    }
}

impl Connection {
    /// Closes what the session owns. The user's own tabs and the editor stay.
    pub(crate) async fn shut(&self) {
        let closer = self
            .closer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        let Some(closer) = closer else { return };
        match closer {
            Closer::Tab => {
                let _ = self
                    .cdp
                    .call(
                        "Target.closeTarget",
                        json!({"targetId": self.target}),
                        None,
                        Duration::from_secs(3),
                    )
                    .await;
                self.cdp.disconnect();
            }
            Closer::Process(p) => {
                let ProcessCloser {
                    child,
                    pid,
                    dir,
                    keep_dir,
                } = *p;
                let _ = self
                    .cdp
                    .call("Browser.close", json!({}), None, Duration::from_secs(2))
                    .await;
                if let Some(mut c) = child {
                    if tokio::time::timeout(Duration::from_secs(3), c.wait())
                        .await
                        .is_err()
                        && let Some(p) = pid
                    {
                        kill_tree(p).await;
                        let _ = c.wait().await;
                    }
                    // The main process may exit while helper processes linger: sweep the tree once more.
                    if let Some(p) = pid {
                        kill_tree(p).await;
                    }
                }
                if !keep_dir {
                    remove_dir(&dir).await;
                }
            }
        }
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        match &*self
            .closer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            Some(Closer::Process(p)) => p.pid,
            _ => None,
        }
    }
}

struct RawLaunch {
    child: Option<Child>,
    dir: PathBuf,
    keep_dir: bool,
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
        if !self.keep_dir {
            remove_dir(&self.dir).await;
        }
    }
}

pub(crate) async fn remove_dir(dir: &Path) {
    // Windows keeps files locked for a moment after the process exits.
    for _ in 0..20 {
        if tokio::fs::remove_dir_all(dir).await.is_ok() || !dir.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

pub(crate) async fn kill_tree(pid: u32) {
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
    port: u16,
    launch: &mut RawLaunch,
    startup: Duration,
) -> Result<String, BrowserError> {
    let end = Instant::now() + startup;
    loop {
        if let Some(ws) = ws_from_port(port).await {
            return Ok(ws);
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

/// A browser that owns ONE persistent profile directory and serves several tabs (one per managed session).
/// Either this process launched it, or it attached to the instance that already owned the profile.
pub(crate) struct SharedBrowser {
    /// Browser-level DevTools WebSocket (loopback).
    pub ws: String,
    raw: Option<RawLaunch>,
    /// The endpoint record this process wrote (only for a browser it launched).
    record: Option<PathBuf>,
}

impl SharedBrowser {
    /// The browser still answers.
    pub(crate) async fn reachable(&self) -> bool {
        match Cdp::connect(&self.ws).await {
            Ok(c) => {
                let ok = c
                    .call(
                        "Browser.getVersion",
                        json!({}),
                        None,
                        Duration::from_secs(3),
                    )
                    .await
                    .is_ok();
                c.disconnect();
                ok
            }
            Err(_) => false,
        }
    }

    /// Closes a browser this process launched (never an attached one).
    pub(crate) async fn stop(self) {
        if let Some(r) = &self.record {
            let _ = tokio::fs::remove_file(r).await;
        }
        let Some(mut raw) = self.raw else { return };
        if let Ok(c) = Cdp::connect(&self.ws).await {
            let _ = c
                .call("Browser.close", json!({}), None, Duration::from_secs(2))
                .await;
            c.disconnect();
        }
        if let Some(mut child) = raw.child.take() {
            if tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_err()
                && let Some(p) = raw.pid
            {
                kill_tree(p).await;
                let _ = child.wait().await;
            }
            if let Some(p) = raw.pid {
                kill_tree(p).await;
            }
        }
    }
}

/// Whether a running browser holds `dir` (its singleton lock is taken). Used only to refuse launching a second
/// owner of a profile that no endpoint of ours reaches.
pub(crate) fn profile_held(dir: &Path) -> bool {
    #[cfg(windows)]
    {
        let lock = dir.join("lockfile");
        lock.exists() && std::fs::OpenOptions::new().write(true).open(&lock).is_err()
    }
    #[cfg(not(windows))]
    {
        let lock = dir.join("SingletonLock");
        let Ok(target) = std::fs::read_link(&lock) else {
            return false;
        };
        let pid = target
            .to_string_lossy()
            .rsplit('-')
            .next()
            .and_then(|p| p.parse::<u32>().ok());
        match pid {
            Some(p) if cfg!(target_os = "linux") => Path::new(&format!("/proc/{p}")).exists(),
            _ => true,
        }
    }
}

/// FNV-1a of a directory path: the name of its endpoint record.
pub(crate) fn record_name(dir: &Path) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in dir.to_string_lossy().to_lowercase().bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}.json")
}

async fn recorded_port(record: &Path, dir: &Path) -> Option<u16> {
    let text = tokio::fs::read_to_string(record).await.ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    // A record is only believed while a browser still holds the profile.
    if !profile_held(dir) {
        return None;
    }
    u16::try_from(v["port"].as_u64()?).ok()
}

/// Attaches to the browser that owns `dir` through the endpoint that was recorded when it was started with a
/// DevTools port (`record`, kept outside the profile) or that it published itself (`DevToolsActivePort`), or starts
/// one when nothing holds the profile. A profile held by a browser we cannot reach is `profile_in_use`: no
/// competitor is launched and the running browser is not touched. The profile directory is never deleted or
/// recreated, and the browser is started with no flag that marks it as automated.
pub(crate) async fn open_shared(
    exe: Option<&Path>,
    dir: &Path,
    record: &Path,
    headless: bool,
    startup: Duration,
) -> Result<SharedBrowser, BrowserError> {
    let mut ports = Vec::new();
    if let Some(p) = recorded_port(record, dir).await {
        ports.push(p);
    }
    if let Ok(text) = tokio::fs::read_to_string(dir.join("DevToolsActivePort")).await
        && let Some(p) = text
            .lines()
            .next()
            .and_then(|l| l.trim().parse::<u16>().ok())
    {
        ports.push(p);
    }
    for port in ports {
        if let Some(ws) = ws_from_port(port).await {
            let shared = SharedBrowser {
                ws,
                raw: None,
                record: None,
            };
            if shared.reachable().await {
                return Ok(shared);
            }
        }
    }
    if profile_held(dir) {
        return Err(BrowserError::Unavailable(
            "profile_in_use: a browser that CodeMCP cannot reach already has this profile open; close it, or reopen it with CodeMCP's debugging port, then try again".to_owned(),
        ));
    }
    let exe = exe.ok_or_else(|| {
        BrowserError::Unavailable("no installed browser was found or chosen".to_owned())
    })?;
    let mut extra = vec!["--profile-directory=Default"];
    if headless {
        extra.push("--headless=new");
    }
    let (ws, raw, port) = spawn_raw(exe, dir, true, &extra, startup).await?;
    if let Some(parent) = record.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let _ = tokio::fs::write(record, json!({"port": port, "pid": raw.pid}).to_string()).await;
    Ok(SharedBrowser {
        ws,
        raw: Some(raw),
        record: Some(record.to_path_buf()),
    })
}

async fn attach(cdp: &Cdp, target: &str) -> Result<String, String> {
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

/// A process this gateway just started has exactly one page of its own (the start page): attach to it.
async fn attach_first_page(cdp: &Cdp) -> Result<(String, String), String> {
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
    let sid = attach(cdp, &target).await?;
    Ok((sid, target))
}
