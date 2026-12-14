//! Persistent mode: one worker keeps one bash session (variables, functions, working directory) across several runs.
//!
//! The host sends one `execute` frame at a time (it queues the rest) and receives that run's output as `stdout` frames
//! followed by `done`. In this mode the engine's session API merges the script's stdout and stderr into one text
//! stream, so everything arrives as `stdout` frames. A `cancel` frame stops the run in flight and keeps the session;
//! a closed channel or a malformed frame ends the session.

use std::io::Write;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use codemcp_shell_engine::cancel::{AbortReason, AbortToken, CancelToken};
use codemcp_shell_engine::shell::{Shell, ShellRunOptions};

use crate::frame::{Frame, Kind, MAX_DATA};
use crate::{Cancel, Done, Execute, Failure, Inbound, Out, exit, valid_execute};

enum Job {
    Run(Box<Execute>),
    Quit,
}

/// Serves runs until the host closes the channel. `rx` carries the frames after the hello.
pub(crate) fn serve_session<W: Write + Send + 'static>(
    rx: mpsc::Receiver<Inbound>,
    out: Arc<Out<W>>,
    nonce: [u8; 16],
) -> i32 {
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    else {
        return exit::ENGINE;
    };
    let current: Arc<Mutex<Option<AbortToken>>> = Arc::new(Mutex::new(None));
    let (jobs_tx, jobs_rx) = mpsc::channel::<Job>();
    let dispatcher = {
        let current = current.clone();
        std::thread::spawn(move || {
            let mut expected = 1u32; // the ready frame answered hello (seq 0)
            let stop = |current: &Arc<Mutex<Option<AbortToken>>>| {
                if let Some(t) = current
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .as_ref()
                {
                    t.abort(AbortReason::Signal);
                }
            };
            while let Ok(msg) = rx.recv() {
                match msg {
                    Inbound::Frame(f) if f.nonce == nonce && f.seq == expected => {
                        expected = expected.wrapping_add(1);
                        match handle(&f) {
                            Some(Job::Run(e)) => {
                                if jobs_tx.send(Job::Run(e)).is_err() {
                                    return;
                                }
                            }
                            Some(Job::Quit) => {
                                stop(&current);
                                let _ = jobs_tx.send(Job::Quit);
                                return;
                            }
                            None => stop(&current), // a cancel: the session survives
                        }
                    }
                    _ => {
                        stop(&current);
                        let _ = jobs_tx.send(Job::Quit);
                        return;
                    }
                }
            }
            stop(&current);
            let _ = jobs_tx.send(Job::Quit);
        })
    };

    let shell = Shell::new(None);
    let mut first = true;
    while let Ok(Job::Run(exec)) = jobs_rx.recv() {
        if let Err(why) = valid_execute(&exec) {
            let _ = out.json(
                Kind::Error,
                &Failure {
                    request_id: &exec.request_id,
                    code: "InvalidRequest",
                    message: why,
                },
            );
            continue;
        }
        let mut token = CancelToken::new(Some(exec.timeout_ms));
        *current
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(token.emplace_abort_token());
        let (tx, chunks) = flume::bounded::<String>(16);
        let pump = {
            let out = out.clone();
            std::thread::spawn(move || {
                let mut broken = false;
                while let Ok(text) = chunks.recv() {
                    if broken {
                        continue;
                    }
                    for part in text.as_bytes().chunks(MAX_DATA) {
                        if out.send(Kind::Stdout, part).is_err() {
                            broken = true;
                            break;
                        }
                    }
                }
            })
        };
        let options = ShellRunOptions {
            command: exec.command.clone(),
            // The first run starts in the requested directory; later runs continue where the session is.
            cwd: if first { exec.cwd.clone() } else { None },
            env: Some(exec.env.clone()),
            ..ShellRunOptions::default()
        };
        first = false;
        let result = rt.block_on(shell.run(options, Some(tx), token));
        let _ = pump.join();
        *current
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        let sent = match result {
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
        if sent.is_err() {
            break;
        }
    }
    drop(rt);
    drop(dispatcher);
    exit::OK
}

/// `Some(Run)` for a well-formed execute, `None` for a well-formed cancel, `Some(Quit)` for anything else.
fn handle(f: &Frame) -> Option<Job> {
    match f.kind {
        Kind::Execute => match serde_json::from_slice::<Execute>(&f.payload) {
            Ok(e) => Some(Job::Run(Box::new(e))),
            Err(_) => Some(Job::Quit),
        },
        Kind::Cancel if serde_json::from_slice::<Cancel>(&f.payload).is_ok() => None,
        _ => Some(Job::Quit),
    }
}
