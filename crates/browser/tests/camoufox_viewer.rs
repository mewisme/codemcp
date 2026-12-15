//! The live view of a headless Camoufox session: frames, exclusive control, input mapping and the end of the stream.
//! Prints SKIPPED when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_browser::ScreencastOptions;
use codemcp_browser::{AdapterId, BrowserError, Config, Manager, OpenSpec, ViewerInput};
use std::path::PathBuf;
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
                let body = "<!doctype html><title>t</title><body style='margin:0'><button style='position:fixed;left:10px;top:10px;width:200px;height:80px' onclick='document.title=\"clicked\"'>go</button></body>";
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

const OPTS: ScreencastOptions = ScreencastOptions {
    width: 640,
    height: 480,
    quality: 60,
};

#[tokio::test]
async fn a_person_watches_and_controls_a_headless_session() {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE").map(PathBuf::from) else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let root = std::env::temp_dir().join(format!("cm-viewer-live-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe);
    cfg.settings.headless = true;
    let m = Manager::new(cfg, Arc::new(|| Some(1)), None);
    let url = format!("http://127.0.0.1:{}/", serve().await);
    let info = m
        .open(OpenSpec {
            owner: "agent",
            workspace: "w",
            generation: Some(1),
            window_id: "",
            adapter: AdapterId::Camoufox,
            provider: None,
            auth_profile: None,
            task_id: None,
            allowed_origins: None,
            url: Some(&url),
        })
        .await
        .expect("open");
    let id = info.id;
    let eval = |expr: &'static str| {
        let (m, id) = (m.clone(), id.clone());
        async move {
            m.evaluate_value("agent", Some(1), &id, expr, Duration::from_secs(10), 4096)
                .await
        }
    };

    let mut v = m.viewer_open(&id, None, "s1", OPTS).await.expect("viewer");
    let first = tokio::time::timeout(Duration::from_secs(20), v.next_frame())
        .await
        .expect("frame in time")
        .expect("frame");
    assert!(first.width > 0 && first.width <= 640 && first.height <= 480);
    v.ack().await;

    // Input needs control; a second viewer cannot take it while the first holds it.
    assert!(matches!(
        v.input(ViewerInput::Move { x: 5.0, y: 5.0 }).await,
        Err(BrowserError::Denied(_))
    ));
    v.take_control().expect("control");
    let mut other = m
        .viewer_open(&id, None, "s2", OPTS)
        .await
        .expect("second viewer");
    assert!(matches!(
        other.take_control(),
        Err(BrowserError::Capacity(_))
    ));
    other.stop().await;

    // The agent is refused while the person controls the browser.
    assert!(matches!(eval("1").await, Err(BrowserError::Denied(_))));

    // A click at the frame position of the button reaches the page at the viewport position (scaled by the frame).
    let scale = f64::from(first.width) / 1280.0;
    let (x, y) = (60.0 * scale, 40.0 * scale);
    v.input(ViewerInput::Move { x, y }).await.expect("move");
    v.input(ViewerInput::Down { x, y, button: 0 })
        .await
        .expect("down");
    v.input(ViewerInput::Up { x, y, button: 0 })
        .await
        .expect("up");
    v.release_control();
    assert_eq!(eval("document.title").await.expect("title"), "clicked");

    // Ending the session ends the stream.
    m.close("agent", &id).await;
    assert!(
        tokio::time::timeout(Duration::from_secs(10), v.ended())
            .await
            .is_ok(),
        "the stream learns the session closed"
    );
    assert!(v.next_frame().await.is_none());
    v.stop().await;
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}
