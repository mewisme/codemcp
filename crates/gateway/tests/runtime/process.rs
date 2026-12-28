//! The real gateway binary: ownership, lifecycle, and "no listener except the user-only endpoint".
#![allow(missing_docs)]

use crate::common::*;
use codemcp_protocol::{Kind, parse_envelope};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

fn spawn(dir: &std::path::Path) -> (Child, std::io::Lines<BufReader<std::process::ChildStdout>>) {
    spawn_with(dir, false)
}

fn spawn_with(
    dir: &std::path::Path,
    local_http: bool,
) -> (Child, std::io::Lines<BufReader<std::process::ChildStdout>>) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_codemcp-gateway"));
    if local_http {
        cmd.env("CODEMCP_LOCAL_HTTP", "1");
    } else {
        cmd.env_remove("CODEMCP_LOCAL_HTTP");
    }
    let mut child = cmd
        .env("CODEMCP_STATE_DIR", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let lines = BufReader::new(child.stdout.take().unwrap()).lines();
    (child, lines)
}

fn first_event(
    lines: &mut std::io::Lines<BufReader<std::process::ChildStdout>>,
) -> codemcp_protocol::Envelope {
    let line = lines.next().expect("gateway output").unwrap();
    parse_envelope(line.as_bytes()).unwrap()
}

fn wait_exit(child: &mut Child, within: Duration) -> Option<std::process::ExitStatus> {
    let end = Instant::now() + within;
    while Instant::now() < end {
        if let Some(s) = child.try_wait().unwrap() {
            return Some(s);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    None
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_lifecycle_dual_start_and_crash_recovery() {
    let dir = temp_state_dir("proc");
    let (mut first, mut out1) = spawn(&dir);
    let ready = first_event(&mut out1);
    assert_eq!(
        (ready.kind, ready.method.as_deref()),
        (Kind::Event, Some("ready"))
    );
    assert!(ready.payload["endpoint"].is_string());
    let ep = endpoint(&dir);
    assert_eq!(ep.pid, first.id());
    assert_eq!(ep.token.len(), 64);

    // a window can authenticate and use the live gateway
    let c = Client::connect(&dir, "w1", ok_responder()).await;
    c.register("/proj/x").await;
    assert_eq!(
        c.request("coordinator.getState", serde_json::json!({}))
            .await
            .payload["lease"]["state"],
        "none"
    );
    c.close();

    // dual owner attempt: the second process refuses and exits 3 (the caller attaches to the first)
    let (mut second, mut out2) = spawn(&dir);
    let busy = first_event(&mut out2);
    assert_eq!(busy.method.as_deref(), Some("owner_busy"));
    assert_eq!(
        wait_exit(&mut second, Duration::from_secs(5)).and_then(|s| s.code()),
        Some(3)
    );

    // hard kill of the owner (no cleanup runs): the OS releases the lock, a new owner starts
    first.kill().unwrap();
    first.wait().unwrap();
    let (mut third, mut out3) = spawn(&dir);
    assert_eq!(first_event(&mut out3).method.as_deref(), Some("ready"));
    assert_ne!(endpoint(&dir).pid, first.id());

    // closing stdin (the extension host went away) ends the gateway and removes the endpoint file
    drop(third.stdin.take());
    let status = wait_exit(&mut third, Duration::from_secs(5))
        .expect("gateway exits when its parent closes stdin");
    assert!(status.success());
    assert!(!dir.join("endpoint.json").exists());
}

/// Runs a gateway until a window has activated its workspace, and says as which generation.
async fn generation_of_one_run(dir: &std::path::Path) -> u64 {
    let (mut gateway, mut out) = spawn(dir);
    assert_eq!(first_event(&mut out).method.as_deref(), Some("ready"));
    let window = Client::connect(dir, "w1", ok_responder()).await;
    window.register("/proj/x").await;
    let generation = window.activate().await.payload["generation"].as_u64();
    window.close();
    drop(gateway.stdin.take());
    wait_exit(&mut gateway, Duration::from_secs(5)).expect("the gateway ends with its parent");
    generation.expect("an active workspace")
}

// The real process: a gateway inside this one keeps its database open for good, and Windows then refuses to delete it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deleted_database_does_not_bring_generations_back() {
    let dir = temp_state_dir("db-lost");
    let first = generation_of_one_run(&dir).await;
    std::fs::remove_file(dir.join("coordinator.db")).unwrap();
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(dir.join(format!("coordinator.db{ext}")));
    }
    let second = generation_of_one_run(&dir).await;
    assert!(second > first, "{second} came after {first}");
}

fn refused_start(dir: &std::path::Path) -> String {
    let (mut child, mut out) = spawn(dir);
    let e = first_event(&mut out);
    assert_eq!(e.method.as_deref(), Some("start_failed"));
    assert_eq!(
        wait_exit(&mut child, Duration::from_secs(5)).and_then(|s| s.code()),
        Some(1)
    );
    e.payload["code"].as_str().unwrap().to_owned()
}

#[test]
fn a_gateway_that_cannot_start_says_why() {
    let dir = temp_state_dir("start-schema");
    let db = rusqlite::Connection::open(dir.join("coordinator.db")).unwrap();
    db.pragma_update(None, "user_version", 99).unwrap();
    drop(db);
    assert_eq!(refused_start(&dir), "schema_newer");
    let file = temp_state_dir("start-dir").join("a-file");
    std::fs::write(&file, b"x").unwrap();
    assert_eq!(refused_start(&file), "state_dir");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_channel_answers_ping_and_status() {
    use std::io::Write;
    let dir = temp_state_dir("ctl");
    let (mut g, mut out) = spawn(&dir);
    first_event(&mut out);
    let stdin = g.stdin.as_mut().unwrap();
    writeln!(
        stdin,
        r#"{{"v":1,"kind":"request","id":"p1","method":"status","payload":{{}}}}"#
    )
    .unwrap();
    stdin.flush().unwrap();
    let resp = first_event(&mut out);
    assert_eq!(resp.correlation_id.as_deref(), Some("p1"));
    assert_eq!(resp.payload["component"], "gateway");
    drop(g.stdin.take());
    wait_exit(&mut g, Duration::from_secs(5)).unwrap();
}

/// TCP listening sockets of one process (`pid`), as `host:port` strings.
fn tcp_listeners(pid: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        let net = Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&net.stdout).into_owned();
        text.lines()
            .filter(|l| l.contains("LISTENING") && l.split_whitespace().last() == Some(pid))
            .filter_map(|l| l.split_whitespace().nth(1).map(str::to_owned))
            .collect()
    }
    #[cfg(target_os = "macos")]
    {
        // macOS has no `ss`: lsof prints "... TCP 127.0.0.1:PORT (LISTEN)"
        let lsof = Command::new("lsof")
            .args(["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN"])
            .output()
            .unwrap();
        let out = String::from_utf8_lossy(&lsof.stdout).into_owned();
        out.lines()
            .filter(|l| l.contains("(LISTEN)"))
            .filter_map(|l| {
                let mut it = l.split_whitespace().rev();
                it.next(); // "(LISTEN)"
                it.next().map(str::to_owned)
            })
            .collect()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let ss = Command::new("ss").args(["-ltnp"]).output().unwrap();
        let out = String::from_utf8_lossy(&ss.stdout).into_owned();
        out.lines()
            .filter(|l| l.contains(&format!("pid={pid},")))
            .filter_map(|l| l.split_whitespace().nth(3).map(str::to_owned))
            .collect()
    }
}

