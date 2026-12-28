//! Profile kinds on the real Camoufox browser: isolation, persistence, single owner, revocation and crash recovery.
//! Prints SKIPPED when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_browser::{BrowserError, Config, Manager, OpenExtras, OpenSpec, ProfileChoice, Tgt};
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

fn manager(root: &Path, exe: PathBuf) -> Manager {
    let mut cfg = Config::new(root.to_path_buf());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe);
    cfg.settings.headless = true;
    cfg.max_sessions = 6;
    cfg.max_per_owner = 4;
    Manager::new(cfg, Arc::new(|| Some(1)))
}

fn spec<'a>(owner: &'a str, url: &'a str) -> OpenSpec<'a> {
    OpenSpec {
        owner,
        workspace: "w",
        generation: Some(1),
        task_id: None,
        url: Some(url),
    }
}

async fn js(m: &Manager, owner: &str, id: &str, expr: &str) -> serde_json::Value {
    let t = Tgt::new(owner, Some(1), id);
    m.evaluate(&t, expr, Duration::from_secs(10), false)
        .await
        .unwrap_or_else(|e| panic!("{expr}: {e}"))["value"]
        .clone()
}

fn temp_root(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("cm-prof-live-{tag}-{}", std::process::id()));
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
        // A killed browser that nobody waited for is still listed, as a zombie (`Z`).
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .is_ok_and(|stat| !stat.rsplit(") ").next().is_some_and(|s| s.starts_with('Z')))
    }
}

fn private_entries(root: &Path) -> usize {
    std::fs::read_dir(root.join("profiles").join("private")).map_or(0, Iterator::count)
}

async fn set_marker(m: &Manager, owner: &str, id: &str, value: &str) {
    js(
        m,
        owner,
        id,
        &format!("(localStorage.setItem('k','{value}'), document.cookie='c={value}; max-age=86400; path=/', 'ok')"),
    )
    .await;
}

