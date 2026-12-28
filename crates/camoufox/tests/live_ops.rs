//! The page operations of the Camoufox runtime against a real browser and a local site. Prints SKIPPED when
//! `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_camoufox::keys::parse_key;
use codemcp_camoufox::{Browser, CamouConfig, LaunchOptions};
use serde_json::json;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn site() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let (ctype, body) = if path.starts_with("/two") {
                    ("text/html", "<title>two</title><p>second</p>".to_owned())
                } else if path.starts_with("/data.json") {
                    ("application/json", "{\"ok\":true}".to_owned())
                } else {
                    (
                        "text/html",
                        "<title>one</title><script>window.secret = 42; console.log('hello', 7); fetch('/data.json?token=abc'); addEventListener('load', () => { alert('hi'); });</script><input id=i><input id=f type=file><div id=box style='width:100px;height:100px;overflow:auto'><div style='height:2000px'>tall</div></div>".to_owned(),
                    )
                };
                let _ = s
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    port
}

fn options(dir: &std::path::Path, config: &CamouConfig) -> Option<LaunchOptions> {
    let exe = std::env::var_os("CODEMCP_CAMOUFOX_EXE")?;
    Some(LaunchOptions {
        executable: exe.into(),
        profile_dir: dir.to_path_buf(),
        headless: true,
        args: vec![],
        env: config.env(),
        prefs: vec![],
        persistent: false,
        ready_timeout: Duration::from_secs(30),
    })
}

