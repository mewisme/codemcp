//! The shell worker: runs ONE approved script with the embedded bash engine, in its own process.
//!
//! The worker has no authority. It does not know the gateway, the workspace, approvals or credentials; it executes
//! what the workspace host sends over the private frame channel ([`frame`]) and reports what happened. It is not a
//! sandbox: the script runs with the operating-system rights of the user, like any other command.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use codemcp_shell_engine::cancel::{AbortReason, CancelToken};
use codemcp_shell_engine::shell::{ShellExecuteOptions, StreamSinks, execute_shell_streams};
use serde::{Deserialize, Serialize};

pub mod frame;
mod session;

use frame::{Frame, FrameError, Kind, MAX_DATA, read_frame, write_frame};

/// Longest script the worker accepts.
pub const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const MAX_ENV_ENTRIES: usize = 512;
const MAX_ENV_BYTES: usize = 128 * 1024;
const HELLO_DEADLINE: Duration = Duration::from_secs(10);
const EXECUTE_DEADLINE: Duration = Duration::from_secs(30);
/// The stack of every thread that parses or runs a script: enough for the engine's own limit on nested commands, which
/// ends a script with an error. Without optimization a level takes several times as much.
pub(crate) const STACK: usize = if cfg!(debug_assertions) {
    64 << 20
} else {
    8 << 20
};

/// Exit statuses of the worker process itself (the script's status travels in the `done` frame).
pub mod exit {
    /// The run was carried out and reported.
    pub const OK: i32 = 0;
    /// The host broke the protocol or never spoke.
    pub const PROTOCOL: i32 = 2;
    /// The engine could not be started.
    pub const ENGINE: i32 = 3;
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Hello {
    v: u8,
    #[allow(dead_code)]
    request_id: String,
    /// Keep one bash session across several runs (see [`session`]).
    #[serde(default)]
    persistent: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Execute {
    request_id: String,
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    timeout_ms: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Cancel {
    #[allow(dead_code)]
    request_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ready<'a> {
    v: u8,
    pid: u32,
    version: &'a str,
    engine: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Done<'a> {
    request_id: &'a str,
    exit_code: Option<i32>,
    cancelled: bool,
    timed_out: bool,
    exited: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Failure<'a> {
    request_id: &'a str,
    code: &'a str,
    message: &'a str,
}

/// Serialised, sequenced writer for the worker-to-host direction.
struct Out<W: Write> {
    inner: Mutex<(W, u32)>,
    nonce: [u8; 16],
}

impl<W: Write> Out<W> {
    fn send(&self, kind: Kind, payload: &[u8]) -> std::io::Result<()> {
        let mut g = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let seq = g.1;
        g.1 = g.1.wrapping_add(1);
        write_frame(&mut g.0, kind, seq, &self.nonce, payload)
    }

    fn json<T: Serialize>(&self, kind: Kind, v: &T) -> std::io::Result<()> {
        let bytes = serde_json::to_vec(v)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        self.send(kind, &bytes)
    }
}

enum Inbound {
    Frame(Frame),
    End,
    Bad,
}

fn spawn_reader<R: Read + Send + 'static>(mut input: R) -> mpsc::Receiver<Inbound> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        loop {
            match read_frame(&mut input) {
                Ok(f) => {
                    if tx.send(Inbound::Frame(f)).is_err() {
                        return;
                    }
                }
                Err(FrameError::Eof | FrameError::Truncated | FrameError::Io(_)) => {
                    let _ = tx.send(Inbound::End);
                    return;
                }
                Err(FrameError::Malformed) => {
                    let _ = tx.send(Inbound::Bad);
                    return;
                }
            }
        }
    });
    rx
}

fn valid_execute(e: &Execute) -> Result<(), &'static str> {
    if e.command.len() > MAX_SCRIPT_BYTES || e.command.is_empty() {
        return Err("the script is empty or too large");
    }
    if e.request_id.is_empty() || e.request_id.len() > 64 {
        return Err("bad request id");
    }
    if e.env.len() > MAX_ENV_ENTRIES
        || e.env.iter().map(|(k, v)| k.len() + v.len()).sum::<usize>() > MAX_ENV_BYTES
    {
        return Err("the environment is too large");
    }
    if e.env
        .keys()
        .any(|k| k.is_empty() || k.contains('=') || k.contains('\0'))
        || e.env.values().any(|v| v.contains('\0'))
    {
        return Err("the environment holds an invalid entry");
    }
    if e.timeout_ms == 0 || e.timeout_ms > 3_600_000 {
        return Err("timeoutMs is out of range");
    }
    Ok(())
}

/// Serves exactly one run over `input` (host to worker) and `output` (worker to host); returns the process exit
/// status ([`exit`]).
pub fn serve<R: Read + Send + 'static, W: Write + Send + 'static>(input: R, output: W) -> i32 {
    // The calling thread runs scripts too, and its stack may be as small as 1 MiB.
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(move || serve_here(input, output))
        .map_or(exit::ENGINE, |worker| worker.join().unwrap_or(exit::ENGINE))
}

