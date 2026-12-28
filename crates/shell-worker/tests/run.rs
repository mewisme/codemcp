//! Runs the worker in-process over OS pipes, the way the host talks to the spawned binary.
#![allow(missing_docs)]

use std::io::pipe;
use std::thread;
use std::time::Duration;

use codemcp_shell_worker::frame::{Frame, Kind, read_frame, write_frame};
use serde_json::{Value, json};

const NONCE: [u8; 16] = [7; 16];

struct Run {
    to_worker: std::io::PipeWriter,
    from_worker: std::io::PipeReader,
    exit: thread::JoinHandle<i32>,
    seq: u32,
}

impl Run {
    fn start() -> Self {
        let (in_r, in_w) = pipe().unwrap();
        let (out_r, out_w) = pipe().unwrap();
        let exit = thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
        let mut r = Run {
            to_worker: in_w,
            from_worker: out_r,
            exit,
            seq: 0,
        };
        r.send(Kind::Hello, json!({"v": 1, "requestId": "r1"}));
        let ready = r.read();
        assert_eq!(ready.kind, Kind::Ready);
        r
    }

    fn send(&mut self, kind: Kind, v: Value) {
        write_frame(
            &mut self.to_worker,
            kind,
            self.seq,
            &NONCE,
            v.to_string().as_bytes(),
        )
        .unwrap();
        self.seq += 1;
    }

    fn read(&mut self) -> Frame {
        read_frame(&mut self.from_worker).unwrap()
    }

    /// Collects stdout, stderr and the final frame.
    fn finish(&mut self) -> (Vec<u8>, Vec<u8>, Frame) {
        let (mut so, mut se) = (Vec::new(), Vec::new());
        let mut seq = 1;
        loop {
            let f = self.read();
            assert_eq!(f.nonce, NONCE);
            assert_eq!(f.seq, seq, "worker frames are sequenced");
            seq += 1;
            match f.kind {
                Kind::Stdout => so.extend_from_slice(&f.payload),
                Kind::Stderr => se.extend_from_slice(&f.payload),
                _ => return (so, se, f),
            }
        }
    }
}

fn exec(command: &str, timeout_ms: u32) -> Value {
    json!({"requestId": "r1", "command": command, "env": {}, "timeoutMs": timeout_ms, "cwd": std::env::temp_dir().to_str()})
}

fn done(f: &Frame) -> Value {
    assert_eq!(
        f.kind,
        Kind::Done,
        "{}",
        String::from_utf8_lossy(&f.payload)
    );
    serde_json::from_slice(&f.payload).unwrap()
}

#[test]
fn a_script_runs_with_separate_raw_streams_and_a_real_exit_status() {
    let mut r = Run::start();
    r.send(
        Kind::Execute,
        exec(
            "for x in a b; do printf '%s\\n' \"$x\"; done; echo err >&2; exit 3",
            20_000,
        ),
    );
    let (so, se, last) = r.finish();
    assert_eq!(String::from_utf8_lossy(&so).replace("\r\n", "\n"), "a\nb\n");
    assert_eq!(String::from_utf8_lossy(&se).trim(), "err");
    let d = done(&last);
    assert_eq!(
        (
            d["exitCode"].as_i64(),
            d["cancelled"].as_bool(),
            d["timedOut"].as_bool()
        ),
        (Some(3), Some(false), Some(false))
    );
    assert_eq!(r.exit.join().unwrap(), 0);
}

