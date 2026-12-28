//! Behaviour of the page operations at their edges, on the real Camoufox browser. Prints SKIPPED when
//! `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_browser::{
    BrowserError, Config, Manager, OpenExtras, OpenSpec, Pick, SessionInfo, Tgt,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SELECT: &str = r#"<!doctype html><title>select</title>
<select id="one"><option value="x">First</option><option value="x">Second</option></select>
<select id="many" multiple><option value="x" selected>First</option><option value="y">Second</option><option value="x">Third</option></select>"#;

const FILES: &str = r#"<!doctype html><title>files</title>
<input type="file" id="hidden" style="display:none"><input type="file" id="shown">"#;

/// Answers each request with the page its path names.
async fn serve() -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                let body = match request.split(' ').nth(1) {
                    Some("/select") => SELECT,
                    Some("/files") => FILES,
                    _ => "<!doctype html><title>plain</title><p>plain</p>",
                };
                let _ = s
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    base
}

struct Env {
    m: Manager,
    base: String,
    root: PathBuf,
}

async fn env(tag: &str) -> Option<Env> {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return None;
    };
    let root = std::env::temp_dir().join(format!("cm-findings-{tag}-{}", std::process::id()));
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe.into());
    cfg.settings.headless = true;
    Some(Env {
        m: Manager::new(cfg, Arc::new(|| None)),
        base: serve().await,
        root,
    })
}

fn spec<'a>(url: Option<&'a str>) -> OpenSpec<'a> {
    OpenSpec {
        owner: "o",
        workspace: "w",
        generation: None,
        task_id: None,
        url,
    }
}

async fn open(e: &Env, path: &str) -> SessionInfo {
    let url = format!("{}{path}", e.base);
    e.m.open_with(spec(Some(&url)), OpenExtras::default())
        .await
        .expect("open")
}

fn tgt<'a>(id: &'a str, tab: Option<&'a str>) -> Tgt<'a> {
    Tgt {
        owner: "o",
        generation: None,
        session: id,
        tab,
    }
}

async fn done(e: Env) {
    e.m.shutdown().await;
    let _ = std::fs::remove_dir_all(e.root);
}

