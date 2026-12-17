//! The durable provider (`managed-agent`) profile on the real Camoufox browser: one shared browser per account, a
//! visible sign-in, window-mode preference and persistence across restarts. Prints SKIPPED when `CODEMCP_CAMOUFOX_EXE`
//! is unset.
#![allow(missing_docs)]

use codemcp_browser::{
    BrowserError, Config, Manager, OpenExtras, OpenSpec, ProfileChoice, ProfileKind,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn serve() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let body = "<!doctype html><title>t</title><p>page</p>";
                let _ = s
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    port
}

fn exe() -> Option<PathBuf> {
    let e = std::env::var_os("CODEMCP_CAMOUFOX_EXE").map(PathBuf::from);
    if e.is_none() {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
    }
    e
}

fn manager(root: &Path, exe: PathBuf, host_headless: bool) -> Manager {
    let mut cfg = Config::new(root.to_path_buf());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe);
    cfg.settings.headless = host_headless;
    cfg.max_sessions = 6;
    cfg.max_per_owner = 4;
    Manager::new(cfg, Arc::new(|| Some(1)))
}

fn spec<'a>(owner: &'a str, url: &'a str) -> OpenSpec<'a> {
    OpenSpec {
        owner,
        workspace: "w",
        generation: Some(1),
        provider: Some("chatgpt-web"),
        auth_profile: None,
        task_id: None,
        allowed_origins: None,
        url: Some(url),
    }
}

fn managed<'a>(login: bool) -> OpenExtras<'a> {
    OpenExtras {
        profile: ProfileChoice::Managed,
        login,
        ..OpenExtras::default()
    }
}

async fn js(m: &Manager, owner: &str, id: &str, expr: &str) -> serde_json::Value {
    m.evaluate_value(owner, Some(1), id, expr, Duration::from_secs(10), 4096)
        .await
        .unwrap_or_else(|e| panic!("{expr}: {e}"))
}

