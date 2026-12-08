//! Backend contract and the real `codex` CLI backend.
//!
//! A backend runs one *turn* of an agent: the first turn starts the agent, later turns resume its session with a new
//! message. The engine owns scheduling, persistence, limits and ownership; backends only talk to the agent program.

use serde_json::Value;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::Notify;

/// Boxed send future.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// What the agent may do to the workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Observe only (the program's own read-only sandbox).
    Read,
    /// May modify files in the workspace.
    Write,
}

/// One turn to run.
#[derive(Debug, Clone)]
pub struct TurnRequest {
    /// Engine-side agent id (for logs and scratch files).
    pub agent_id: String,
    /// Working directory: a workspace root.
    pub cwd: PathBuf,
    /// Instructions for this turn.
    pub prompt: String,
    /// Access mode.
    pub mode: Mode,
    /// Backend session reference from an earlier turn (resume).
    pub session: Option<String>,
    /// Hard time limit of the turn.
    pub timeout: Duration,
    /// Scratch directory owned by the engine (outside the project).
    pub scratch: PathBuf,
}

/// Outcome of a turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    /// The agent finished; `message` is its final answer.
    Done {
        /// Final answer (bounded by the engine).
        message: String,
        /// Session reference to resume with.
        session: Option<String>,
    },
    /// Stopped on request (the process tree was killed).
    Cancelled,
    /// Exceeded the turn time limit (killed).
    TimedOut,
    /// The program failed; the message is sanitized.
    Failed(String),
}

/// Readiness report.
#[derive(Debug, Clone)]
pub struct Readiness {
    /// Usable now.
    pub ready: bool,
    /// Program version or reason it is not ready.
    pub detail: String,
}

/// Receives short activity lines (bounded and sanitized by the engine).
pub type ActivitySink = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// An agent program.
pub trait AgentBackend: Send + Sync + 'static {
    /// Stable id (`codex`).
    fn id(&self) -> &'static str;
    /// Whether a finished or interrupted agent can continue its session in a new attempt.
    fn can_resume(&self) -> bool {
        false
    }
    /// Whether the program is installed and answers.
    fn ready(&self) -> BoxFuture<Readiness>;
    /// Runs one turn to completion, cancellation or timeout.
    fn run_turn(
        &self,
        req: TurnRequest,
        activity: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome>;
}