async fn value(e: &Env, t: &Tgt<'_>, script: &str) -> serde_json::Value {
    e.m.evaluate(t, script, Duration::from_secs(10), false)
        .await
        .unwrap()["value"]
        .clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn parallel_opens_stay_within_the_limit_and_close_says_whether_it_closed() {
    let Some(e) = env("limit").await else {
        return;
    };
    let (a, b, c, d) = tokio::join!(
        e.m.open(spec(None)),
        e.m.open(spec(None)),
        e.m.open(spec(None)),
        e.m.open(spec(None))
    );
    let all = [a, b, c, d];
    let opened: Vec<&SessionInfo> = all.iter().filter_map(|r| r.as_ref().ok()).collect();
    assert_eq!(opened.len(), 2, "the default limit of one caller");
    assert!(
        all.iter()
            .filter_map(|r| r.as_ref().err())
            .all(|e| matches!(e, BrowserError::Capacity(_)))
    );
    let id = opened[0].id.clone();
    assert!(!e.m.close("another", &id).await);
    assert!(!e.m.close("o", "br-unknown").await);
    assert!(e.m.close("o", &id).await);
    assert!(!e.m.close("o", &id).await);
    done(e).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_that_never_returns_is_uncertain_and_a_failed_init_script_is_forgotten() {
    let Some(e) = env("script").await else {
        return;
    };
    let s = open(&e, "/").await;
    let t = tgt(&s.id, None);
    let slow =
        e.m.evaluate(&t, "new Promise(() => {})", Duration::from_secs(2), false)
            .await
            .unwrap_err();
    assert!(matches!(slow, BrowserError::Uncertain(_)), "{slow}");

    // Given up after the script was sent and before the browser answered.
    assert!(
        tokio::time::timeout(Duration::ZERO, e.m.add_init_script(&t, "1", false))
            .await
            .is_err()
    );
    let added = e.m.add_init_script(&t, "2", false).await.unwrap();
    assert_eq!(added["scripts"], 1, "{added}");

    for refused in [
        e.m.add_init_script(&t, "mw:window.x = 1", false).await,
        e.m.evaluate(&t, "mw:document.title", Duration::from_secs(5), false)
            .await,
    ] {
        assert!(
            matches!(refused, Err(BrowserError::InvalidRequest(_))),
            "{refused:?}"
        );
    }
    done(e).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn options_that_share_a_value_are_chosen_by_position() {
    let Some(e) = env("select").await else {
        return;
    };
    let s = open(&e, "/select").await;
    let t = tgt(&s.id, None);
    for (id, label) in [("#one", "Second"), ("#many", "Third")] {
        e.m.select_option(&t, Pick::Selector(id), label)
            .await
            .unwrap();
    }
    assert_eq!(
        value(&e, &t, "document.getElementById('one').selectedIndex").await,
        1
    );
    assert_eq!(
        value(
            &e,
            &t,
            "Array.from(document.getElementById('many').selectedOptions, (o) => o.index).join()"
        )
        .await,
        "0,2"
    );
    done(e).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_character_is_not_typed_into_a_password_field_behind_a_frame_or_shadow_root() {
    let Some(e) = env("press").await else {
        return;
    };
    let other = serve().await;
    let s = open(&e, "/").await;
    let t = tgt(&s.id, None);
    let focus = [
        // A frame of the same origin.
        "(async () => { const f = document.body.appendChild(document.createElement('iframe')); f.srcdoc = '<input type=password>'; await new Promise((r) => f.onload = r); f.contentDocument.querySelector('input').focus(); return 1; })()".to_owned(),
        // An open shadow root.
        "(() => { const h = document.body.appendChild(document.createElement('div')); h.attachShadow({ mode: 'open' }).innerHTML = '<input type=password>'; h.shadowRoot.querySelector('input').focus(); return 1; })()".to_owned(),
        // A frame of another origin, which cannot be looked into.
        format!("(async () => {{ const f = document.body.appendChild(document.createElement('iframe')); f.src = '{other}/'; await new Promise((r) => f.onload = r); f.focus(); return 1; }})()"),
    ];
    for script in &focus {
        assert_eq!(value(&e, &t, script).await, 1);
        let refused = e.m.press(&t, "a").await.unwrap_err();
        assert!(
            matches!(refused, BrowserError::Refused(_)),
            "{script}: {refused}"
        );
    }
    e.m.press(&t, "Tab").await.expect("named keys still work");
    done(e).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_upload_by_selector_reaches_the_input_that_was_located() {
    let Some(e) = env("upload").await else {
        return;
    };
    let s = open(&e, "/files").await;
    let t = tgt(&s.id, None);
    std::fs::create_dir_all(&e.root).unwrap();
    let file = e.root.join("a.txt");
    std::fs::write(&file, "a").unwrap();
    let count = "[...document.querySelectorAll('input')].map((i) => i.files.length).join()";
    let files = std::slice::from_ref(&file);
    e.m.upload(
        &t,
        Some(Pick::Selector("input[type=file]")),
        files,
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(value(&e, &t, count).await, "0,1", "the visible one");
    e.m.upload(
        &t,
        Some(Pick::Selector("#hidden")),
        files,
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(value(&e, &t, count).await, "1,1");
    done(e).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_abandoned_storage_import_leaves_the_tabs_as_they_were() {
    let Some(e) = env("import").await else {
        return;
    };
    let s = open(&e, "/").await;
    let t = tgt(&s.id, None);
    e.m.new_tab(&t, None).await.unwrap();
    e.m.activate_tab(&tgt(&s.id, Some("t1"))).await.unwrap();
    // The page of this origin never arrives, and the caller stops waiting.
    let stuck = serve_never().await;
    let origins = [(stuck, vec![("k".to_owned(), "v".to_owned())])];
    assert!(
        tokio::time::timeout(
            Duration::from_secs(3),
            e.m.import_local_storage(&t, &origins)
        )
        .await
        .is_err()
    );
    let tabs = e.m.list_tabs(&t).await.unwrap();
    let left: Vec<(&str, bool)> = tabs["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| (x["tabId"].as_str().unwrap(), x["active"] == true))
        .collect();
    assert_eq!(left, [("t1", true), ("t2", false)]);
    done(e).await;
}

/// An origin that accepts a connection and never answers.
async fn serve_never() -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            held.push(s);
        }
    });
    origin
}
