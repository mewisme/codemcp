//! Live check against an installed Camoufox; set `CODEMCP_CAMOUFOX_EXE` to enable.
#![allow(missing_docs)]

use codemcp_camoufox::{Browser, LaunchOptions};
use std::time::Duration;

fn options(headless: bool, dir: &std::path::Path) -> Option<LaunchOptions> {
    let exe = std::env::var_os("CODEMCP_CAMOUFOX_EXE")?;
    Some(LaunchOptions {
        executable: exe.into(),
        profile_dir: dir.to_path_buf(),
        headless,
        args: vec![],
        env: Default::default(),
        prefs: vec![],
        persistent: false,
        ready_timeout: Duration::from_secs(30),
    })
}

#[tokio::test]
async fn launch_navigate_evaluate_screenshot_close() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-live-{}", std::process::id()));
    let Some(opts) = options(true, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page().await.expect("page");
    page.goto(
        "data:text/html,<title>hi</title><button id=b>x</button>",
        Duration::from_secs(20),
    )
    .await
    .expect("goto");
    assert_eq!(page.evaluate("document.title").await.unwrap(), "hi");
    let png = page.screenshot(false).await.expect("shot");
    assert_eq!(&png[1..4], b"PNG");
    let pid = browser.pid();
    browser.close().await;
    assert!(!browser.is_running(), "pid {pid} still running");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A runtime waits for its blocking reads before it is gone; those on the pipes of a browser nobody closed must end.
#[test]
fn the_end_of_the_runtime_ends_a_browser_nobody_closed() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-runtime-{}", std::process::id()));
    let Some(opts) = options(true, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let browser = rt.block_on(Browser::launch(&opts)).expect("launch");
        tx.send(browser).unwrap();
        drop(rt);
        drop(tx);
    });
    let browser = rx.recv_timeout(Duration::from_secs(60)).expect("launched");
    let ended = rx.recv_timeout(Duration::from_secs(20));
    assert_eq!(
        ended.err(),
        Some(std::sync::mpsc::RecvTimeoutError::Disconnected),
        "the runtime is still waiting"
    );
    assert!(!browser.is_running());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn headed_launch_works() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-headed-{}", std::process::id()));
    let Some(opts) = options(false, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let browser = Browser::launch(&opts).await.expect("launch headed");
    let page = browser.new_page().await.expect("page");
    page.goto(
        "data:text/html,<title>headed</title>",
        Duration::from_secs(20),
    )
    .await
    .expect("goto");
    assert_eq!(page.evaluate("document.title").await.unwrap(), "headed");
    browser.close().await;
    assert!(!browser.is_running());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn input_and_promises_work() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-input-{}", std::process::id()));
    let Some(opts) = options(true, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page().await.expect("page");
    let html = "data:text/html,<input id=i autofocus><button id=b onclick='document.title=String(7)' style='position:fixed;left:10px;top:10px;width:80px;height:30px'>go</button>";
    page.goto(html, Duration::from_secs(20))
        .await
        .expect("goto");
    page.click_at(40.0, 25.0).await.expect("click");
    let mut title = serde_json::Value::Null;
    for _ in 0..30 {
        title = page.evaluate("document.title").await.unwrap();
        if title == "7" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(title, "7");
    page.evaluate("document.getElementById('i').focus()")
        .await
        .unwrap();
    page.insert_text("abc").await.expect("insert");
    assert_eq!(
        page.evaluate("document.getElementById('i').value")
            .await
            .unwrap(),
        "abc"
    );
    page.key_event("keydown", "Enter", "Enter", 13, None)
        .await
        .expect("key");
    page.key_event("keyup", "Enter", "Enter", 13, None)
        .await
        .expect("key up");
    let promise = page
        .evaluate_raw(
            "new Promise(r => setTimeout(() => r('late'), 100))",
            Duration::from_secs(10),
        )
        .await
        .expect("promise");
    eprintln!("promise reply: {promise}");
    assert_eq!(
        promise.pointer("/result/value").and_then(|v| v.as_str()),
        Some("late")
    );
    browser.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn persistent_profile_works_headed_after_headless() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-mode-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for headless in [true, false] {
        let Some(mut opts) = options(headless, &dir) else {
            eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
            return;
        };
        opts.persistent = true;
        let browser = Browser::launch(&opts)
            .await
            .unwrap_or_else(|e| panic!("launch headless={headless}: {e}"));
        let page = browser.new_page_in(None).await.expect("page");
        page.goto(
            "data:text/html,<title>mode</title>",
            Duration::from_secs(20),
        )
        .await
        .unwrap_or_else(|e| panic!("goto headless={headless}: {e}"));
        assert_eq!(page.evaluate("document.title").await.unwrap(), "mode");
        browser.close().await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_fresh_headed_persistent_profile_keeps_running_through_its_first_start() {
    // A fresh profile started with a window makes the browser restart itself once and hand its pipes to the new
    // process; the browser must still count as running and answer.
    let dir = std::env::temp_dir().join(format!("codemcp-cf-fresh-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let Some(mut opts) = options(false, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    opts.persistent = true;
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page_in(None).await.expect("page");
    page.goto(
        "data:text/html,<title>fresh</title>",
        Duration::from_secs(60),
    )
    .await
    .expect("goto");
    assert_eq!(page.evaluate("document.title").await.unwrap(), "fresh");
    assert!(browser.is_running());
    browser.close().await;
    assert!(!browser.is_running());
    let _ = std::fs::remove_dir_all(&dir);
}
