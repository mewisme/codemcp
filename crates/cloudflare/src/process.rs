//! Managed `cloudflared` child process.
//!
//! The binary is never downloaded implicitly: the user points at an official release they installed, and it is checked
//! (absolute path, regular file, optional pinned SHA-256, `--version` banner) before it is ever run with a credential.
//! Secrets travel in the child's environment (`TUNNEL_TOKEN`), never in argv; child output is parsed for state and
//! never stored or logged.

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

/// Which kind of tunnel to run.
#[derive(Clone)]
pub enum Mode {
    /// Remotely managed Named Tunnel authenticated by its run token. The public hostname's service URL must point at
    /// `http://127.0.0.1:<origin_port>`.
    Named {
        /// Tunnel run token (kept in memory, handed to the child through its environment).
        token: String,
    },
    /// Development-only Quick Tunnel on a random `trycloudflare.com` hostname.
    Quick,
}

impl std::fmt::Debug for Mode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Named { .. } => f.write_str("Named { token: <redacted> }"),
            Self::Quick => f.write_str("Quick"),
        }
    }
}

/// Process settings.
#[derive(Debug, Clone)]
pub struct CloudflaredConfig {
    /// Absolute path to `cloudflared`.
    pub binary: PathBuf,
    /// Loopback port of the origin listener the tunnel forwards to.
    pub origin_port: u16,
    /// Tunnel kind.
    pub mode: Mode,
    /// Optional lowercase hex SHA-256 the binary must match.
    pub expected_sha256: Option<String>,
}

/// Why the process could not be started.
#[derive(Debug, PartialEq, Eq)]
pub enum ProcessError {
    /// Binary path is relative or missing.
    BinaryPath,
    /// Digest mismatch.
    Digest,
    /// `--version` did not look like cloudflared.
    NotCloudflared,
    /// Spawn failure.
    Spawn,
}

impl std::fmt::Display for ProcessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::BinaryPath => "cloudflared path must be an absolute path to an existing file",
            Self::Digest => "cloudflared does not match the pinned SHA-256",
            Self::NotCloudflared => {
                "the file is not a cloudflared binary (unexpected --version output)"
            }
            Self::Spawn => "could not start cloudflared",
        })
    }
}

impl std::error::Error for ProcessError {}

/// Lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessState {
    /// Launched, not yet connected.
    Starting,
    /// Connected to the edge (Named) or URL assigned (Quick).
    Running,
    /// Exited unexpectedly; restarting after a delay.
    Restarting,
    /// Stopped on request.
    Stopped,
}

/// Sanitized status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessStatus {
    /// Current state.
    pub state: ProcessState,
    /// Public `https://*.trycloudflare.com` URL (Quick only).
    pub url: Option<String>,
    /// How many times the child had to be restarted.
    pub restarts: u32,
    /// `cloudflared` version banner.
    pub version: String,
}

/// Verifies the binary and returns its version string.
pub async fn verify_binary(
    path: &Path,
    expected_sha256: Option<&str>,
) -> Result<String, ProcessError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(ProcessError::BinaryPath);
    }
    if let Some(want) = expected_sha256 {
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|_| ProcessError::BinaryPath)?;
        let got: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if !got.eq_ignore_ascii_case(want.trim()) {
            return Err(ProcessError::Digest);
        }
    }
    let out = tokio::time::timeout(
        Duration::from_secs(10),
        Command::new(path)
            .arg("--version")
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| ProcessError::NotCloudflared)?
    .map_err(|_| ProcessError::Spawn)?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    match line.strip_prefix("cloudflared version ") {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => {
            Ok(rest.split_whitespace().next().unwrap_or(rest).to_owned())
        }
        _ => Err(ProcessError::NotCloudflared),
    }
}

/// Extracts a Quick Tunnel URL from a log line.
fn quick_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let rest = &line[start..];
    let end = rest
        .find(|c: char| {
            !(c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == ':' || c == '/')
        })
        .unwrap_or(rest.len());
    let url = &rest[..end];
    let host = url.strip_prefix("https://")?.split('/').next()?;
    let label = host.strip_suffix(".trycloudflare.com")?;
    (!label.is_empty()
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
    .then(|| format!("https://{host}"))
}

fn named_connected(line: &str) -> bool {
    line.contains("Registered tunnel connection")
}

/// A supervised `cloudflared`.
pub struct Cloudflared {
    /// Live status.
    pub status: watch::Receiver<ProcessStatus>,
    stop: std::sync::Arc<Notify>,
    join: JoinHandle<()>,
}

