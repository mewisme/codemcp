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
    /// The page is the editor browser's own start page (the editor opened it on the address the session wanted) rather
    /// than a tab this session created.
    pub adopted: bool,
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

pub(crate) async fn launch_external(spec: ExternalLaunch<'_>) -> Result<Connection, BrowserError> {
    tokio::fs::create_dir_all(&spec.dir).await.map_err(|_| {
        BrowserError::Failed("could not create a browser profile directory".to_owned())
    })?;
    // A stale endpoint file from an earlier run of a persistent profile would point at a dead process.
    let _ = tokio::fs::remove_file(spec.dir.join("DevToolsActivePort")).await;
    let mut cmd = Command::new(spec.exe);
    cmd.arg(format!("--user-data-dir={}", spec.dir.display()))
        .args([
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
    if spec.headless {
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
    let mut raw = RawLaunch {
        child: Some(child),
        dir: spec.dir.clone(),
        keep_dir: spec.keep_dir,
        pid,
    };
    let ws = match wait_for_endpoint(&spec.dir, &mut raw, spec.startup).await {
        Ok(u) => u,
        Err(e) => {
            raw.abandon().await;
            return Err(e);
        }
    };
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
        adopted: false,
        closer: Mutex::new(Some(Closer::Process(Box::new(ProcessCloser {
            child: raw.child.take(),
            pid,
            dir: spec.dir,
            keep_dir: spec.keep_dir,
        })))),
    })
}

/// Connects to an Integrated Browser proxy. Normally it opens a NEW tab that only this session controls and never
/// attaches to a tab the user already has. With `adopt` the editor has just started its browser on the address this
/// session wants, so the browser has exactly one page, the editor's own start page, and the session takes it over
/// (otherwise an empty page would stay open beside the real one).
pub(crate) async fn connect_integrated(ws: &str, adopt: bool) -> Result<Connection, BrowserError> {
    let cdp = Cdp::connect(ws).await.map_err(BrowserError::Failed)?;
    if adopt {
        let only = cdp
            .call("Target.getTargets", json!({}), None, CALL)
            .await
            .ok()
            .and_then(|t| {
                let pages: Vec<String> = t["targetInfos"]
                    .as_array()?
                    .iter()
                    .filter(|x| x["type"] == "page")
                    .filter_map(|x| x["targetId"].as_str().map(str::to_owned))
                    .collect();
                (pages.len() == 1).then(|| pages[0].clone())
            });
        if let Some(target) = only {
            let page = attach(&cdp, &target).await.map_err(BrowserError::Failed)?;
            // The editor starts its own page waiting for a debugger; until some client resumes it the page never finishes
            // loading and its scripts do not run, so the person could not use it. Resuming is harmless when it is not waiting.
            let _ = cdp
                .call(
                    "Runtime.runIfWaitingForDebugger",
                    json!({}),
                    Some(&page),
                    CALL,
                )
                .await;
            return Ok(Connection {
                cdp,
                page,
                target,
                adopted: true,
                closer: Mutex::new(Some(Closer::Tab)),
            });
        }
    }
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
            adopted: false,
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
    /// Lets go of the page without closing it (another session still needs the editor's browser).
    pub(crate) fn leave(&self) {
        self.closer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        self.cdp.disconnect();
    }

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
    dir: &Path,
    launch: &mut RawLaunch,
    startup: Duration,
) -> Result<String, BrowserError> {
    let file = dir.join("DevToolsActivePort");
    let end = Instant::now() + startup;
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
