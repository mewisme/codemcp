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
    page.key_event("keydown", "Enter", "Enter", 13, Some("\r"))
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
        let page = browser.new_default_page().await.expect("page");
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

/// Types `n` times into the input of a page the way the provider drivers do: focus the element by script, then insert text.
async fn drive(p: &codemcp_camoufox::Page, ch: &str, n: usize) {
    p.evaluate("document.getElementById('i').focus()")
        .await
        .expect("focus");
    tokio::time::sleep(Duration::from_millis(300)).await;
    for _ in 0..n {
        p.evaluate("document.getElementById('i').focus()")
            .await
            .expect("focus");
        p.insert_text(ch).await.expect("type");
    }
}

/// `(animation frames, timer ticks)` a page has counted so far.
async fn counters(p: &codemcp_camoufox::Page) -> (f64, f64) {
    let read = |name: &'static str| async move {
        p.evaluate(&format!("Number(document.documentElement.dataset.{name})"))
            .await
            .unwrap()
            .as_f64()
            .unwrap()
    };
    (read("raf").await, read("tick").await)
}

/// Two tabs of ONE window work at the same time: text input reaches the right tab whichever is on screen, and the tab that
/// is not on screen keeps running its timers (throttled by the browser, not stopped). It does not paint, so animation
/// frames stop there.
#[tokio::test]
async fn two_tabs_of_one_window_work_at_the_same_time() {
    let dir = std::env::temp_dir().join(format!("codemcp-cf-tabs-{}", std::process::id()));
    let Some(mut opts) = options(false, &dir) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    opts.persistent = true;
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = "data:text/html,<input id=i style='position:fixed;left:10px;top:10px;width:200px;height:30px'><script>var n=0,m=0;(function f(){document.documentElement.dataset.raf=++n;requestAnimationFrame(f)})();setInterval(()=>{document.documentElement.dataset.tick=++m},50)</script>";
    let a = browser.new_default_page().await.expect("first tab");
    let b = browser
        .new_tab_from(&a)
        .await
        .expect("second tab, same window");
    for p in [&a, &b] {
        p.goto(page, Duration::from_secs(20)).await.expect("goto");
    }
    const N: usize = 25;
    tokio::join!(drive(&a, "a", N), drive(&b, "b", N));
    for (p, ch) in [(&a, "a"), (&b, "b")] {
        let v = p
            .evaluate("document.getElementById('i').value")
            .await
            .unwrap();
        assert_eq!(v, ch.repeat(N), "every keystroke reached its own tab");
    }
    let (ra, rb) = (counters(&a).await, counters(&b).await);
    tokio::time::sleep(Duration::from_millis(2000)).await;
    let (sa, sb) = (counters(&a).await, counters(&b).await);
    assert!(sa.1 - ra.1 >= 1.0, "tab a keeps its timers: {ra:?} {sa:?}");
    assert!(sb.1 - rb.1 >= 1.0, "tab b keeps its timers: {rb:?} {sb:?}");
    let (shot_a, shot_b) = tokio::join!(a.screenshot(false), b.screenshot(false));
    assert_eq!(&shot_a.expect("shot a")[1..4], b"PNG");
    assert_eq!(&shot_b.expect("shot b")[1..4], b"PNG");
    browser.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}