impl Cloudflared {
    /// Verifies the binary, then starts it and keeps it running until [`Cloudflared::stop`].
    pub async fn start(cfg: CloudflaredConfig) -> Result<Self, ProcessError> {
        let version = verify_binary(&cfg.binary, cfg.expected_sha256.as_deref()).await?;
        let (tx, rx) = watch::channel(ProcessStatus {
            state: ProcessState::Starting,
            url: None,
            restarts: 0,
            version,
        });
        let stop = std::sync::Arc::new(Notify::new());
        let join = tokio::spawn(supervise(cfg, tx, std::sync::Arc::clone(&stop)));
        Ok(Self {
            status: rx,
            stop,
            join,
        })
    }

    /// Terminates the child and waits for it (best effort within a few seconds).
    pub async fn stop(self) {
        self.stop.notify_one();
        let _ = tokio::time::timeout(Duration::from_secs(8), self.join).await;
    }
}

fn command(cfg: &CloudflaredConfig) -> Command {
    let mut c = Command::new(&cfg.binary);
    c.args(["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0"]);
    match &cfg.mode {
        Mode::Named { token } => {
            c.arg("run").env("TUNNEL_TOKEN", token);
        }
        Mode::Quick => {
            c.arg("--url")
                .arg(format!("http://127.0.0.1:{}", cfg.origin_port));
            c.env_remove("TUNNEL_TOKEN");
        }
    }
    c.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    c
}

async fn supervise(
    cfg: CloudflaredConfig,
    tx: watch::Sender<ProcessStatus>,
    stop: std::sync::Arc<Notify>,
) {
    let mut restarts = 0u32;
    loop {
        let Ok(mut child) = command(&cfg).spawn() else {
            tx.send_modify(|s| s.state = ProcessState::Restarting);
            if wait_or_stop(&stop, backoff(restarts)).await {
                break;
            }
            restarts += 1;
            continue;
        };
        crate::jobguard::adopt(&child);
        tx.send_modify(|s| {
            s.state = ProcessState::Starting;
            s.url = None;
            s.restarts = restarts;
        });
        let stopped = run_child(&cfg, &mut child, &tx, &stop).await;
        let _ = child.kill().await;
        if stopped {
            break;
        }
        tx.send_modify(|s| s.state = ProcessState::Restarting);
        if wait_or_stop(&stop, backoff(restarts)).await {
            break;
        }
        restarts += 1;
    }
    tx.send_modify(|s| {
        s.state = ProcessState::Stopped;
        s.url = None;
    });
}

fn backoff(restarts: u32) -> Duration {
    Duration::from_secs(1u64 << restarts.min(5)).min(Duration::from_secs(30))
}

/// True when stop was requested during the wait.
async fn wait_or_stop(stop: &Notify, d: Duration) -> bool {
    tokio::select! { () = tokio::time::sleep(d) => false, () = stop.notified() => true }
}

/// Runs until the child exits (false) or stop is requested (true).
async fn run_child(
    cfg: &CloudflaredConfig,
    child: &mut Child,
    tx: &watch::Sender<ProcessStatus>,
    stop: &Notify,
) -> bool {
    let Some(stderr) = child.stderr.take() else {
        return false;
    };
    let mut lines = BufReader::new(stderr).lines();
    loop {
        tokio::select! {
            () = stop.notified() => return true,
            line = lines.next_line() => match line {
                Ok(Some(l)) => match &cfg.mode {
                    Mode::Quick => if let Some(u) = quick_url(&l) {
                        tx.send_modify(|s| { s.url = Some(u); s.state = ProcessState::Running; });
                    },
                    Mode::Named { .. } => if named_connected(&l) {
                        tx.send_modify(|s| s.state = ProcessState::Running);
                    },
                },
                _ => return false,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quick_url_is_extracted_only_from_trycloudflare_hosts() {
        let l = "2026-01-01T00:00:00Z INF |  https://random-words-here.trycloudflare.com                                |";
        assert_eq!(
            quick_url(l).as_deref(),
            Some("https://random-words-here.trycloudflare.com")
        );
        assert_eq!(quick_url("INF https://evil.example.com/x"), None);
        assert_eq!(quick_url("INF https://a.trycloudflare.com.evil.com"), None);
        assert_eq!(
            quick_url("INF https://api.trycloudflare.com/tunnel"),
            Some("https://api.trycloudflare.com".into())
        );
        assert_eq!(quick_url("no url"), None);
    }

    #[test]
    fn backoff_is_bounded() {
        assert_eq!(backoff(0), Duration::from_secs(1));
        assert_eq!(backoff(9), Duration::from_secs(30));
    }
}
