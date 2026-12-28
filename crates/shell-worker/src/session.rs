//! Persistent mode: one worker keeps one bash session (variables, functions, working directory) across several runs.
//!
//! The host sends one `execute` frame at a time (it queues the rest) and receives that run's output as `stdout` frames
//! followed by `done`. In this mode the engine's session API merges the script's stdout and stderr into one text
//! stream, so everything arrives as `stdout` frames. A `cancel` frame stops the oldest run that has not ended, also one
//! that has not started yet, and keeps the session; a closed channel or a malformed frame ends the session.

use std::collections::VecDeque;
use std::io::Write;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use codemcp_shell_engine::cancel::{AbortReason, AbortToken, CancelToken};
use codemcp_shell_engine::shell::{Shell, ShellRunOptions};

use crate::frame::{Frame, Kind, MAX_DATA};
use crate::{Cancel, Done, Execute, Failure, Inbound, Out, STACK, exit, valid_execute};

enum Job {
    Run(Box<Execute>),
    Quit,
}

/// A run the host asked for that has not ended.
#[derive(Default)]
struct Pending {
    /// A cancel came before the run published its token.
    cancelled: bool,
    abort: Option<AbortToken>,
}

/// The runs that have not ended, oldest first. The dispatcher adds a run as its frame arrives, so a cancel that comes
/// right behind it finds it however late the run itself starts, and a cancel that comes after a run ended finds none:
/// frames are handled in order.
#[derive(Clone, Default)]
struct Runs(Arc<Mutex<VecDeque<Pending>>>);

impl Runs {
    fn lock(&self) -> std::sync::MutexGuard<'_, VecDeque<Pending>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn queued(&self) {
        self.lock().push_back(Pending::default());
    }

    /// The oldest run starts: `abort` stops it, at once if a cancel already came.
    fn started(&self, abort: AbortToken) {
        if let Some(run) = self.lock().front_mut() {
            if run.cancelled {
                abort.abort(AbortReason::Signal);
            }
            run.abort = Some(abort);
        }
    }

    fn ended(&self) {
        self.lock().pop_front();
    }

    /// Stops the oldest run.
    fn cancel(&self) {
        if let Some(run) = self.lock().front_mut() {
            run.cancel();
        }
    }

    /// Stops every run: the session ends.
    fn cancel_all(&self) {
        self.lock().iter_mut().for_each(Pending::cancel);
    }
}

impl Pending {
    fn cancel(&mut self) {
        self.cancelled = true;
        if let Some(abort) = &self.abort {
            abort.abort(AbortReason::Signal);
        }
    }
}

/// Serves runs until the host closes the channel. `rx` carries the frames after the hello.
pub(crate) fn serve_session<W: Write + Send + 'static>(
    rx: mpsc::Receiver<Inbound>,
    out: Arc<Out<W>>,
    nonce: [u8; 16],
) -> i32 {
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(STACK)
        .enable_all()
        .build()
    else {
        return exit::ENGINE;
    };
    let runs = Runs::default();
    let (jobs_tx, jobs_rx) = mpsc::channel::<Job>();
    let dispatcher = {
        let runs = runs.clone();
        std::thread::spawn(move || {
            let mut expected = 1u32; // the ready frame answered hello (seq 0)
            while let Ok(msg) = rx.recv() {
                match msg {
                    Inbound::Frame(f) if f.nonce == nonce && f.seq == expected => {
                        expected = expected.wrapping_add(1);
                        match handle(&f) {
                            Some(Job::Run(e)) => {
                                runs.queued();
                                if jobs_tx.send(Job::Run(e)).is_err() {
                                    return;
                                }
                            }
                            Some(Job::Quit) => {
                                runs.cancel_all();
                                let _ = jobs_tx.send(Job::Quit);
                                return;
                            }
                            None => runs.cancel(), // the session survives
                        }
                    }
                    _ => {
                        runs.cancel_all();
                        let _ = jobs_tx.send(Job::Quit);
                        return;
                    }
                }
            }
            runs.cancel_all();
            let _ = jobs_tx.send(Job::Quit);
        })
    };

    let shell = Shell::new(None);
    while let Ok(Job::Run(exec)) = jobs_rx.recv() {
        if let Err(why) = valid_execute(&exec) {
            runs.ended();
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
        runs.started(token.emplace_abort_token());
        if token.abort_reason().is_some() {
            // Cancelled before it started: nothing of it runs.
            runs.ended();
            let done = Done {
                request_id: &exec.request_id,
                exit_code: None,
                cancelled: true,
                timed_out: false,
                exited: false,
            };
            if out.json(Kind::Done, &done).is_err() {
                break;
            }
            continue;
        }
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
            // A run without a directory continues where the session is.
            cwd: exec.cwd.clone(),
            env: Some(exec.env.clone()),
            ..ShellRunOptions::default()
        };
        let result = rt.block_on(shell.run(options, Some(tx), token));
        let _ = pump.join();
        runs.ended();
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
    rt.block_on(shell.end());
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