/// With the local HTTP endpoint off (the default) the gateway has no TCP listener at all; with it on, the only one is
/// loopback. The IPC endpoint is reachable by the owner only.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn endpoint_is_user_only_and_tcp_listener_is_loopback_only() {
    let dir = temp_state_dir("sec");
    let (mut g, mut out) = spawn(&dir);
    let ready = first_event(&mut out);
    let pid = g.id().to_string();
    #[cfg(windows)]
    {
        let name = ready.payload["endpoint"].as_str().unwrap();
        let sddl = codemcp_gateway::winsec::pipe_sddl(name).unwrap();
        let aces = sddl.matches("(A;").count();
        assert_eq!(
            aces,
            1,
            "exactly one ACE: {}",
            sddl.split("D:").nth(1).unwrap_or("")
        );
        assert!(
            sddl.contains("D:P("),
            "DACL is protected (no inherited ACEs)"
        );
        for everyone in [";;;WD)", ";;;AN)", ";;;BU)", ";;;AU)"] {
            assert!(
                !sddl.contains(everyone),
                "no ACE for Everyone/anonymous/users"
            );
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let sock = ready.payload["endpoint"].as_str().unwrap();
        assert_eq!(
            std::fs::metadata(sock).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(dir.join("endpoint.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    assert_eq!(
        tcp_listeners(&pid),
        Vec::<String>::new(),
        "local HTTP is off: no TCP listener"
    );
    assert!(
        !dir.join("mcp-endpoint.json").exists(),
        "and no token-bearing descriptor"
    );
    drop(g.stdin.take());
    wait_exit(&mut g, Duration::from_secs(5)).unwrap();
}

/// The same gateway with the endpoint explicitly on: exactly one loopback listener and a private descriptor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn enabled_local_http_listens_on_loopback_only() {
    let dir = temp_state_dir("sec-on");
    let (mut g, mut out) = spawn_with(&dir, true);
    let _ready = first_event(&mut out);
    let pid = g.id().to_string();
    let listeners = tcp_listeners(&pid);
    assert!(!listeners.is_empty(), "the loopback MCP listener exists");
    assert!(
        listeners.iter().all(|a| a.starts_with("127.0.0.1:")),
        "every TCP listener is loopback-only: {listeners:?}"
    );
    assert!(dir.join("mcp-endpoint.json").exists());
    drop(g.stdin.take());
    wait_exit(&mut g, Duration::from_secs(5)).unwrap();
    assert!(
        !dir.join("mcp-endpoint.json").exists(),
        "descriptor removed on shutdown"
    );
}
