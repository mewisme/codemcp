//! The screencast of a real tab. Prints SKIPPED when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use base64::Engine as _;
use codemcp_camoufox::{Browser, LaunchOptions, ScreencastOptions};
use std::time::Duration;

fn options(headless: bool, name: &str) -> Option<(LaunchOptions, std::path::PathBuf)> {
    let exe = std::env::var_os("CODEMCP_CAMOUFOX_EXE")?;
    let dir = std::env::temp_dir().join(format!("codemcp-cf-{name}-{}", std::process::id()));
    Some((
        LaunchOptions {
            executable: exe.into(),
            profile_dir: dir.clone(),
            headless,
            args: vec![],
            env: Default::default(),
            prefs: vec![],
            persistent: false,
            ready_timeout: Duration::from_secs(30),
        },
        dir,
    ))
}

async fn run(headless: bool, name: &str) {
    let Some((opts, dir)) = options(headless, name) else {
        eprintln!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page().await.expect("page");
    page.goto(
        "data:text/html,<title>cast</title><body style='background:red'>hello</body>",
        Duration::from_secs(20),
    )
    .await
    .expect("goto");
    let opt = ScreencastOptions {
        width: 640,
        height: 480,
        quality: 60,
    };
    assert!(
        page.start_screencast(ScreencastOptions { width: 1, ..opt })
            .await
            .is_err(),
        "a size below the browser minimum is refused"
    );
    let mut cast = page.start_screencast(opt).await.expect("start");
    let first = tokio::time::timeout(Duration::from_secs(20), cast.next_frame())
        .await
        .expect("first frame in time")
        .expect("a frame");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(first.data.as_bytes())
        .expect("base64");
    assert_eq!(&bytes[..2], &[0xff, 0xd8], "a JPEG picture");
    assert!(first.width > 0 && first.width <= 640 && first.height > 0 && first.height <= 480);
    assert!(
        !format!("{first:?}").contains(&first.data[..16]),
        "the picture never reaches a debug print"
    );
    // The browser sends the next frame only after the previous one was acknowledged.
    cast.ack().await.expect("ack");
    page.evaluate("document.body.style.background='blue'; 1")
        .await
        .expect("repaint");
    let second = tokio::time::timeout(Duration::from_secs(20), cast.next_frame())
        .await
        .expect("a frame after the ack")
        .expect("a frame");
    assert!(!second.data.is_empty());
    cast.ack().await.expect("ack");
    cast.stop().await;
    // A new screencast can start once the first was stopped.
    let again = page.start_screencast(opt).await.expect("restart");
    again.stop().await;
    browser.close().await;
    assert!(!browser.is_running());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn headless_screencast_streams_acknowledged_jpeg_frames() {
    run(true, "cast-headless").await;
}

#[tokio::test]
async fn headed_screencast_streams_acknowledged_jpeg_frames() {
    run(false, "cast-headed").await;
}
