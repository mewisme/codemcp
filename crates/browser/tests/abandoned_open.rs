//! An open that is abandoned while the browser starts gives everything back: its place among the sessions, the browser
//! process and the disposable profile. The "browser" is this executable, which records that it started and then hangs.
#![allow(missing_docs)]

use codemcp_browser::{BrowserError, Config, Manager, OpenSpec};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const STARTED: &str = "started";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // What cargo-nextest asks of a test executable with its own `main`: the tests it holds, none of them ignored.
    if args.iter().any(|a| a == "--list") {
        if !args.iter().any(|a| a == "--ignored") {
            println!("abandoned_opens_and_probes_leave_nothing_behind: test");
        }
        return;
    }
    if let Some(i) = args.iter().position(|a| a == "--profile") {
        let pid = std::process::id().to_string();
        std::fs::write(Path::new(&args[i + 1]).join(STARTED), pid).unwrap();
        // Bounded, so a failing test leaves no process for long.
        std::thread::sleep(Duration::from_secs(120));
        return;
    }
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        abandoned_opens_and_probes_leave_nothing_behind().await;
    });
    println!("test abandoned_opens_and_probes_leave_nothing_behind ... ok");
}

/// Disposable profiles on disk.
fn profiles(root: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(root.join("profiles").join("private"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .collect()
}

/// Waits (at most 20 s) until `done` holds.
async fn eventually(what: &str, done: impl Fn() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out: {what}");
}

fn running(pid: u32) -> bool {
    let out = if cfg!(windows) {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
    } else {
        std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
    };
    let out = String::from_utf8_lossy(&out.unwrap().stdout).into_owned();
    // An ended child that nobody waited for is still listed on Unix: `Z`, or `E` (exiting) on BSD, plus flags.
    out.contains(&pid.to_string())
        || (cfg!(unix) && !out.trim().is_empty() && !out.contains(['Z', 'E']))
}

async fn abandoned_opens_and_probes_leave_nothing_behind() {
    let root = std::env::temp_dir().join(format!("cm-abandoned-{}", std::process::id()));
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(std::env::current_exe().unwrap());
    cfg.max_sessions = 1;
    let m = Manager::new(cfg, Arc::new(|| Some(1)));

    // With one place, each round is only admitted when the round before gave its place back.
    for probe in [false, true, false] {
        let manager = m.clone();
        let opening = tokio::spawn(async move {
            if probe {
                manager.probe_browser().await
            } else {
                manager.open(spec()).await.map(|_| ())
            }
        });
        let browser = || {
            let started = profiles(&root).first()?.join(STARTED);
            std::fs::read_to_string(started).ok()?.parse::<u32>().ok()
        };
        eventually("the browser starts", || browser().is_some()).await;
        let pid = browser().unwrap();
        assert!(
            matches!(m.open(spec()).await, Err(BrowserError::Capacity(_))),
            "a starting browser holds its place"
        );
        opening.abort();
        let _ = opening.await;
        eventually("the profile is removed", || profiles(&root).is_empty()).await;
        eventually("the browser is ended", || !running(pid)).await;
    }
    assert_eq!(m.count(), 0);
    let _ = std::fs::remove_dir_all(&root);
}

fn spec() -> OpenSpec<'static> {
    OpenSpec {
        owner: "o",
        workspace: "w",
        generation: Some(1),
        task_id: None,
        url: None,
    }
}