fn serve_here<R: Read + Send + 'static, W: Write + Send + 'static>(input: R, output: W) -> i32 {
    let rx = spawn_reader(input);
    let Ok(Inbound::Frame(hello)) = rx.recv_timeout(HELLO_DEADLINE).map_err(|_| ()) else {
        return exit::PROTOCOL;
    };
    if hello.kind != Kind::Hello || hello.seq != 0 {
        return exit::PROTOCOL;
    }
    let persistent = match serde_json::from_slice::<Hello>(&hello.payload) {
        Ok(h) if h.v == frame::VERSION => h.persistent,
        _ => return exit::PROTOCOL,
    };
    let nonce = hello.nonce;
    let out = Arc::new(Out {
        inner: Mutex::new((output, 0)),
        nonce,
    });
    let ready = Ready {
        v: frame::VERSION,
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION"),
        engine: "codemcp-shell-engine",
    };
    if out.json(Kind::Ready, &ready).is_err() {
        return exit::PROTOCOL;
    }
    if persistent {
        return session::serve_session(rx, out, nonce);
    }
    let exec_frame = match rx.recv_timeout(EXECUTE_DEADLINE) {
        Ok(Inbound::Frame(f)) if f.kind == Kind::Execute && f.seq == 1 && f.nonce == nonce => f,
        _ => return exit::PROTOCOL,
    };
    let exec: Execute = match serde_json::from_slice(&exec_frame.payload) {
        Ok(e) => e,
        Err(_) => return exit::PROTOCOL,
    };
    if let Err(why) = valid_execute(&exec) {
        let _ = out.json(
            Kind::Error,
            &Failure {
                request_id: &exec.request_id,
                code: "InvalidRequest",
                message: why,
            },
        );
        return exit::PROTOCOL;
    }
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(STACK)
        .enable_all()
        .build()
    else {
        let _ = out.json(
            Kind::Error,
            &Failure {
                request_id: &exec.request_id,
                code: "Internal",
                message: "the engine could not start",
            },
        );
        return exit::ENGINE;
    };

    let mut token = CancelToken::new(Some(exec.timeout_ms));
    let abort = token.emplace_abort_token();
    // After the script is accepted the host may only cancel; a closed channel or a bad frame cancels too.
    let watcher = {
        let abort = abort.clone();
        std::thread::spawn(move || {
            // The only valid message is a well-formed cancel; anything else (another frame, a closed channel, bytes
            // that are not a frame) also ends the script, because the host is no longer trustworthy or present.
            let _valid = matches!(
                rx.recv(),
                Ok(Inbound::Frame(f)) if f.kind == Kind::Cancel
                    && f.nonce == nonce
                    && f.seq == 2
                    && serde_json::from_slice::<Cancel>(&f.payload).is_ok()
            );
            abort.abort(AbortReason::Signal);
        })
    };

    let (so_tx, so_rx) = flume::bounded::<Bytes>(16);
    let (se_tx, se_rx) = flume::bounded::<Bytes>(16);
    let pump = |rx: flume::Receiver<Bytes>, kind: Kind, out: Arc<Out<W>>| {
        std::thread::spawn(move || {
            let mut broken = false;
            while let Ok(chunk) = rx.recv() {
                if broken {
                    continue; // keep draining so the engine never blocks on a host that went away
                }
                for part in chunk.chunks(MAX_DATA) {
                    if out.send(kind, part).is_err() {
                        broken = true;
                        break;
                    }
                }
            }
        })
    };
    let p1 = pump(so_rx, Kind::Stdout, out.clone());
    let p2 = pump(se_rx, Kind::Stderr, out.clone());

    let options = ShellExecuteOptions {
        command: exec.command.clone(),
        cwd: exec.cwd.clone(),
        env: Some(exec.env.clone()),
        timeout_ms: None,
        ..ShellExecuteOptions::default()
    };
    let sinks = StreamSinks {
        stdout: Some(so_tx),
        stderr: Some(se_tx),
    };
    let result = rt.block_on(execute_shell_streams(options, sinks, token));
    let _ = p1.join();
    let _ = p2.join();
    let status = match result {
        Ok(r) => out.json(
            Kind::Done,
            &Done {
                request_id: &exec.request_id,
                exit_code: r.exit_code,
                cancelled: r.cancelled,
                timed_out: r.timed_out,
                exited: r.exited,
            },
        ),
        Err(_) => out.json(
            Kind::Error,
            &Failure {
                request_id: &exec.request_id,
                code: "Internal",
                message: "the engine failed",
            },
        ),
    };
    drop(rt);
    // The watcher may still be blocked on the input; the process ends right after this, which releases it.
    drop(watcher);
    if status.is_ok() {
        exit::OK
    } else {
        exit::PROTOCOL
    }
}

/// Runs the worker on the process's stdin and stdout.
pub fn run() -> i32 {
    serve(std::io::stdin(), std::io::stdout())
}