/// Kills a process and everything it started.
pub async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/pid", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    #[cfg(not(windows))]
    {
        // The child leads its own process group (see `process_group(0)` below), so the whole tree gets the signal.
        let _ = Command::new("kill")
            .args(["-KILL", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

/// Environment an agent program may inherit: enough to run and find its own login, never general credentials.
fn agent_env() -> Vec<(String, String)> {
    const ALLOW: [&str; 16] = [
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "USERNAME",
        "USER",
        "LANG",
        "CODEX_HOME",
    ];
    std::env::vars()
        .filter(|(k, _)| ALLOW.contains(&k.to_ascii_uppercase().as_str()))
        .collect()
}

/// The OpenAI Codex CLI (`codex exec`), driven non-interactively with JSONL events.
pub struct CodexBackend {
    binary: PathBuf,
}

impl CodexBackend {
    /// Uses the given executable (absolute path), or `codex` from PATH when `None`.
    pub fn new(binary: Option<PathBuf>) -> Self {
        Self {
            binary: binary.unwrap_or_else(|| PathBuf::from("codex")),
        }
    }
}

impl AgentBackend for CodexBackend {
    fn id(&self) -> &'static str {
        "codex"
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn ready(&self) -> BoxFuture<Readiness> {
        let bin = self.binary.clone();
        Box::pin(async move {
            let out = tokio::time::timeout(
                Duration::from_secs(10),
                Command::new(&bin)
                    .arg("--version")
                    .envs(agent_env())
                    .stdin(Stdio::null())
                    .output(),
            )
            .await;
            match out {
                Ok(Ok(o)) if o.status.success() => Readiness {
                    ready: true,
                    detail: String::from_utf8_lossy(&o.stdout).trim().to_owned(),
                },
                Ok(Ok(_)) => Readiness {
                    ready: false,
                    detail: "codex did not answer --version".into(),
                },
                _ => Readiness {
                    ready: false,
                    detail: "codex is not installed or not on PATH".into(),
                },
            }
        })
    }

    fn run_turn(
        &self,
        req: TurnRequest,
        activity: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome> {
        let bin = self.binary.clone();
        Box::pin(async move {
            let last = req.scratch.join(format!("{}-last.txt", req.agent_id));
            let _ = tokio::fs::create_dir_all(&req.scratch).await;
            let _ = tokio::fs::remove_file(&last).await;
            let sandbox = if req.mode == Mode::Write {
                "workspace-write"
            } else {
                "read-only"
            };
            let mut cmd = Command::new(&bin);
            cmd.arg("exec");
            if let Some(s) = &req.session {
                // `resume` has no --sandbox/--color flags: the sandbox is set through a config override instead.
                cmd.arg("resume")
                    .arg(s)
                    .args(["--skip-git-repo-check", "--json", "-c"])
                    .arg(format!("sandbox_mode=\"{sandbox}\""));
            } else {
                cmd.args([
                    "--skip-git-repo-check",
                    "--json",
                    "--color",
                    "never",
                    "--sandbox",
                    sandbox,
                ])
                .arg("-C")
                .arg(&req.cwd);
            }
            cmd.arg("-o").arg(&last).arg("-");
            cmd.current_dir(&req.cwd)
                .env_clear()
                .envs(agent_env())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(not(windows))]
            cmd.process_group(0);
            let Ok(mut child) = cmd.spawn() else {
                return TurnOutcome::Failed("could not start codex".into());
            };
            let pid = child.id();
            if let Some(mut stdin) = child.stdin.take() {
                // The prompt goes through stdin, never argv: it may be long and must not show up in process lists.
                let _ = stdin.write_all(req.prompt.as_bytes()).await;
                let _ = stdin.shutdown().await;
            }
            let Some(stdout) = child.stdout.take() else {
                return TurnOutcome::Failed("no output stream".into());
            };
            let mut lines = BufReader::new(stdout).lines();
            let mut session = req.session.clone();
            let mut last_message: Option<String> = None;
            let mut failure: Option<String> = None;
            let deadline = tokio::time::sleep(req.timeout);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    () = cancel.notified() => {
                        if let Some(p) = pid { kill_tree(p).await; }
                        let _ = child.wait().await;
                        return TurnOutcome::Cancelled;
                    }
                    () = &mut deadline => {
                        if let Some(p) = pid { kill_tree(p).await; }
                        let _ = child.wait().await;
                        return TurnOutcome::TimedOut;
                    }
                    line = lines.next_line() => match line {
                        Ok(Some(l)) => {
                            let Ok(v) = serde_json::from_str::<Value>(&l) else { continue };
                            match v["type"].as_str() {
                                Some("thread.started") => if let Some(t) = v["thread_id"].as_str() { session = Some(t.to_owned()); },
                                Some("item.completed") => match v["item"]["type"].as_str() {
                                    Some("agent_message") => if let Some(t) = v["item"]["text"].as_str() { last_message = Some(t.to_owned()); activity("message", t); },
                                    Some("command_execution") => activity("command", v["item"]["command"].as_str().unwrap_or("(command)")),
                                    Some("file_change") => activity("file_change", "the agent changed files"),
                                    Some(other) => activity("item", other),
                                    None => {}
                                },
                                Some("turn.failed" | "error") => failure = Some(v["error"]["message"].as_str().or_else(|| v["message"].as_str()).unwrap_or("the agent reported an error").to_owned()),
                                _ => {}
                            }
                        }
                        Ok(None) | Err(_) => break,
                    },
                }
            }
            let status = child.wait().await;
            let from_file = tokio::fs::read_to_string(&last)
                .await
                .ok()
                .filter(|s| !s.trim().is_empty());
            let _ = tokio::fs::remove_file(&last).await;
            match (status, from_file.or(last_message), failure) {
                (_, _, Some(f)) => TurnOutcome::Failed(f),
                (Ok(s), Some(m), None) if s.success() => TurnOutcome::Done {
                    message: m,
                    session,
                },
                (Ok(s), None, None) if s.success() => {
                    TurnOutcome::Failed("the agent finished without an answer".into())
                }
                _ => TurnOutcome::Failed("the agent program exited with an error".into()),
            }
        })
    }
}