#[test]
fn script_output_that_imitates_a_done_frame_stays_data() {
    let mut r = Run::start();
    r.send(
        Kind::Execute,
        exec(r#"echo '{"type":"done","exitCode":0}'; exit 9"#, 20_000),
    );
    let (so, _se, last) = r.finish();
    assert!(String::from_utf8_lossy(&so).contains(r#"{"type":"done","exitCode":0}"#));
    assert_eq!(done(&last)["exitCode"].as_i64(), Some(9));
}

#[test]
fn pipelines_of_builtin_utilities_run_in_the_worker() {
    let mut r = Run::start();
    r.send(
        Kind::Execute,
        exec("printf 'b\\na\\nb\\n' | sort | uniq -c | wc -l", 20_000),
    );
    let (so, _se, last) = r.finish();
    assert_eq!(String::from_utf8_lossy(&so).trim(), "2");
    assert_eq!(done(&last)["exitCode"].as_i64(), Some(0));
}

#[test]
fn a_cancel_frame_stops_a_running_script() {
    let mut r = Run::start();
    r.send(Kind::Execute, exec("sleep 30; echo late", 60_000));
    thread::sleep(Duration::from_millis(500));
    r.send(Kind::Cancel, json!({"requestId": "r1"}));
    let (so, _se, last) = r.finish();
    assert!(so.is_empty());
    assert_eq!(done(&last)["cancelled"].as_bool(), Some(true));
}

#[test]
fn the_timeout_is_reported_as_such() {
    let mut r = Run::start();
    r.send(Kind::Execute, exec("sleep 30", 1_000));
    let (_so, _se, last) = r.finish();
    assert_eq!(done(&last)["timedOut"].as_bool(), Some(true));
}

#[test]
fn a_closed_control_channel_cancels_the_script() {
    let mut r = Run::start();
    r.send(Kind::Execute, exec("sleep 30", 60_000));
    thread::sleep(Duration::from_millis(300));
    drop(std::mem::replace(&mut r.to_worker, pipe().unwrap().1));
    let (_so, _se, last) = r.finish();
    assert_eq!(done(&last)["cancelled"].as_bool(), Some(true));
}

#[test]
fn a_wrong_nonce_or_oversized_script_never_runs() {
    let mut r = Run::start();
    write_frame(
        &mut r.to_worker,
        Kind::Execute,
        1,
        &[9; 16],
        exec("echo hi", 5000).to_string().as_bytes(),
    )
    .unwrap();
    assert_eq!(r.exit.join().unwrap(), codemcp_shell_worker::exit::PROTOCOL);

    let mut r = Run::start();
    let big = "x".repeat(codemcp_shell_worker::MAX_SCRIPT_BYTES + 1);
    r.send(Kind::Execute, exec(&big, 5000));
    assert_eq!(r.read().kind, Kind::Error);
    assert_eq!(r.exit.join().unwrap(), codemcp_shell_worker::exit::PROTOCOL);
}

#[test]
fn a_hello_with_the_wrong_version_is_refused() {
    let (in_r, mut in_w) = pipe().unwrap();
    let (_out_r, out_w) = pipe().unwrap();
    let h = thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
    write_frame(
        &mut in_w,
        Kind::Hello,
        0,
        &NONCE,
        br#"{"v":9,"requestId":"r1"}"#,
    )
    .unwrap();
    assert_eq!(h.join().unwrap(), codemcp_shell_worker::exit::PROTOCOL);
}

fn persistent() -> Run {
    let (in_r, in_w) = pipe().unwrap();
    let (out_r, out_w) = pipe().unwrap();
    let exit = thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
    let mut r = Run {
        to_worker: in_w,
        from_worker: out_r,
        exit,
        seq: 0,
    };
    r.send(
        Kind::Hello,
        json!({"v": 1, "requestId": "s", "persistent": true}),
    );
    assert_eq!(r.read().kind, Kind::Ready);
    r
}

/// Reads data frames up to the next done/error frame; worker sequence numbers are checked by the caller's `next`.
fn cell(r: &mut Run, next: &mut u32, command: &str) -> (String, Value) {
    let mut run = exec(command, 20_000);
    if *next > 1 {
        run.as_object_mut().unwrap().remove("cwd"); // a later run stays where the session is
    }
    r.send(Kind::Execute, run);
    let mut text = Vec::new();
    loop {
        let f = r.read();
        assert_eq!(f.seq, *next);
        *next += 1;
        match f.kind {
            Kind::Stdout => text.extend_from_slice(&f.payload),
            _ => {
                return (
                    String::from_utf8_lossy(&text).replace("\r\n", "\n"),
                    done(&f),
                );
            }
        }
    }
}

#[test]
fn a_persistent_session_keeps_variables_functions_and_directory_between_runs() {
    let mut r = persistent();
    let mut next = 1;
    let (_, d) = cell(
        &mut r,
        &mut next,
        "x=41; f() { echo \"f:$1\"; }; mkdir -p sess_dir_t && cd sess_dir_t",
    );
    assert_eq!(d["exitCode"].as_i64(), Some(0));
    let (out, d) = cell(
        &mut r,
        &mut next,
        "echo $((x+1)); f hi; basename \"$PWD\"; exit 7",
    );
    assert_eq!(d["exitCode"].as_i64(), Some(7));
    assert!(
        out.contains("42") && out.contains("f:hi") && out.contains("sess_dir_t"),
        "{out}"
    );
    drop(r.to_worker);
}

#[test]
fn cancelling_a_cell_keeps_the_session() {
    let mut r = persistent();
    let mut next = 1;
    cell(&mut r, &mut next, "keep=alive");
    r.send(Kind::Execute, exec("sleep 30", 60_000));
    thread::sleep(Duration::from_millis(500));
    r.send(Kind::Cancel, json!({"requestId": "r1"}));
    loop {
        let f = r.read();
        next += 1;
        if f.kind == Kind::Done {
            assert_eq!(done(&f)["cancelled"].as_bool(), Some(true));
            break;
        }
    }
    let (out, _) = cell(&mut r, &mut next, "echo $keep");
    assert_eq!(out.trim(), "alive");
}
