#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use codemcp_upstream::{Limits, Secretish, TransportSpec};
use serde_json::{Map, Value};

pub const FAKE: &str = env!("CARGO_BIN_EXE_codemcp-fake-mcp");

/// A scratch directory removed on drop.
pub struct Scratch(pub PathBuf);

impl Scratch {
    pub fn new() -> Self {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "codemcp-upstream-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub fn log(&self) -> PathBuf {
        self.0.join("received.log")
    }

    /// Methods the STDIO fake received.
    pub fn received(&self) -> Vec<String> {
        std::fs::read_to_string(self.log())
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    pub fn count(&self, method: &str) -> usize {
        self.received().iter().filter(|m| *m == method).count()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // A just-killed process may still hold its files on Windows.
        for _ in 0..50 {
            if std::fs::remove_dir_all(&self.0).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

pub fn stdio(scratch: &Scratch, scenario: &str, env: &[(&str, &str)]) -> TransportSpec {
    TransportSpec::Stdio {
        command: FAKE.into(),
        args: vec![
            scenario.into(),
            scratch.log().to_string_lossy().into_owned(),
        ],
        env: env
            .iter()
            .map(|(k, v)| ((*k).to_owned(), Secretish::new(*v)))
            .collect(),
        cwd: scratch.0.clone(),
    }
}

pub fn limits() -> Limits {
    Limits {
        connect_timeout: Duration::from_secs(10),
        call_timeout: Duration::from_secs(10),
        ..Limits::default()
    }
}

pub fn args(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

/// Polls until `check` holds; panics after five seconds.
pub async fn eventually(what: &str, check: impl Fn() -> bool) {
    for _ in 0..500 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}
