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