async fn marker(m: &Manager, owner: &str, id: &str) -> serde_json::Value {
    js(
        m,
        owner,
        id,
        "JSON.stringify({ls: localStorage.getItem('k'), cookie: document.cookie})",
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn private_profiles_are_isolated_and_vanish_with_the_session() {
    let Some(exe) = exe() else { return };
    let root = temp_root("private");
    let m = manager(&root, exe);
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let a = m.open(spec("o", &url)).await.expect("open a");
    let b = m.open(spec("o", &url)).await.expect("open b");
    assert_ne!(
        a.profile_id, b.profile_id,
        "each session has its own profile"
    );
    let (pa, pb) = (
        m.process_id("o", &a.id).unwrap(),
        m.process_id("o", &b.id).unwrap(),
    );
    set_marker(&m, "o", &a.id, "private-a").await;
    let seen = marker(&m, "o", &b.id).await;
    assert!(
        seen.as_str().unwrap().contains(r#""ls":null"#)
            && !seen.as_str().unwrap().contains("private-a"),
        "{seen}"
    );
    assert!(
        marker(&m, "o", &a.id)
            .await
            .as_str()
            .unwrap()
            .contains("private-a")
    );
    assert_eq!(private_entries(&root), 2);
    m.close("o", &a.id).await;
    m.close("o", &b.id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(private_entries(&root), 0, "private data removed on close");
    assert!(!alive(pa) && !alive(pb));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_persisted_profile_keeps_its_data_and_has_one_owner() {
    let Some(exe) = exe() else { return };
    let root = temp_root("persisted");
    let m = manager(&root, exe.clone());
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let rec = m.profiles().create_persisted("work", true).unwrap();
    let extras = OpenExtras {
        profile: ProfileChoice::Persisted(&rec.id),
        ..OpenExtras::default()
    };
    // No grant: the profile cannot be addressed, and the refusal does not reveal that it exists.
    let denied = m.open_with(spec("client", &url), extras).await.unwrap_err();
    assert!(
        matches!(denied, BrowserError::InvalidRequest(_)),
        "{denied}"
    );
    m.profiles().grant(&rec.id, "client").unwrap();

    let first = m
        .open_with(spec("client", &url), extras)
        .await
        .expect("open persisted");
    assert_eq!(first.profile_id.as_deref(), Some(rec.id.as_str()));
    let pid = m.process_id("client", &first.id).unwrap();
    // One live owner: another session of the same profile, and another window over the same root, are refused.
    let again = m.open_with(spec("client", &url), extras).await.unwrap_err();
    assert!(matches!(again, BrowserError::Capacity(_)), "{again}");
    let other_window = manager(&root, exe.clone());
    let cross = other_window
        .open_with(spec("client", &url), extras)
        .await
        .unwrap_err();
    assert!(matches!(cross, BrowserError::Capacity(_)), "{cross}");
    set_marker(&m, "client", &first.id, "kept").await;

    // Private data and persisted data never mix.
    let private = m.open(spec("client", &url)).await.expect("private");
    assert!(
        marker(&m, "client", &private.id)
            .await
            .as_str()
            .unwrap()
            .contains(r#""ls":null"#)
    );
    m.close("client", &private.id).await;

    // Restart: the data is still there.
    m.close("client", &first.id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!alive(pid));
    let second = m
        .open_with(spec("client", &url), extras)
        .await
        .expect("reopen");
    let seen = marker(&m, "client", &second.id).await;
    assert!(
        seen.as_str().unwrap().contains(r#""ls":"kept""#)
            && seen.as_str().unwrap().contains("c=kept"),
        "{seen}"
    );

    // Revoking the grant ends the live session.
    let pid2 = m.process_id("client", &second.id).unwrap();
    let (_, closed) = m.revoke_profile(&rec.id, "client").await.unwrap();
    assert_eq!(closed, vec![second.id.clone()]);
    assert_eq!(m.count(), 0);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!alive(pid2));
    assert!(m.open_with(spec("client", &url), extras).await.is_err());

    // Deleting needs the profile to be closed and removes the data.
    let dir = m.profiles().dir_of(&m.profiles().get(&rec.id).unwrap());
    assert!(dir.exists());
    m.delete_profile(&rec.id).unwrap();
    assert!(!dir.exists());
    let _ = std::fs::remove_dir_all(root);
}

/// Needs no browser: every refusal comes before one would start.
#[tokio::test]
async fn a_profile_an_earlier_version_signed_in_is_out_of_reach_and_stays_until_the_user_deletes_it()
 {
    let root = temp_root("former");
    let data = root.join("auth").join("managed-agents");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("cookies.sqlite"), b"x").unwrap();
    std::fs::create_dir_all(root.join("profiles")).unwrap();
    std::fs::write(
        root.join("profiles").join("index.json"),
        r#"{"version":1,"profiles":[{"id":"pm_old","kind":"managed-agent","label":"managed-agents","dir":"auth/managed-agents","headless":true,"allowModeOverride":false,"createdMs":1,"grants":["client"]}]}"#,
    )
    .unwrap();
    // Any existing file passes the installation check; it is never run.
    let m = manager(&root, std::env::current_exe().unwrap());
    let by_id = OpenExtras {
        profile: ProfileChoice::Persisted("pm_old"),
        ..OpenExtras::default()
    };
    // Even a grant in the stored record opens nothing.
    let refused = m
        .open_with(spec("client", "http://127.0.0.1:9/"), by_id)
        .await
        .unwrap_err();
    assert_eq!(refused.to_string(), "no such browser profile");
    assert!(m.profiles().grant("pm_old", "client").is_err());
    assert!(
        m.profiles()
            .list_for_principal("client")
            .unwrap()
            .is_empty()
    );
    // A gateway start and stop leave it alone.
    m.shutdown().await;
    let m = manager(&root, std::env::current_exe().unwrap());
    assert_eq!(m.profiles().list_all().unwrap().len(), 1);
    assert!(data.join("cookies.sqlite").exists());
    m.delete_profile("pm_old").unwrap();
    assert!(!data.exists());
    assert!(m.profiles().list_all().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn crashes_leave_no_private_data_and_keep_persisted_data() {
    let Some(exe) = exe() else { return };
    let root = temp_root("crash");
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let m = manager(&root, exe.clone());
    let rec = m.profiles().create_persisted("durable", true).unwrap();
    m.profiles().grant(&rec.id, "c").unwrap();
    let extras = OpenExtras {
        profile: ProfileChoice::Persisted(&rec.id),
        ..OpenExtras::default()
    };
    let durable = m.open_with(spec("c", &url), extras).await.expect("durable");
    set_marker(&m, "c", &durable.id, "survives").await;
    let private = m.open(spec("c", &url)).await.expect("private");
    let pid_private = m.process_id("c", &private.id).unwrap();

    // The browser of one session dies: the reaper removes the session and its private data.
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid_private.to_string(), "/T", "/F"])
        .output();
    #[cfg(not(windows))]
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &pid_private.to_string()])
        .output();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let reaped = m.reap_dead().await;
    assert_eq!(reaped, vec![private.id.clone()]);
    assert_eq!(private_entries(&root), 0);

    // Sessions nobody closes (the manager is gone): the browsers die with them, and so do the disposable files.
    let left = m.open(spec("c", &url)).await.expect("left behind");
    assert_eq!(private_entries(&root), 1);
    let pid_left = m.process_id("c", &left.id).unwrap();
    let pid_durable = m.process_id("c", &durable.id).unwrap();
    drop(m);
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(!alive(pid_left) && !alive(pid_durable));
    for _ in 0..50 {
        if private_entries(&root) == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(private_entries(&root), 0);
    // A gateway process that is killed cleans nothing up: its disposable profile stays on disk.
    let orphan = root.join("profiles").join("private").join("pt_orphan");
    std::fs::create_dir_all(&orphan).unwrap();
    // The next start sweeps it, keeps the durable profile and lets the durable profile be opened again.
    let m2 = manager(&root, exe);
    assert_eq!(private_entries(&root), 0, "swept at startup");
    let reopened = m2
        .open_with(spec("c", &url), extras)
        .await
        .expect("reopen durable");
    assert!(
        marker(&m2, "c", &reopened.id)
            .await
            .as_str()
            .unwrap()
            .contains("survives")
    );
    m2.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn window_mode_follows_the_profile_and_overrides_need_permission() {
    let Some(exe) = exe() else { return };
    let root = temp_root("mode");
    // A host that can show windows: only then do the modes differ.
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe);
    cfg.settings.headless = false;
    let m = Manager::new(cfg, Arc::new(|| Some(1)));
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let rec = m.profiles().create_persisted("modes", true).unwrap();
    m.profiles().grant(&rec.id, "c").unwrap();
    let ask = |headless| OpenExtras {
        profile: ProfileChoice::Persisted(&rec.id),
        headless,
        main_world: false,
    };
    // The profile default is headless; a per-session headed override is refused until the profile allows it.
    assert!(
        m.open_with(spec("c", &url), ask(Some(false)))
            .await
            .is_err()
    );
    let s = m
        .open_with(spec("c", &url), ask(None))
        .await
        .expect("default");
    assert_eq!(m.summaries()[0].headless, Some(true));
    // A mode change does not touch the running browser unless a restart is requested.
    let (_, closed) = m
        .set_profile_mode(&rec.id, Some(false), Some(true), false)
        .await
        .unwrap();
    assert!(closed.is_empty());
    assert_eq!(m.summaries()[0].headless, Some(true));
    let (_, closed) = m.set_profile_mode(&rec.id, None, None, true).await.unwrap();
    assert_eq!(closed, vec![s.id]);
    // Next launch: headed by the new default; an override back to headless is now allowed.
    let headed = m
        .open_with(spec("c", &url), ask(None))
        .await
        .expect("headed");
    assert_eq!(m.summaries()[0].headless, Some(false));
    m.close("c", &headed.id).await;
    let h = m
        .open_with(spec("c", &url), ask(Some(true)))
        .await
        .expect("override");
    assert_eq!(m.summaries()[0].headless, Some(true));
    m.close("c", &h.id).await;
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}