fn temp_root(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("cm-managed-live-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    p
}

fn alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_agents_share_one_browser_and_the_last_one_frees_the_profile() {
    let Some(exe) = exe() else { return };
    let root = temp_root("shared");
    let m = manager(&root, exe, true);
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let a = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("first agent tab");
    let b = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("second agent tab");
    let rec = m.profiles().managed().unwrap();
    assert_eq!(rec.kind, ProfileKind::ManagedAgent);
    assert_eq!(a.profile_id.as_deref(), Some(rec.id.as_str()));
    let pid = m.process_id("agents", &a.id).unwrap();
    assert_eq!(m.process_id("agents", &b.id), Some(pid), "one browser");
    // The two tabs are separate pages of the same profile.
    js(&m, "agents", &a.id, "document.title='first'").await;
    assert_eq!(js(&m, "agents", &b.id, "document.title").await, "t");

    m.close("agents", &a.id).await;
    assert!(alive(pid), "the other agent still uses the browser");
    assert!(m.is_alive(&b.id));
    assert_eq!(js(&m, "agents", &b.id, "document.title").await, "t");
    assert!(m.profiles().is_open(&rec.id));

    m.close("agents", &b.id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!alive(pid), "the last session closed the browser");
    assert!(!m.profiles().is_open(&rec.id), "the profile is free again");
    // A new session starts a new browser on the same profile.
    let c = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("reopen");
    assert_ne!(m.process_id("agents", &c.id), Some(pid));
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signed_in_profile_survives_a_restart_and_a_second_manager() {
    let Some(exe) = exe() else { return };
    let root = temp_root("durable");
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let m = manager(&root, exe.clone(), true);
    let one = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("open");
    js(
        &m,
        "agents",
        &one.id,
        "(localStorage.setItem('k','signed-in'), document.cookie='c=signed-in; max-age=86400; path=/', 'ok')",
    )
    .await;
    let pid = m.process_id("agents", &one.id).unwrap();
    m.close("agents", &one.id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!alive(pid));
    drop(m);

    // A gateway restart is a new manager over the same root.
    let m2 = manager(&root, exe, true);
    let two = m2
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("reopen");
    let seen = js(
        &m2,
        "agents",
        &two.id,
        "JSON.stringify({ls: localStorage.getItem('k'), cookie: document.cookie})",
    )
    .await;
    let seen = seen.as_str().unwrap();
    assert!(seen.contains("signed-in"), "{seen}");
    assert!(seen.contains("c=signed-in"), "{seen}");
    m2.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_is_visible_and_the_profile_preference_rules_later_sessions() {
    let Some(exe) = exe() else { return };
    let root = temp_root("mode");
    let url = format!("http://127.0.0.1:{}/", serve().await);

    // A host with no display cannot show a sign-in window, and says so instead of signing in invisibly.
    let blind = manager(&root, exe.clone(), true);
    let err = blind
        .open_with(spec("person", &url), managed(true))
        .await
        .unwrap_err();
    assert!(matches!(err, BrowserError::InvalidRequest(_)), "{err:?}");

    let m = manager(&root, exe, false);
    let rec = m.profiles().managed().unwrap();
    // The sign-in is visible whatever the profile prefers.
    m.profiles().set_mode(&rec.id, Some(true), None).unwrap();
    let login = m
        .open_with(spec("person", &url), managed(true))
        .await
        .expect("visible sign-in");
    assert_eq!(m.summaries()[0].headless, Some(false));
    // While the visible window is open, a background use would need another mode: refused, not silently shown.
    let clash = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .unwrap_err();
    assert!(matches!(clash, BrowserError::Capacity(_)), "{clash:?}");
    m.close("person", &login.id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    // After sign-in the profile's own preference decides (background here), and browser_* sessions never see it.
    let agent = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("background agent");
    let row = m
        .summaries()
        .into_iter()
        .find(|s| s.id == agent.id)
        .unwrap();
    assert_eq!(row.headless, Some(true));
    assert_eq!(row.profile_kind, Some(ProfileKind::ManagedAgent));
    let by_id = OpenExtras {
        profile: ProfileChoice::Persisted(&rec.id),
        ..OpenExtras::default()
    };
    assert!(m.open_with(spec("client", &url), by_id).await.is_err());
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}

/// One session closing its window while another is still opening its own (a readiness check next to an agent) must not
/// end the browser under the second one.
#[tokio::test(flavor = "multi_thread")]
async fn a_session_closing_never_ends_the_browser_under_one_still_opening() {
    let Some(exe) = exe() else { return };
    let root = temp_root("overlap");
    let m = manager(&root, exe, true);
    let url = format!("http://127.0.0.1:{}/", serve().await);
    for round in 0..6 {
        let first = m
            .open_with(spec("agents", &url), managed(false))
            .await
            .expect("first");
        let opener = {
            let (m, url) = (m.clone(), url.clone());
            tokio::spawn(async move { m.open_with(spec("agents", &url), managed(false)).await })
        };
        m.close("agents", &first.id).await;
        let second = opener
            .await
            .unwrap()
            .unwrap_or_else(|e| panic!("round {round}: the second session was lost: {e}"));
        assert_eq!(js(&m, "agents", &second.id, "document.title").await, "t");
        m.close("agents", &second.id).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn checks_one_after_another_reuse_one_background_browser_until_it_has_idled() {
    let Some(exe) = exe() else { return };
    let root = temp_root("linger");
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe);
    cfg.settings.headless = true;
    cfg.shared_linger = Duration::from_secs(3);
    let m = Manager::new(cfg, Arc::new(|| Some(1)));
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let rec = m.profiles().managed().unwrap();

    let a = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("first check");
    let pid = m.process_id("agents", &a.id).unwrap();
    m.close("agents", &a.id).await;
    // The tab is gone but the browser waits for the next check.
    assert!(alive(pid), "the idle browser lingers");
    let b = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("second check");
    assert_eq!(
        m.process_id("agents", &b.id),
        Some(pid),
        "one start for both checks"
    );
    m.close("agents", &b.id).await;

    // A visible sign-in is not refused by an idle browser: it takes its place.
    let login = m.open_with(spec("agents", &url), managed(true)).await;
    if let Ok(l) = &login {
        assert_ne!(m.process_id("agents", &l.id), Some(pid));
        m.close("agents", &l.id).await;
    }
    drop(login);

    // Unused, it closes by itself once the linger passed and frees the profile.
    let c = m
        .open_with(spec("agents", &url), managed(false))
        .await
        .expect("third check");
    let pid2 = m.process_id("agents", &c.id).unwrap();
    m.close("agents", &c.id).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(!alive(pid2), "the idle browser closed after its linger");
    assert!(!m.profiles().is_open(&rec.id), "the profile is free again");
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}