fn dir(tag: &str) -> std::path::PathBuf {
    let p = std::env::temp_dir().join(format!("cm-cf-ops-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    p
}

#[tokio::test]
async fn the_page_world_is_isolated_unless_the_config_allows_the_main_world() {
    let d = dir("world");
    let Some(opts) = options(&d, &CamouConfig::new().allow_main_world(true)) else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let port = site().await;
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page().await.expect("page");
    page.goto(
        &format!("http://127.0.0.1:{port}/"),
        Duration::from_secs(20),
    )
    .await
    .expect("goto");
    // Default: the isolated world cannot see what page scripts defined, but shares the DOM.
    assert_eq!(
        page.evaluate("typeof window.secret").await.unwrap(),
        "undefined"
    );
    assert_eq!(page.evaluate("document.title").await.unwrap(), "one");
    // Opt-in: the page's own world.
    let v = page
        .evaluate_main_world("window.secret", Duration::from_secs(10))
        .await
        .expect("main world");
    assert_eq!(v, json!(42));
    let obj = page
        .evaluate_main_world("({a: [1, 2], b: 'x'})", Duration::from_secs(10))
        .await
        .expect("object");
    assert_eq!(obj, json!({"a": [1, 2], "b": "x"}));
    assert!(
        page.evaluate_main_world("throw new Error('boom')", Duration::from_secs(10))
            .await
            .is_err()
    );
    // An `mw:` init script runs in the page's world before the page's own scripts.
    page.set_init_scripts(&["mw:window.hooked = 'early'".to_owned()])
        .await
        .unwrap();
    page.goto(
        &format!("http://127.0.0.1:{port}/two"),
        Duration::from_secs(20),
    )
    .await
    .unwrap();
    assert_eq!(
        page.evaluate_main_world("window.hooked", Duration::from_secs(10))
            .await
            .unwrap(),
        json!("early")
    );
    browser.close().await;

    // Without the config the same call is refused with a clear reason.
    let d2 = dir("world2");
    let plain = options(&d2, &CamouConfig::new()).unwrap();
    let browser = Browser::launch(&plain).await.expect("launch plain");
    let page = browser.new_page().await.expect("page");
    page.goto(
        &format!("http://127.0.0.1:{port}/"),
        Duration::from_secs(20),
    )
    .await
    .unwrap();
    let err = page
        .evaluate_main_world("window.secret", Duration::from_secs(10))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("disabled") || err.contains("Main world"),
        "{err}"
    );
    browser.close().await;
    let _ = std::fs::remove_dir_all(d);
    let _ = std::fs::remove_dir_all(d2);
}

#[tokio::test]
async fn history_input_events_and_observation_rings_work() {
    let d = dir("ops");
    let Some(opts) = options(&d, &CamouConfig::new()) else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let port = site().await;
    let base = format!("http://127.0.0.1:{port}");
    let browser = Browser::launch(&opts).await.expect("launch");
    let page = browser.new_page().await.expect("page");
    let t = Duration::from_secs(20);
    page.goto(&format!("{base}/"), t).await.unwrap();
    // The alert fired by the page did not block it; it was answered and recorded.
    for _ in 0..40 {
        if page.observed(|o| !o.dialogs.is_empty()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(page.evaluate("document.title").await.unwrap(), "one");
    assert!(page.observed(|o| {
        o.dialogs
            .iter()
            .any(|x| x["type"] == "alert" && x["message"] == "hi")
    }));
    assert!(
        page.observed(|o| o
            .console
            .iter()
            .any(|x| x["text"].as_str().unwrap_or("").contains("hello 7"))),
        "console ring"
    );
    assert!(
        page.wait_network_idle(Duration::from_millis(300), Duration::from_secs(10))
            .await
    );
    let reqs = page.observed(|o| o.requests());
    let fetched = reqs
        .iter()
        .find(|r| r["url"].as_str().unwrap_or("").contains("/data.json"))
        .expect("fetch recorded");
    assert_eq!(fetched["status"], 200);

    // History.
    page.goto(&format!("{base}/two"), t).await.unwrap();
    assert_eq!(page.evaluate("document.title").await.unwrap(), "two");
    assert!(page.go_back(t).await.unwrap());
    assert_eq!(page.evaluate("document.title").await.unwrap(), "one");
    assert!(page.go_forward(t).await.unwrap());
    assert_eq!(page.evaluate("document.title").await.unwrap(), "two");
    assert!(!page.go_forward(t).await.unwrap(), "nothing ahead");
    page.reload(t).await.unwrap();
    assert_eq!(page.evaluate("document.title").await.unwrap(), "two");
    page.goto(&format!("{base}/"), t).await.unwrap();

    // Keys and text.
    page.evaluate("document.getElementById('i').focus()")
        .await
        .unwrap();
    page.press_key(&parse_key("a").unwrap()).await.unwrap();
    page.press_key(&parse_key("b").unwrap()).await.unwrap();
    assert_eq!(
        page.evaluate("document.getElementById('i').value")
            .await
            .unwrap(),
        "ab"
    );
    page.press_key(&parse_key("Backspace").unwrap())
        .await
        .unwrap();
    assert_eq!(
        page.evaluate("document.getElementById('i').value")
            .await
            .unwrap(),
        "a"
    );

    // Enter is a key press the page can act on, not a text the browser commits: it submits a form.
    page.evaluate("(() => { const f = document.createElement('form'); f.innerHTML = '<input id=q>'; document.body.append(f); globalThis.seen = []; for (const n of ['keydown', 'compositionstart', 'submit']) f.addEventListener(n, (e) => { seen.push(n === 'keydown' ? e.key : n); if (n === 'submit') e.preventDefault(); }); document.getElementById('q').focus(); })()")
        .await
        .unwrap();
    page.press_key(&parse_key("Enter").unwrap()).await.unwrap();
    assert_eq!(page.evaluate("seen.join()").await.unwrap(), "Enter,submit");

    // Wheel over a nested scroller.
    let r = page.evaluate("(() => { const r = document.getElementById('box').getBoundingClientRect(); return [r.left + 20, r.top + 20]; })()").await.unwrap();
    page.wheel(r[0].as_f64().unwrap(), r[1].as_f64().unwrap(), 0.0, 120.0)
        .await
        .unwrap();
    let mut top = 0.0;
    for _ in 0..30 {
        top = page
            .evaluate("document.getElementById('box').scrollTop")
            .await
            .unwrap()
            .as_f64()
            .unwrap();
        if top > 0.0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(top > 0.0, "the nested scroller moved");

    // Accessibility tree.
    let tree = page.ax_tree().await.unwrap();
    assert!(tree["role"].is_string(), "{tree}");

    // A file is attached without any dialog.
    let file = d.join("up.txt");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(&file, b"hello").unwrap();
    let (ctx, handle) = page
        .evaluate_handle("document.getElementById('f')")
        .await
        .unwrap();
    page.set_file_input_files(&handle, &[file.to_string_lossy().into_owned()])
        .await
        .unwrap();
    page.dispose_handle(&ctx, &handle).await;
    assert_eq!(
        page.evaluate("document.getElementById('f').files.length")
            .await
            .unwrap(),
        1
    );

    // Init scripts run before the next document exists (so they cannot touch the DOM), in the isolated world.
    page.set_init_scripts(&["globalThis.initRan = 'yes'".to_owned()])
        .await
        .unwrap();
    page.goto(&format!("{base}/two"), t).await.unwrap();
    assert_eq!(page.evaluate("globalThis.initRan").await.unwrap(), "yes");

    browser.close().await;
    let _ = std::fs::remove_dir_all(d);
}

#[tokio::test]
async fn cookies_set_by_domain_or_url_are_visible_to_the_page() {
    let d = dir("cookies");
    let Some(opts) = options(&d, &CamouConfig::new()) else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let port = site().await;
    let browser = Browser::launch(&opts).await.expect("launch");
    let ctx = browser.new_context().await.expect("context");
    let soon = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as f64
        + 3600.0;
    browser
        .set_cookies(
            Some(&ctx),
            vec![
                json!({"name": "by_url", "value": "1", "url": format!("http://127.0.0.1:{port}/")}),
                json!({"name": "by_domain", "value": "2", "domain": "127.0.0.1", "path": "/", "expires": soon}),
                json!({"name": "session", "value": "3", "domain": "127.0.0.1", "path": "/"}),
            ],
        )
        .await
        .expect("set cookies");
    let page = browser.new_page_in(Some(&ctx)).await.expect("page");
    page.goto(
        &format!("http://127.0.0.1:{port}/two"),
        Duration::from_secs(20),
    )
    .await
    .unwrap();
    let seen = page.evaluate("document.cookie").await.unwrap();
    let stored = browser.cookies(Some(&ctx)).await.unwrap();
    eprintln!("COOKIES {seen} / {stored:?}");
    assert!(seen.as_str().unwrap().contains("by_url=1"), "{seen}");
    assert!(seen.as_str().unwrap().contains("by_domain=2"), "{seen}");
    browser.close().await;
    let _ = std::fs::remove_dir_all(d);
}
