//! A session on the real Camoufox browser through the manager. Prints SKIPPED when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_browser::{AdapterId, Config, Manager, OpenSpec};
use std::sync::Arc;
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
                let body = "<!doctype html><title>t</title><input id=i><button onclick=\"document.title='clicked'\">go</button>";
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

#[tokio::test(flavor = "multi_thread")]
async fn open_snapshot_click_type_screenshot_close() {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let root = std::env::temp_dir().join(format!("cm-camoufox-{}", std::process::id()));
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe.into());
    cfg.settings.headless = true;
    let m = Manager::new(cfg, Arc::new(|| Some(1)), None);
    let port = serve().await;
    let url = format!("http://127.0.0.1:{port}/");
    let info = m
        .open(OpenSpec {
            owner: "o",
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
    let pid = m.process_id("o", &info.id).expect("pid");
    let snap = m.snapshot("o", Some(1), &info.id).await.expect("snapshot");
    let elements = snap["elements"].as_array().expect("elements");
    assert!(elements.len() >= 2, "{snap}");
    let button = elements
        .iter()
        .find(|e| e["role"] == "button" || e["tag"] == "button")
        .expect("button");
    let r = button["ref"].as_str().expect("ref").to_owned();
    m.click("o", Some(1), &info.id, &r).await.expect("click");
    let input = elements
        .iter()
        .find(|e| e["tag"] == "input" || e["role"] == "textbox")
        .expect("input");
    let after = m
        .type_text(
            "o",
            Some(1),
            &info.id,
            input["ref"].as_str().unwrap(),
            "hello",
            false,
        )
        .await
        .expect("type");
    assert_eq!(after.title, "clicked");
    let png = m.screenshot("o", Some(1), &info.id).await.expect("shot");
    assert!(png.len() > 100);
    m.close("o", &info.id).await;
    assert_eq!(m.count(), 0);
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(
        std::fs::read_dir(root.join("profiles").join("private")).map_or(0, Iterator::count),
        0,
        "profile removed"
    );
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .unwrap();
        assert!(
            !String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()),
            "browser {pid} still running"
        );
    }
    let _ = std::fs::remove_dir_all(root);
}
