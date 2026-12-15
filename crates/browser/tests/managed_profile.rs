//! A managed browser with ONE persistent profile directory: tabs of a single owner, attach instead of a second owner,
//! `profile_in_use` for a browser CodeMCP cannot reach, and tabs that close without closing the browser. Runs the
//! machine's own Chrome/Edge/Chromium headless against a throw-away directory (never a real profile); SKIPPED when none
//! is installed.
#![allow(missing_docs)]

use codemcp_browser::{
    AdapterId, BrowserError, Config, CurrentGeneration, ManagedBrowser, Manager, OpenSpec,
    detect_executable,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The tests serve their pages from loopback, which the default policy refuses: the flag is enabled here, explicitly.
fn open_cfg(root: std::path::PathBuf) -> Config {
    let mut c = Config::new(root);
    c.settings.allow_private_network = true;
    c
}

fn manager(tag: &str) -> Manager {
    let root = std::env::temp_dir().join(format!("cm-mp-root-{tag}-{}", std::process::id()));
    let current: CurrentGeneration = Arc::new(|| Some(1));
    Manager::new(open_cfg(root), current, None)
}

fn spec(owner: &str) -> OpenSpec<'_> {
    OpenSpec {
        owner,
        workspace: "ws1:test",
        generation: Some(1),
        window_id: "w1",
        adapter: AdapterId::External,
        provider: Some("chatgpt-web"),
        auth_profile: None,
        task_id: None,
        allowed_origins: None,
        url: None,
    }
}

fn choice(exe: &Path, dir: &Path) -> ManagedBrowser {
    ManagedBrowser {
        exe: Some(exe.to_path_buf()),
        user_data_dir: Some(dir.to_path_buf()),
        headless: true,
    }
}

fn profile_dir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("cm-mp-profile-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

fn endpoint(tag: &str) -> String {
    let root = std::env::temp_dir().join(format!("cm-mp-root-{tag}-{}", std::process::id()));
    std::fs::read_dir(root.join("endpoints"))
        .ok()
        .and_then(|mut d| d.next())
        .and_then(|e| std::fs::read_to_string(e.ok()?.path()).ok())
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn tabs_share_one_browser_a_second_manager_attaches_and_closing_a_tab_keeps_the_browser() {
    let Some(exe) = detect_executable(None) else {
        println!("SKIPPED: no Chrome/Edge/Chromium installed");
        return;
    };
    let dir = profile_dir("share");
    let (a, b) = (manager("share"), manager("share"));
    let browser = choice(&exe, &dir);
    let one = a
        .open_managed(spec("managed-agents"), &browser)
        .await
        .unwrap();
    let endpoint_after_first = endpoint("share");
    assert!(
        !endpoint_after_first.is_empty(),
        "the profile's browser published its endpoint"
    );
    let two = a
        .open_managed(spec("managed-agents"), &browser)
        .await
        .unwrap();
    assert_eq!(
        endpoint("share"),
        endpoint_after_first,
        "the second tab reused the browser"
    );
    // Another gateway process (a second manager) attaches to the owner of the profile instead of starting a competitor.
    let three = b
        .open_managed(spec("managed-agents"), &browser)
        .await
        .unwrap();
    assert_eq!(endpoint("share"), endpoint_after_first);
    assert_eq!(a.count() + b.count(), 3);

    // Closing a tab closes that tab only: the browser and the other tabs keep working.
    a.close("managed-agents", &one.id).await;
    assert!(a.is_alive(&two.id) && b.is_alive(&three.id));
    let again = a
        .open_managed(spec("managed-agents"), &browser)
        .await
        .unwrap();
    assert_eq!(
        endpoint("share"),
        endpoint_after_first,
        "still the same browser"
    );

    // The manager that only attached never stops the browser; the one that launched it does, at shutdown.
    b.shutdown().await;
    b.stop_shared().await;
    assert!(a.is_alive(&again.id));
    a.shutdown().await;
    a.stop_shared().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(dir.exists(), "the profile directory is never deleted");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_profile_held_by_a_browser_we_cannot_reach_is_profile_in_use_and_is_left_alone() {
    let Some(exe) = detect_executable(None) else {
        println!("SKIPPED: no Chrome/Edge/Chromium installed");
        return;
    };
    let dir = profile_dir("held");
    std::fs::create_dir_all(&dir).unwrap();
    // A browser started WITHOUT a debugging port, the way a person signs in.
    let mut held = std::process::Command::new(&exe)
        .arg(format!("--user-data-dir={}", dir.display()))
        .args(["--headless=new", "--no-first-run", "about:blank"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let lock = dir.join(if cfg!(windows) {
        "lockfile"
    } else {
        "SingletonLock"
    });
    for _ in 0..200 {
        if lock.exists() || std::fs::symlink_metadata(&lock).is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let m = manager("held");
    let e = m
        .open_managed(spec("managed-agents"), &choice(&exe, &dir))
        .await
        .unwrap_err();
    assert!(matches!(e, BrowserError::Unavailable(_)), "{e:?}");
    assert!(e.to_string().contains("profile_in_use"), "{e}");
    assert_eq!(m.count(), 0);
    assert!(
        held.try_wait().unwrap().is_none(),
        "the running browser was not touched"
    );
    let _ = held.kill();
    let _ = held.wait();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = std::fs::remove_dir_all(&dir);
}
