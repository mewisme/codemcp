//! Discovery and probing of installed browsers. Real-browser cases print SKIPPED and pass when none is installed.
#![allow(missing_docs)]

use codemcp_browser::{AdapterId, Config, Manager, discover, is_system_location, probe_executable};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn root(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!("cm-discovery-{tag}-{}", std::process::id()))
}

/// A copy of the labelled fake browser under a name that selects its behaviour, in a user-writable location.
fn fake(tag: &str, kind: &str) -> PathBuf {
    let dir = root(tag);
    std::fs::create_dir_all(&dir).unwrap();
    let ext = if cfg!(windows) { ".exe" } else { "" };
    let to = dir.join(format!("fake-{kind}{ext}"));
    std::fs::copy(env!("CARGO_BIN_EXE_fake-browser"), &to).unwrap();
    to
}

fn leftovers(profile_root: &Path) -> usize {
    std::fs::read_dir(profile_root).map_or(0, Iterator::count)
}

#[test]
fn discovery_lists_unique_canonical_programs_and_starts_nothing() {
    let found = discover();
    let mut ids: Vec<&str> = found.iter().map(|c| c.id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), found.len(), "ids are unique");
    for c in &found {
        assert!(c.path.is_absolute() && c.path.is_file(), "{c:?}");
        assert_eq!(c.trust == "system", is_system_location(&c.path));
    }
    println!("discovered {} browser(s)", found.len());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_browser_passes_the_probe_and_leaves_nothing_behind() {
    let Some(c) = discover().into_iter().find(|c| c.trust == "system") else {
        println!("SKIPPED: no system-installed browser");
        return;
    };
    let pr = root("real");
    let out = probe_executable(&c.path, &pr, false, Duration::from_secs(25)).await;
    assert!(out.ok, "{out:?}");
    assert!(
        out.product.as_deref().is_some_and(|p| p.contains('/')),
        "{out:?}"
    );
    assert!(out.protocol_version.is_some());
    assert_eq!(leftovers(&pr), 0, "the throw-away profile was deleted");
    let _ = std::fs::remove_dir_all(pr);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_in_a_writable_location_is_not_run_without_consent() {
    let exe = fake("consent", "exit");
    let pr = root("consent-profiles");
    let out = probe_executable(&exe, &pr, false, Duration::from_secs(2)).await;
    assert!(!out.ok);
    assert!(
        out.reason.as_deref().unwrap().starts_with("needs consent"),
        "{out:?}"
    );
    assert!(!pr.exists(), "nothing was started or created");
    let _ = std::fs::remove_dir_all(exe.parent().unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn broken_browsers_fail_the_probe_with_a_reason_and_clean_up() {
    for (kind, expect) in [
        ("exit", "exited during startup"),
        ("hang", "did not become ready"),
        ("silent", "connecting to the browser"),
    ] {
        let exe = fake(&format!("bad-{kind}"), kind);
        let pr = root(&format!("bad-{kind}-profiles"));
        let out = probe_executable(&exe, &pr, true, Duration::from_secs(2)).await;
        assert!(!out.ok, "{kind}: {out:?}");
        let why = out.reason.clone().unwrap();
        assert!(why.contains(expect), "{kind}: {why}");
        assert!(!why.contains("fake-"), "no local path in the reason");
        assert_eq!(leftovers(&pr), 0, "{kind}: the profile was deleted");
        let _ = std::fs::remove_dir_all(exe.parent().unwrap());
        let _ = std::fs::remove_dir_all(pr);
    }
    let missing = probe_executable(
        Path::new("/definitely/not/here"),
        &root("missing"),
        true,
        Duration::from_secs(1),
    )
    .await;
    assert!(!missing.ok && missing.reason.as_deref() == Some("the program does not exist"));
    let dir = probe_executable(
        &std::env::temp_dir(),
        &root("dir"),
        true,
        Duration::from_secs(1),
    )
    .await;
    assert!(!dir.ok);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_selected_browser_status_follows_its_probe() {
    let exe = fake("status", "exit");
    let cur: codemcp_browser::CurrentGeneration = Arc::new(|| Some(1));
    let mut cfg = Config::new(root("status-profiles"));
    cfg.settings.allow_private_network = true;
    cfg.settings.backend = AdapterId::External;
    cfg.settings.external_enabled = true;
    cfg.settings.external_executable = Some(exe.clone());
    let m = Manager::new(cfg, cur, None);
    let s = m.external_status();
    assert_eq!(s.state, "available");
    assert!(
        s.reason.as_deref().unwrap().contains("not probed"),
        "selected but unproven is not claimed as working"
    );
    let refused = m.probe(&exe, false).await;
    assert!(!refused.ok);
    assert_eq!(
        m.external_status().state,
        "available",
        "a refusal for lack of consent is not a verdict"
    );
    let failed = m.probe(&exe, true).await;
    assert!(!failed.ok);
    assert_eq!(m.external_status().state, "unavailable");
    assert_eq!(
        m.external_status().capabilities.to_json()["availability"],
        "no"
    );
    let _ = std::fs::remove_dir_all(exe.parent().unwrap());
}
