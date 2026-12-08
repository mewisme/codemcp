//! Lifecycle of the managed cloudflared child, against a labelled test double of the binary.
#![allow(missing_docs)]

use codemcp_cloudflare::*;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn fake() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake-cloudflared"))
}

fn cfg(mode: Mode) -> CloudflaredConfig {
    CloudflaredConfig {
        binary: fake(),
        origin_port: 8788,
        mode,
        expected_sha256: None,
    }
}

async fn wait(c: &Cloudflared, f: impl Fn(&ProcessStatus) -> bool) -> ProcessStatus {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let s = c.status.borrow().clone();
        if f(&s) {
            return s;
        }
        assert!(Instant::now() < end, "timed out; last status {s:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn record_path(name: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("cm-cf-{name}-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&p);
    p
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

#[tokio::test]
async fn binaries_are_verified_before_they_run() {
    let _l = ENV_LOCK.lock().await; // the banner test below changes the fake binary's environment
    assert_eq!(verify_binary(&fake(), None).await.unwrap(), "2099.1.0");
    assert_eq!(
        verify_binary(std::path::Path::new("cloudflared"), None).await,
        Err(ProcessError::BinaryPath),
        "relative paths are refused (no PATH search)"
    );
    assert_eq!(
        verify_binary(&std::env::temp_dir().join("nope-cloudflared"), None).await,
        Err(ProcessError::BinaryPath)
    );
    assert_eq!(
        verify_binary(&fake(), Some("00".repeat(32).as_str())).await,
        Err(ProcessError::Digest)
    );
    let bytes = std::fs::read(fake()).unwrap();
    let digest = {
        use sha2::{Digest, Sha256};
        Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    assert!(
        verify_binary(&fake(), Some(&digest.to_uppercase()))
            .await
            .is_ok(),
        "pinned digest matches case-insensitively"
    );
    // not cloudflared: a banner of something else
    // SAFETY-free: env var is read by the child only
    let out = std::process::Command::new(fake())
        .arg("--version")
        .env("FAKE_BANNER", "something else 1.0")
        .output()
        .unwrap();
    assert!(!String::from_utf8_lossy(&out.stdout).starts_with("cloudflared version"));
}

#[tokio::test]
async fn named_tunnel_receives_its_token_through_the_environment_never_argv() {
    let _l = ENV_LOCK.lock().await;
    let rec = record_path("named");
    let mut c = cfg(Mode::Named {
        token: "TOKEN-SECRET-VALUE-123".into(),
    });
    c.binary = fake();
    let _e = EnvGuard::set(&[("FAKE_RECORD", &rec)]);
    let t = Cloudflared::start(c).await.unwrap();
    let s = wait(&t, |s| s.state == ProcessState::Running).await;
    assert_eq!(s.url, None, "named tunnels expose no URL from the process");
    let log = std::fs::read_to_string(&rec).unwrap();
    assert!(log.contains("token_in_env=true"), "{log}");
    assert!(
        !log.contains("TOKEN-SECRET-VALUE-123"),
        "token must not appear in argv: {log}"
    );
    assert!(
        log.contains("tunnel --no-autoupdate --metrics 127.0.0.1:0 run"),
        "{log}"
    );
    assert!(
        !format!(
            "{:?}",
            cfg(Mode::Named {
                token: "TOKEN-SECRET-VALUE-123".into()
            })
        )
        .contains("TOKEN-SECRET")
    );
    t.stop().await;
}

/// The fake binary is configured through the environment it inherits, so tests that set it run one at a time.
static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct EnvGuard(Vec<&'static str>);
impl EnvGuard {
    fn set(vars: &[(&'static str, &std::path::Path)]) -> Self {
        for (k, v) in vars {
            #[allow(unsafe_code)]
            // SAFETY: serialized by ENV_LOCK; the variables are only read by spawned children.
            unsafe {
                std::env::set_var(k, v);
            }
        }
        Self(vars.iter().map(|(k, _)| *k).collect())
    }
}
impl Drop for EnvGuard {
    fn drop(&mut self) {
        for k in &self.0 {
            #[allow(unsafe_code)]
            // SAFETY: serialized by ENV_LOCK.
            unsafe {
                std::env::remove_var(k);
            }
        }
    }
}

#[tokio::test]
async fn quick_tunnel_reports_its_url_and_stop_terminates_the_child() {
    let _l = ENV_LOCK.lock().await;
    let rec = record_path("quick");
    let _e = EnvGuard::set(&[("FAKE_RECORD", &rec)]);
    let t = Cloudflared::start(cfg(Mode::Quick)).await.unwrap();
    let s = wait(&t, |s| s.state == ProcessState::Running).await;
    assert_eq!(
        s.url.as_deref(),
        Some("https://quiet-fake-tunnel.trycloudflare.com")
    );
    let log = std::fs::read_to_string(&rec).unwrap();
    assert!(
        log.contains("token_in_env=false") && log.contains("--url http://127.0.0.1:8788"),
        "{log}"
    );
    let pid: u32 = log
        .split("pid=")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(alive(pid));
    t.stop().await;
    let end = Instant::now() + Duration::from_secs(10);
    while alive(pid) {
        assert!(Instant::now() < end, "child {pid} survived stop");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn an_unexpected_exit_is_restarted_with_backoff() {
    let _l = ENV_LOCK.lock().await;
    let marker = std::env::temp_dir().join(format!("cm-cf-crash-{}.marker", std::process::id()));
    let _ = std::fs::remove_file(&marker);
    let _e = EnvGuard::set(&[("FAKE_CRASH_ONCE", &marker)]);
    let t = Cloudflared::start(cfg(Mode::Quick)).await.unwrap();
    let s = wait(&t, |s| s.state == ProcessState::Running && s.restarts >= 1).await;
    assert_eq!(s.restarts, 1);
    t.stop().await;
    let _ = std::fs::remove_file(marker);
}

#[tokio::test]
async fn a_binary_that_is_not_cloudflared_is_refused() {
    let _l = ENV_LOCK.lock().await;
    for banner in [
        "something else 1.0",
        "cloudflared version",
        "cloudflared version evil",
        "",
    ] {
        #[allow(unsafe_code)]
        // SAFETY: serialized by ENV_LOCK.
        unsafe {
            std::env::set_var("FAKE_BANNER", banner);
        }
        assert_eq!(
            verify_binary(&fake(), None).await,
            Err(ProcessError::NotCloudflared),
            "{banner:?}"
        );
    }
    #[allow(unsafe_code)]
    // SAFETY: serialized by ENV_LOCK.
    unsafe {
        std::env::remove_var("FAKE_BANNER");
    }
}

/// Windows binds the child to a kill-on-close job object, so it dies even when its parent is killed outright.
/// (On Unix only an orderly shutdown stops the child; that limit is documented, not tested here.)
#[cfg(windows)]
#[tokio::test]
async fn the_child_dies_with_a_hard_killed_parent() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let _l = ENV_LOCK.lock().await;
    let rec = record_path("parent-kill");
    let _e = EnvGuard::set(&[("FAKE_RECORD", &rec)]);
    let mut host = Command::new(env!("CARGO_BIN_EXE_supervisor-host"))
        .arg(fake())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(host.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line.trim(), "ready");
    let log = std::fs::read_to_string(&rec).unwrap();
    let pid: u32 = log
        .split("pid=")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(alive(pid));
    host.kill().unwrap();
    host.wait().unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while alive(pid) {
        assert!(
            Instant::now() < end,
            "child {pid} outlived its killed parent"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
