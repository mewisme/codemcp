//! The REAL `CodexBackend` and engine driving a process that speaks codex's command line (a labelled test double of the
//! external program): argument construction, stdin prompts, environment filtering, JSONL parsing, resume, timeouts and
//! whole-tree kills are all genuine.
#![allow(missing_docs)]

use codemcp_agents::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn fake() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake-codex"))
}

struct Rig {
    engine: Engine,
    dir: PathBuf,
}

fn rig(name: &str) -> Rig {
    let dir = std::env::temp_dir().join(format!(
        "cm-pb-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let root = dir.join("root");
    std::fs::create_dir_all(&root).unwrap();
    let cfg = Config::new(
        vec![Arc::new(CodexBackend::new(Some(fake())))],
        dir.join("scratch"),
    );
    let engine = Engine::open(
        &dir.join("agents.sqlite"),
        "ws1:PB",
        cfg,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    engine.bind(1, vec![root]);
    Rig { engine, dir }
}

async fn wait(e: &Engine, id: &str, want: &[&str]) -> serde_json::Value {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let a = e.get("alice", id, true).unwrap();
        if want.contains(&a["state"].as_str().unwrap()) {
            return a;
        }
        assert!(Instant::now() < end, "stuck: {a}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_process_turns_resume_sessions_filter_the_environment_and_pass_prompts_over_stdin() {
    let r = rig("turns");
    // SAFETY-free: only affects this process; the backend must not hand it to the agent program
    #[allow(unsafe_code)]
    // SAFETY: tests in this file never read or write this variable concurrently.
    unsafe {
        std::env::set_var("SUPER_SECRET_TOKEN", "hunter2");
    }
    let r1 = r.engine.readiness().await;
    assert_eq!(r1["backends"][0]["ready"], true, "{r1}");
    let a = r
        .engine
        .spawn("alice", &json!({"prompt": "first question"}))
        .unwrap();
    let id = a["agentId"].as_str().unwrap().to_owned();
    let done = wait(&r.engine, &id, &["idle", "failed"]).await;
    assert_eq!(done["state"], "idle", "{done}");
    assert_eq!(done["result"], "fake answer to: first question");
    assert!(
        done["activity"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["kind"] == "command" && x["text"] == "ls")
    );
    r.engine
        .send("alice", &id, "second question", None)
        .unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    let again = loop {
        let a = r.engine.get("alice", &id, false).unwrap();
        if a["state"] == "idle" && a["turnCount"] == 2 {
            break a;
        }
        assert!(Instant::now() < end, "{a}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(again["result"], "fake answer to: second question");
    let log = std::fs::read_to_string(r.dir.join("scratch").join("record.log")).unwrap();
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(lines.len(), 2, "{log}");
    assert!(
        lines[0].contains("resume=false") && lines[0].contains("sandbox=read-only"),
        "{}",
        lines[0]
    );
    assert!(
        lines[1].contains("resume=true")
            && lines[1].contains("session=fake-thread-1")
            && lines[1].contains("sandbox_mode=\"read-only\""),
        "{}",
        lines[1]
    );
    assert!(
        lines.iter().all(|l| l.contains("env_secret=false")),
        "credentials are not inherited by the agent program: {log}"
    );
    assert!(
        lines.iter().all(|l| l.contains(
            r.dir
                .join("root")
                .to_str()
                .unwrap()
                .trim_start_matches(r"\\?\")
        )),
        "runs in the workspace root: {log}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_mode_uses_the_workspace_write_sandbox_and_failures_are_reported() {
    let r = rig("write");
    let w = r
        .engine
        .spawn(
            "alice",
            &json!({"prompt": "edit things", "mode": "write", "claims": ["src"]}),
        )
        .unwrap();
    wait(&r.engine, w["agentId"].as_str().unwrap(), &["idle"]).await;
    assert!(
        std::fs::read_to_string(r.dir.join("scratch").join("record.log"))
            .unwrap()
            .contains("sandbox=workspace-write")
    );
    let f = r
        .engine
        .spawn("alice", &json!({"prompt": "please fail"}))
        .unwrap();
    let failed = wait(&r.engine, f["agentId"].as_str().unwrap(), &["failed"]).await;
    assert_eq!(failed["error"], "fake failure");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_and_timeout_kill_the_whole_process_tree() {
    let r = rig("tree");
    let marker = r.dir.join("scratch").join("grandchild.marker");
    let a = r
        .engine
        .spawn("alice", &json!({"prompt": "sleep:30000 grandchild"}))
        .unwrap();
    let id = a["agentId"].as_str().unwrap().to_owned();
    let end = Instant::now() + Duration::from_secs(15);
    while !marker.exists() {
        assert!(Instant::now() < end, "grandchild never started");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let pid: u32 = std::fs::read_to_string(r.dir.join("scratch").join("record.log"))
        .unwrap()
        .split("pid=")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(alive(pid));
    r.engine.cancel("alice", &id).unwrap();
    wait(&r.engine, &id, &["cancelled"]).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let first = std::fs::read_to_string(&marker).unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        std::fs::read_to_string(&marker).unwrap(),
        first,
        "the grandchild kept running after cancel"
    );
    assert!(!alive(pid));
    assert_eq!(r.engine.running_count(), 0);
    // timeout path
    let t = r
        .engine
        .spawn(
            "alice",
            &json!({"prompt": "sleep:30000 slow", "timeoutMs": 1000}),
        )
        .unwrap();
    let failed = wait(&r.engine, t["agentId"].as_str().unwrap(), &["failed"]).await;
    assert!(
        failed["statusMessage"]
            .as_str()
            .unwrap()
            .contains("time limit")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_missing_program_is_reported_not_faked() {
    let dir = std::env::temp_dir().join(format!("cm-pb-missing-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("root")).unwrap();
    let cfg = Config::new(
        vec![Arc::new(CodexBackend::new(Some(dir.join("no-such-codex"))))],
        dir.join("scratch"),
    );
    let e = Engine::open(
        &dir.join("agents.sqlite"),
        "ws1:M",
        cfg,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    e.bind(1, vec![dir.join("root")]);
    assert_eq!(e.readiness().await["backends"][0]["ready"], false);
    let a = e.spawn("alice", &json!({"prompt": "hi"})).unwrap();
    let failed = wait(&e, a["agentId"].as_str().unwrap(), &["failed"]).await;
    assert!(
        failed["error"].as_str().unwrap().contains("not installed"),
        "{failed}"
    );
}
