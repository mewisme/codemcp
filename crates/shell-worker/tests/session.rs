//! How a run's frames meet its host: cancels that come early or late, output a slow host has not taken yet, and what a
//! persistent session makes of the programs it starts.
#![allow(missing_docs)]

mod common;

use std::io::{PipeReader, PipeWriter, pipe};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use codemcp_shell_worker::frame::{Frame, Kind, read_frame, write_frame};
use common::Dir;
use serde_json::{Value, json};

const NONCE: [u8; 16] = [3; 16];

/// A worker and the frames sent to it so far.
struct Worker {
    input: PipeWriter,
    output: PipeReader,
    seq: u32,
}

/// What one run printed and how it ended.
struct Ended {
    stdout: String,
    stderr: String,
    done: Value,
}

impl Worker {
    fn start(persistent: bool) -> Self {
        let (in_r, input) = pipe().unwrap();
        let (output, out_w) = pipe().unwrap();
        thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
        let mut worker = Worker {
            input,
            output,
            seq: 0,
        };
        worker.send(
            Kind::Hello,
            &json!({"v": 1, "requestId": "s", "persistent": persistent}),
        );
        assert_eq!(worker.read().kind, Kind::Ready);
        worker
    }

    fn send(&mut self, kind: Kind, v: &Value) {
        write_frame(
            &mut self.input,
            kind,
            self.seq,
            &NONCE,
            v.to_string().as_bytes(),
        )
        .unwrap();
        self.seq += 1;
    }

    fn execute(&mut self, cwd: &Path, command: &str, env: &Value) {
        self.send(
            Kind::Execute,
            &json!({"requestId": "c", "command": command, "env": env, "timeoutMs": 30_000, "cwd": cwd.to_str()}),
        );
    }

    fn cancel(&mut self) {
        self.send(Kind::Cancel, &json!({"requestId": "cancel"}));
    }

    fn read(&mut self) -> Frame {
        read_frame(&mut self.output).unwrap()
    }

    fn ended(&mut self) -> Ended {
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let last = loop {
            let f = self.read();
            match f.kind {
                Kind::Stdout => stdout.extend_from_slice(&f.payload),
                Kind::Stderr => stderr.extend_from_slice(&f.payload),
                _ => break f,
            }
        };
        let text = |b: &[u8]| String::from_utf8_lossy(b).replace("\r\n", "\n");
        assert_eq!(last.kind, Kind::Done, "{}", text(&last.payload));
        Ended {
            stdout: text(&stdout),
            stderr: text(&stderr),
            done: serde_json::from_slice(&last.payload).unwrap(),
        }
    }

    fn run(&mut self, cwd: &Path, command: &str, env: &Value) -> Ended {
        self.execute(cwd, command, env);
        self.ended()
    }
}

/// Failure mode: a cancel that came before the run published its token was lost, so the run went on.
#[test]
fn a_cancel_right_behind_its_cell_stops_it_and_keeps_the_session() {
    let dir = Dir::new();
    let mut worker = Worker::start(true);
    let env = json!({});
    // Also the first cell, for which the session itself is not there yet.
    for round in 0..5 {
        worker.execute(dir.path(), "sleep 4; echo late", &env);
        worker.cancel();
        let ended = worker.ended();
        assert_eq!(ended.done["cancelled"], json!(true), "round {round}");
        assert_eq!(ended.stdout, "", "round {round}");
        let kept = worker.run(dir.path(), "n=$((n + 1)); echo $n", &env);
        assert_eq!(kept.stdout, format!("{}\n", round + 1));
    }
}

/// A cancel that comes after its cell ended belongs to no other.
#[test]
fn a_late_cancel_does_not_stop_the_next_cell() {
    let dir = Dir::new();
    let mut worker = Worker::start(true);
    for _ in 0..5 {
        assert_eq!(worker.run(dir.path(), "echo a", &json!({})).stdout, "a\n");
        worker.cancel();
        let next = worker.run(dir.path(), "sleep 0.1; echo b", &json!({}));
        assert_eq!(
            (next.stdout.as_str(), &next.done["cancelled"]),
            ("b\n", &json!(false))
        );
    }
}

