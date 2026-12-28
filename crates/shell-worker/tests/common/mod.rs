//! One-shot scripts through the in-process worker, each in its own temporary directory.
#![allow(dead_code)]

use std::io::pipe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;

use codemcp_shell_worker::frame::{Kind, read_frame, write_frame};
use serde_json::{Value, json};

const NONCE: [u8; 16] = [7; 16];

/// The temporary directory, spelled as the shell reports it: a hosted Windows runner names it with 8.3 short names.
pub fn temp_dir() -> PathBuf {
    let temp = std::env::temp_dir();
    if !cfg!(windows) {
        return temp;
    }
    let long = std::fs::canonicalize(&temp).unwrap();
    match long.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(plain) => plain.into(),
        None => long,
    }
}

/// A fresh directory below [`temp_dir`], removed on drop.
pub struct Dir(PathBuf);

impl Dir {
    pub fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = temp_dir().join(format!("codemcp-shell-test-{}-{n}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    /// Writes `text` to `name`, creating the parent directories.
    pub fn write(&self, name: &str, text: impl AsRef<[u8]>) {
        let path = self.0.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    pub fn read(&self, name: &str) -> Vec<u8> {
        std::fs::read(self.0.join(name)).unwrap()
    }

    pub fn exists(&self, name: &str) -> bool {
        self.0.join(name).symlink_metadata().is_ok()
    }

    /// Runs `script` here with an empty environment.
    pub fn sh(&self, script: &str) -> Out {
        run(&self.0, script, json!({}), 20_000)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What one script did. `code` is `None` when it was cancelled or timed out.
#[derive(Debug)]
pub struct Out {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i64>,
    pub timed_out: bool,
}

/// Runs `script` in `cwd` with exactly `env`. Line endings of the output are left as they are.
pub fn run(cwd: &Path, script: &str, env: Value, timeout_ms: u32) -> Out {
    let (in_r, mut to_worker) = pipe().unwrap();
    let (mut from_worker, out_w) = pipe().unwrap();
    let worker = thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
    let mut send = |kind, seq, v: Value| {
        write_frame(&mut to_worker, kind, seq, &NONCE, v.to_string().as_bytes()).unwrap();
    };
    send(Kind::Hello, 0, json!({"v": 1, "requestId": "r1"}));
    assert_eq!(read_frame(&mut from_worker).unwrap().kind, Kind::Ready);
    send(
        Kind::Execute,
        1,
        json!({"requestId": "r1", "command": script, "env": env, "timeoutMs": timeout_ms, "cwd": cwd.to_str()}),
    );
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let last = loop {
        let f = read_frame(&mut from_worker).unwrap();
        match f.kind {
            Kind::Stdout => stdout.extend_from_slice(&f.payload),
            Kind::Stderr => stderr.extend_from_slice(&f.payload),
            _ => break f,
        }
    };
    let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    assert_eq!(last.kind, Kind::Done, "{}", text(&last.payload));
    worker.join().unwrap();
    let d: Value = serde_json::from_slice(&last.payload).unwrap();
    Out {
        stdout: text(&stdout),
        stderr: text(&stderr),
        code: d["exitCode"].as_i64(),
        timed_out: d["timedOut"].as_bool() == Some(true),
    }
}
