//! The web backend's readiness is checked on its own when it can be: an enabled backend whose account is signed in and
//! whose Camoufox is installed is probed in the background (gateway start, right after the account got verified, and
//! when a result gets old) without the owner pressing Check. A disabled backend, one without a verified account and one
//! without Camoufox are never probed. The page and the tab are the labelled test doubles of `managed_support`.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use common::temp_state_dir;
use managed_support::*;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// A state directory whose accounts file already holds a verified ChatGPT Web sign-in (as a previous run left it).
fn verified_dir(name: &'static str) -> std::path::PathBuf {
    let dir = temp_state_dir(name);
    let record = json!({"records": [{
        "provider": "chatgpt-web", "status": "connected_verified",
        "lastVerifiedAt": now_ms(), "verificationMethod": "in-context-ui", "updatedAt": now_ms(),
    }]});
    std::fs::write(dir.join("accounts.json"), record.to_string()).unwrap();
    dir
}

/// An installed Camoufox is a program that exists; nothing runs it here (the seam stands for the tab).
async fn install_camoufox(h: &Harness) {
    let exe = h.dir.join("camoufox.exe");
    std::fs::write(&exe, "").unwrap();
    let r = h
        .win
        .request(
            "browser.configure",
            json!({"camoufoxExecutable": exe.to_string_lossy()}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
}

async fn chatgpt(h: &Harness) -> Value {
    let st = h.ipc("managed.status", json!({})).await;
    st["backends"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == "chatgpt-web")
        .cloned()
        .unwrap()
}

fn item(b: &Value, id: &str) -> Value {
    b["readiness"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == id)
        .cloned()
        .unwrap_or_else(|| panic!("no item {id} in {b}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_verified_enabled_backend_is_probed_by_itself_and_turns_ready_without_check() {
    let seam = ScriptedSeam::new();
    let h = harness_in(
        verified_dir("autoprobe-on"),
        Opts::new("autoprobe-on", seam.seams(fast_policy())),
    )
    .await;
    install_camoufox(&h).await;
    until(
        || seam.preflights.load(Ordering::SeqCst) >= 1,
        "an automatic probe",
    )
    .await;
    let mut ready = Value::Null;
    for _ in 0..80 {
        let b = chatgpt(&h).await;
        if b["ready"] == true {
            ready = b;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ready["ready"], true, "{ready}");
    assert_eq!(item(&ready, "browser")["ok"], true);
    assert_ne!(item(&ready, "browser")["key"], "web.unchecked");
    assert!(ready["lastCheckedMs"].as_i64().is_some());
    let n = seam.preflights.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(
        seam.preflights.load(Ordering::SeqCst),
        n,
        "a fresh result is not probed again"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disabled_backend_a_missing_camoufox_or_an_unverified_account_start_no_probe() {
    // Disabled: everything else is in place.
    let seam = ScriptedSeam::new();
    let mut o = Opts::new("autoprobe-off", seam.seams(fast_policy()));
    o.configure = json!({"enabled": false});
    let h = harness_in(verified_dir("autoprobe-off"), o).await;
    install_camoufox(&h).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(seam.preflights.load(Ordering::SeqCst), 0);
    let b = chatgpt(&h).await;
    assert_eq!(b["ready"], false);
    assert_eq!(item(&b, "browser")["key"], "web.unchecked");
    h.shutdown().await;

    // Enabled and signed in, but no Camoufox: it says so and starts nothing.
    let seam = ScriptedSeam::new();
    let h = harness_in(
        verified_dir("autoprobe-nobrowser"),
        Opts::new("autoprobe-nobrowser", seam.seams(fast_policy())),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(seam.preflights.load(Ordering::SeqCst), 0);
    let b = chatgpt(&h).await;
    assert_eq!(item(&b, "browser")["key"], "web.browser_camoufox_missing");
    h.shutdown().await;

    // Enabled with Camoufox, but nobody signed in.
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new("autoprobe-nosignin", seam.seams(fast_policy()))).await;
    install_camoufox(&h).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(seam.preflights.load(Ordering::SeqCst), 0);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_probe_that_finds_the_page_not_ready_is_not_repeated_until_its_interval() {
    let seam = ScriptedSeam::new();
    *seam.report.lock().unwrap() = {
        let mut r = good_report();
        r.authenticated = false;
        r
    };
    let h = harness_in(
        verified_dir("autoprobe-failing"),
        Opts::new("autoprobe-failing", seam.seams(fast_policy())),
    )
    .await;
    install_camoufox(&h).await;
    until(
        || seam.preflights.load(Ordering::SeqCst) >= 1,
        "an automatic probe",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(6500)).await;
    assert_eq!(
        seam.preflights.load(Ordering::SeqCst),
        1,
        "a failed result waits for the interval, it is not probed again at once"
    );
    // Reading the status, as the page does, is not a reason to probe either.
    for _ in 0..5 {
        let _ = chatgpt(&h).await;
        tokio::time::sleep(Duration::from_millis(1100)).await;
    }
    assert_eq!(seam.preflights.load(Ordering::SeqCst), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settings_writes_do_not_make_the_background_probe_loop() {
    let seam = ScriptedSeam::new();
    *seam.report.lock().unwrap() = {
        let mut r = good_report();
        r.authenticated = false;
        r
    };
    let h = harness_in(
        verified_dir("autoprobe-writes"),
        Opts::new("autoprobe-writes", seam.seams(fast_policy())),
    )
    .await;
    install_camoufox(&h).await;
    until(
        || seam.preflights.load(Ordering::SeqCst) >= 1,
        "an automatic probe",
    )
    .await;
    for _ in 0..8 {
        let r = h
            .ipc(
                "managed.configure",
                json!({"backend": "chatgpt-web", "patch": {"maxAgents": 1}}),
            )
            .await;
        assert!(r.get("backends").is_some(), "{r}");
        tokio::time::sleep(Duration::from_millis(700)).await;
    }
    assert_eq!(
        seam.preflights.load(Ordering::SeqCst),
        1,
        "writes within the minimum gap start no further probe"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_settings_write_does_not_blank_a_ready_backend_until_the_next_probe() {
    let seam = ScriptedSeam::new();
    let h = harness_in(
        verified_dir("autoprobe-keep"),
        Opts::new("autoprobe-keep", seam.seams(fast_policy())),
    )
    .await;
    install_camoufox(&h).await;
    for _ in 0..100 {
        if chatgpt(&h).await["ready"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(chatgpt(&h).await["ready"], true);
    let r = h
        .ipc(
            "managed.configure",
            json!({"backend": "chatgpt-web", "patch": {"maxAgents": 1}}),
        )
        .await;
    assert!(r.get("backends").is_some(), "{r}");
    let b = chatgpt(&h).await;
    assert_eq!(
        b["ready"], true,
        "a write keeps what the last probe found: {b}"
    );
    assert_ne!(item(&b, "browser")["key"], "web.unchecked");
    h.shutdown().await;
}