/// Failure mode (Windows): the end of the output was dropped, without a sign, when the host did not read for a moment
/// after the script had ended.
#[test]
fn a_host_that_reads_late_gets_all_output() {
    let runs: Vec<_> = [false, true]
        .into_iter()
        .flat_map(|persistent| {
            [30, 60, 90, 150]
                .into_iter()
                .map(move |lines| (persistent, lines))
        })
        .flat_map(|(persistent, lines)| {
            [700, 3000].map(|delay| {
                thread::spawn(move || {
                    let dir = Dir::new();
                    let mut worker = Worker::start(persistent);
                    let script =
                        format!("for i in {{1..{lines}}}; do printf '%01000d\\n' $i; done; exit 3");
                    worker.execute(dir.path(), &script, &json!({}));
                    thread::sleep(Duration::from_millis(delay));
                    let ended = worker.ended();
                    let expected: String = (1..=lines).map(|i| format!("{i:01000}\n")).collect();
                    let what = format!("persistent {persistent}, {lines} lines, {delay} ms");
                    assert_eq!(ended.stdout.len(), expected.len(), "{what}");
                    assert!(ended.stdout == expected, "{what}: other bytes");
                    assert_eq!(ended.done["exitCode"], json!(3), "{what}");
                })
            })
        })
        .collect();
    for run in runs {
        run.join().unwrap();
    }
}

/// A job left in the background keeps the pipes open: what it writes later is not waited for, however slowly the host
/// reads.
#[test]
fn a_background_job_does_not_hold_a_finished_run() {
    let dir = Dir::new();
    for persistent in [false, true] {
        let mut worker = Worker::start(persistent);
        let started = Instant::now();
        let ended = worker.run(dir.path(), "(sleep 15; echo late) & echo now", &json!({}));
        assert_eq!(ended.stdout, "now\n");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "{:?}",
            started.elapsed()
        );
    }
}

/// `dir` of `cmd.exe` writes the code page of its console, which is not UTF-8.
#[cfg(windows)]
#[test]
fn a_console_program_s_text_is_readable_in_both_modes() {
    let dir = Dir::new();
    dir.write("\u{e9}.txt", "");
    for persistent in [false, true] {
        let mut worker = Worker::start(persistent);
        for script in [
            "cmd.exe /c dir /b",
            "x=$(cmd.exe /c dir /b); printf '%s\\n' \"$x\"",
        ] {
            let mut run = Worker::start(false);
            let one = if persistent { &mut worker } else { &mut run };
            let ended = one.run(dir.path(), script, &json!({}));
            assert_eq!(
                ended.stdout.trim_end(),
                "\u{e9}.txt",
                "persistent {persistent}: {script}: {}",
                ended.stderr
            );
        }
    }
    // The two streams of a single run stay apart.
    let ended = Worker::start(false).run(
        dir.path(),
        "cmd.exe /c dir /b nosuch; cmd.exe /c dir /b",
        &json!({}),
    );
    assert_eq!(ended.stdout.trim_end(), "\u{e9}.txt");
    assert!(!ended.stderr.trim().is_empty());
}

/// Whether `python3` runs here.
#[cfg(unix)]
fn has_python(dir: &Path) -> bool {
    let found = Worker::start(false).run(dir, "python3 -c 'print(1)'", &json!({}));
    if found.stdout != "1\n" {
        eprintln!("skipping: no python3 here");
    }
    found.stdout == "1\n"
}

/// Failure mode: a run of one script started a second interpreter for a later `python` that never came.
#[cfg(unix)]
#[test]
fn a_single_run_starts_python_once_per_call() {
    let dir = Dir::new();
    if !has_python(dir.path()) {
        return;
    }
    dir.write(
        "site/sitecustomize.py",
        "import os\nwith open(os.environ['STARTS'], 'a') as f:\n    f.write('x\\n')\n",
    );
    let env = json!({
        "PYTHONPATH": dir.path().join("site").to_str(),
        "STARTS": dir.path().join("starts").to_str(),
    });
    let ended = Worker::start(false).run(
        dir.path(),
        "python3 -c 'print(\"ran\")'; sleep 1.5; wc -l <starts",
        &env,
    );
    assert_eq!(
        ended.stdout.split_whitespace().collect::<Vec<_>>(),
        ["ran", "1"],
        "{}",
        ended.stderr
    );
}

/// Failure mode: on an interpreter started ahead of time (the second call), Python 3.13 and later printed the warnings
/// of a `-c` program twice.
#[cfg(unix)]
#[test]
fn python_warns_alike_on_a_fresh_and_a_warm_interpreter() {
    let dir = Dir::new();
    if !has_python(dir.path()) {
        return;
    }
    let mut worker = Worker::start(true);
    let call = "python3 -W always -c 'x = \"\\d\"; print(len(x))'";
    let fresh = worker.run(dir.path(), call, &json!({}));
    assert!(fresh.stdout.ends_with("2\n"), "{}", fresh.stdout);
    thread::sleep(Duration::from_secs(2));
    let warm = worker.run(dir.path(), call, &json!({}));
    assert_eq!(warm.stdout, fresh.stdout);
}
