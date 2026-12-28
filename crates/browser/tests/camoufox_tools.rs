//! The Camoufox tool operations through the manager against a real browser and a local site: tabs, snapshot
//! generations, input devices, page reading, scripts, storage and cancellation. Prints SKIPPED when
//! `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use codemcp_browser::{
    BrowserError, Config, Emulation, Manager, OpenExtras, OpenSpec, Pick, SessionInfo, Tgt,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5,
    254, 2, 254, 167, 53, 129, 132, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

const MAIN: &str = r#"<!doctype html><title>main</title>
<body style="margin:0">
<h1>Shop</h1>
<a href="/two">next page</a> <a href="mailto:a@b.test">mail</a>
<input id=name placeholder="Your name">
<input id=pw type=password>
<select id=pick><option value=a>Alpha</option><option value=b>Beta</option></select>
<button id=go onclick="document.title='clicked'">Go</button>
<input id=file type=file>
<table id=prices><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>Apple</td><td>$1.50</td></tr><tr><td>Pear</td><td>$2.25</td></tr><tr><td>Plum</td><td>$3</td></tr></tbody></table>
<table><tr><td>x</td></tr></table>
<span id=price>$12.50</span>
<img src="/pixel.png" alt="pixel">
<div id=box style="width:120px;height:80px;overflow:auto"><div style="height:1500px">tall</div></div>
<div id=pad style="width:300px;height:300px;background:#eee"
  onmousedown="window.log=(window.log||'')+'D'" onmouseup="window.log=(window.log||'')+'U'"
  onmousemove="window.log=(window.log||'')+'M';window.held=(window.held||'')+event.buttons">pad</div>
<div style="display:flex"><div id=card draggable=true style="width:100px;height:60px;background:#cde"
  ondragstart="event.dataTransfer.setData('text/plain','card')">card</div>
<div id=bin style="width:200px;height:60px;background:#dec" ondragover="event.preventDefault()"
  ondrop="event.preventDefault();this.textContent='got '+event.dataTransfer.getData('text/plain')">bin</div></div>
<div style="height:3000px">filler</div>
<script>window.pageVar = 'from-page'; localStorage.setItem('seed', 'main');</script>
</body>"#;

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
                if path.starts_with("/hang") && !path.starts_with("/hangpage") {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    return;
                }
                // Answers well after the pause a click gives a navigation to begin.
                if path.starts_with("/slow") && !path.starts_with("/slowlink") {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                }
                let (ctype, body): (&str, Vec<u8>) = if path.starts_with("/two")
                    || (path.starts_with("/slow") && !path.starts_with("/slowlink"))
                {
                    (
                        "text/html",
                        b"<title>two</title><p>second page</p><button>Only</button>".to_vec(),
                    )
                } else if path.starts_with("/slowlink") {
                    (
                        "text/html",
                        b"<title>slowlink</title><a href=\"/slow\">next</a>".to_vec(),
                    )
                } else if path.starts_with("/opener") {
                    (
                        "text/html",
                        b"<title>opener</title><a href=\"/two\" target=_blank>blank</a><button onclick=\"window.open('/closer')\">popup</button>".to_vec(),
                    )
                } else if path.starts_with("/closer") {
                    (
                        "text/html",
                        b"<title>closer</title><button onclick=\"window.close()\">bye</button>"
                            .to_vec(),
                    )
                } else if path.starts_with("/pixel.png") {
                    ("image/png", PNG.to_vec())
                } else if path.starts_with("/hangpage") {
                    (
                        "text/html",
                        b"<title>hang</title><script>fetch('/hang')</script>".to_vec(),
                    )
                } else if path.starts_with("/consent") {
                    ("text/html", b"<title>consent</title><div id=cookie-banner><button id=accept-cookies onclick=\"document.title='accepted';this.parentNode.remove()\">Accept all</button></div>".to_vec())
                } else if path.starts_with("/dl") {
                    ("application/octet-stream", b"payload".to_vec())
                } else if path.starts_with("/alert") {
                    ("text/html", b"<title>alert</title><button onclick=\"alert('careful');document.title='after-alert'\">warn</button>".to_vec())
                } else {
                    ("text/html", MAIN.as_bytes().to_vec())
                };
                // Leads to the same server under another name: another origin.
                if path == "/" && req.contains("Host: localhost") {
                    let to = req
                        .lines()
                        .find_map(|l| l.strip_prefix("Host: localhost"))
                        .unwrap_or_default();
                    let _ = s
                        .write_all(
                            format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1{to}/two\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
                        )
                        .await;
                    return;
                }
                let extra = if path.starts_with("/dl") {
                    "Content-Disposition: attachment; filename=\"x.bin\"\r\n"
                } else {
                    ""
                };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    port
}

struct Env {
    m: Manager,
    base: String,
    root: PathBuf,
}

async fn env(tag: &str, max: usize) -> Option<Env> {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return None;
    };
    let root = std::env::temp_dir().join(format!("cm-tools-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let mut cfg = Config::new(root.clone());
    cfg.settings.allow_private_network = true;
    cfg.settings.camoufox_executable = Some(exe.into());
    cfg.settings.headless = true;
    cfg.max_sessions = max;
    cfg.max_per_owner = max;
    let m = Manager::new(cfg, Arc::new(|| Some(1)));
    let base = format!("http://127.0.0.1:{}", site().await);
    Some(Env { m, base, root })
}

async fn open(e: &Env, path: &str, main_world: bool) -> SessionInfo {
    let url = format!("{}{path}", e.base);
    e.m.open_with(
        OpenSpec {
            owner: "o",
            workspace: "w",
            generation: Some(1),
            task_id: None,
            url: Some(&url),
        },
        OpenExtras {
            main_world,
            ..OpenExtras::default()
        },
    )
    .await
    .expect("open")
}

fn tgt<'a>(id: &'a str, tab: Option<&'a str>) -> Tgt<'a> {
    Tgt::new("o", Some(1), id).tab(tab)
}

fn find(snap: &Value, f: impl Fn(&Value) -> bool) -> &str {
    snap["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| f(e))
        .and_then(|e| e["ref"].as_str())
        .unwrap_or_else(|| panic!("element not found in {snap}"))
}

fn msg(e: BrowserError) -> String {
    e.to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn click_reports_the_page_a_slow_link_leads_to() {
    let Some(e) = env("slow-click", 1).await else {
        return;
    };
    let s = open(&e, "/slowlink", false).await;
    let snap = e.m.snapshot_in(&tgt(&s.id, None), 0, false).await.unwrap();
    let link = find(&snap, |x| x["tag"] == "a").to_owned();
    let after = e.m.click("o", Some(1), &s.id, &link).await.unwrap();
    assert_eq!(after.title, "two");
    e.m.close("o", &s.id).await;
    let _ = std::fs::remove_dir_all(&e.root);
}

#[tokio::test(flavor = "multi_thread")]
async fn tabs_and_snapshot_generations() {
    let Some(e) = env("tabs", 2).await else {
        return;
    };
    let s = open(&e, "/", false).await;
    let id = s.id.clone();
    let snap1 = e.m.snapshot_in(&tgt(&id, None), 0, true).await.unwrap();
    assert_eq!(snap1["tabId"], "t1");
    let go = find(&snap1, |x| x["name"] == "Go").to_owned();
    assert!(
        snap1["tables"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "prices")
    );
    assert!(
        snap1["tables"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "table-1")
    );
    assert!(
        snap1["elements"][0]["box"]["width"].is_number(),
        "annotated boxes"
    );

    // A second tab shares the window and becomes the active one.
    let t2 =
        e.m.new_tab(&tgt(&id, None), Some(&format!("{}/two", e.base)))
            .await
            .unwrap();
    assert_eq!(t2["tabId"], "t2");
    assert_eq!(t2["title"], "two");
    let listed = e.m.list_tabs(&tgt(&id, None)).await.unwrap();
    let tabs = listed["tabs"].as_array().unwrap();
    assert_eq!(tabs.len(), 2);
    assert!(
        tabs.iter()
            .any(|t| t["tabId"] == "t2" && t["active"] == true && t["title"] == "two")
    );
    // A snapshot of the second tab does not invalidate the first tab's references.
    let snap2 = e.m.snapshot_in(&tgt(&id, None), 0, false).await.unwrap();
    assert_eq!(snap2["tabId"], "t2");
    e.m.click_in(&tgt(&id, Some("t1")), Pick::Ref(&go), None, None)
        .await
        .unwrap();
    assert_eq!(
        e.m.evaluate(
            &tgt(&id, Some("t1")),
            "document.title",
            Duration::from_secs(10),
            false
        )
        .await
        .unwrap()["value"],
        "clicked"
    );

    // A navigation or a newer snapshot makes the old references fail, with a reason that says what to do.
    let again =
        e.m.snapshot_in(&tgt(&id, Some("t1")), 0, false)
            .await
            .unwrap();
    let err =
        e.m.click_in(&tgt(&id, Some("t1")), Pick::Ref(&go), None, None)
            .await
            .unwrap_err();
    assert!(matches!(err, BrowserError::InvalidRequest(_)), "{err}");
    assert!(msg(err).contains("snapshot"));
    let fresh = find(&again, |x| x["name"] == "Go").to_owned();
    assert_ne!(fresh, go, "reference numbers continue across snapshots");
    e.m.navigate_in(&tgt(&id, Some("t1")), &format!("{}/two", e.base))
        .await
        .unwrap();
    let err = msg(e
        .m
        .click_in(&tgt(&id, Some("t1")), Pick::Ref(&fresh), None, None)
        .await
        .unwrap_err());
    assert!(err.contains("snapshot"), "{err}");
    // A ref nobody ever handed out, and a tab that does not exist.
    assert!(
        e.m.click_in(&tgt(&id, Some("t1")), Pick::Ref("e999999"), None, None)
            .await
            .is_err()
    );
    assert!(
        msg(e
            .m
            .snapshot_in(&tgt(&id, Some("t9")), 0, false)
            .await
            .unwrap_err())
        .contains("no such tab")
    );

    // Activation, closing, and the last tab.
    let info = e.m.activate_tab(&tgt(&id, Some("t1"))).await.unwrap();
    assert_eq!(info.tab_id, "t1");
    e.m.close_tab(&tgt(&id, Some("t2"))).await.unwrap();
    assert_eq!(
        e.m.list_tabs(&tgt(&id, None)).await.unwrap()["tabs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(msg(e.m.close_tab(&tgt(&id, Some("t1"))).await.unwrap_err()).contains("last tab"));
    assert_eq!(e.m.summaries()[0].tab_ids, vec!["t1".to_owned()]);
    e.m.close("o", &id).await;
    let _ = std::fs::remove_dir_all(e.root);
}

#[tokio::test(flavor = "multi_thread")]
async fn input_reading_and_script_tools() {
    let Some(e) = env("tools", 2).await else {
        return;
    };
    let s = open(&e, "/", true).await;
    let id = s.id.clone();
    let t = tgt(&id, None);
    let snap = e.m.snapshot_in(&t, 0, false).await.unwrap();

    // Typing by selector; the password guard also holds for selectors.
    e.m.type_in(&t, Pick::Selector("#name"), "Ada", false)
        .await
        .unwrap();
    assert_eq!(
        e.m.evaluate(
            &t,
            "document.getElementById('name').value",
            Duration::from_secs(10),
            false
        )
        .await
        .unwrap()["value"],
        "Ada"
    );
    let pw = find(&snap, |x| x["type"] == "password").to_owned();
    assert!(matches!(
        e.m.type_in(&t, Pick::Ref(&pw), "x", false)
            .await
            .unwrap_err(),
        BrowserError::Refused(_)
    ));
    assert!(matches!(
        e.m.type_in(&t, Pick::Selector("#pw"), "x", false)
            .await
            .unwrap_err(),
        BrowserError::Refused(_)
    ));

    // Click by selector, by coordinates, with an expectation that holds and one that does not.
    let name = find(&snap, |x| x["name"] == "Go").to_owned();
    let bad =
        e.m.click_in(&t, Pick::Ref(&name), Some("link"), None)
            .await
            .unwrap_err();
    assert!(msg(bad).contains("role"));
    assert!(
        e.m.click_in(&t, Pick::Ref(&name), Some("button"), Some("Go"))
            .await
            .is_ok()
    );
    assert!(
        e.m.click_in(&t, Pick::Ref(&name), None, Some("Stop"))
            .await
            .is_err()
    );
    assert!(
        e.m.click_in(&t, Pick::Selector("#nothing-here"), None, None)
            .await
            .is_err()
    );
    assert!(
        e.m.click_in(&t, Pick::Selector("["), None, None)
            .await
            .is_err()
    );
    assert!(
        e.m.click_in(&t, Pick::Point(5.0, 5.0), Some("button"), None)
            .await
            .is_err()
    );

    // Select, keys, scroll, wheel, drag, viewport.
    let pick = find(&snap, |x| x["tag"] == "select");
    // The snapshot above is stale after the typing/click snapshot-free steps? No: only a new snapshot invalidates.
    let r =
        e.m.select_option(&t, Pick::Ref(pick), "Beta")
            .await
            .unwrap();
    assert_eq!(r["value"], "b");
    assert!(
        e.m.select_option(&t, Pick::Selector("#pick"), "Gamma")
            .await
            .is_err()
    );
    e.m.press(&t, "Tab").await.unwrap();
    assert!(e.m.press(&t, "Nonsense").await.is_err());
    let sc = e.m.scroll(&t, "down", 600).await.unwrap();
    assert_eq!(sc["y"], 600);
    assert!(e.m.scroll(&t, "sideways", 1).await.is_err());
    e.m.scroll(&t, "up", 10_000).await.unwrap();
    e.m.mouse_wheel(&t, Pick::Selector("#box"), 0.0, 200.0)
        .await
        .unwrap();
    let mut top = 0.0;
    for _ in 0..40 {
        top =
            e.m.evaluate(
                &t,
                "document.getElementById('box').scrollTop",
                Duration::from_secs(10),
                false,
            )
            .await
            .unwrap()["value"]
                .as_f64()
                .unwrap();
        if top > 0.0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(top > 0.0, "the nested scroll area moved");
    let pad = e.m.evaluate(&t, "(() => { const r = document.getElementById('pad').getBoundingClientRect(); return [r.left, r.top]; })()", Duration::from_secs(10), false).await.unwrap()["value"].clone();
    let (px, py) = (
        pad[0].as_f64().unwrap() + 20.0,
        pad[1].as_f64().unwrap() + 20.0,
    );
    e.m.drag(&t, (px, py), (px + 100.0, py + 40.0), 5, "left")
        .await
        .unwrap();
    let log =
        e.m.evaluate(&t, "window.log || ''", Duration::from_secs(10), false)
            .await
            .unwrap();
    // The page's own variable is invisible from the isolated world; the DOM events happened in the page.
    let logged =
        e.m.evaluate(&t, "window.log", Duration::from_secs(10), true)
            .await
            .unwrap()["value"]
            .as_str()
            .unwrap()
            .to_owned();
    assert!(
        logged.starts_with('M') && logged.contains('D') && logged.ends_with('U'),
        "{logged} / {log}"
    );
    // One move to the start with nothing pressed, then every move of the drag with the left button down.
    let held =
        e.m.evaluate(&t, "window.held", Duration::from_secs(10), true)
            .await
            .unwrap()["value"]
            .as_str()
            .unwrap()
            .to_owned();
    assert!(
        held.starts_with('0') && held.len() > 1 && held[1..].chars().all(|c| c == '1'),
        "{held}"
    );
    // HTML drag and drop: the target gets the drop.
    let at = e.m.evaluate(&t, "document.getElementById('card').scrollIntoView(), ['card', 'bin'].flatMap((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [r.left + 30, r.top + 30]; })", Duration::from_secs(10), false).await.unwrap()["value"].clone();
    let n = |i: usize| at[i].as_f64().unwrap();
    e.m.drag(&t, (n(0), n(1)), (n(2), n(3)), 8, "left")
        .await
        .unwrap();
    assert_eq!(
        e.m.evaluate(
            &t,
            "document.getElementById('bin').textContent",
            Duration::from_secs(10),
            false
        )
        .await
        .unwrap()["value"],
        "got card"
    );
    assert!(
        e.m.drag(&t, (0.0, 0.0), (1.0, 1.0), 0, "left")
            .await
            .is_err()
    );
    e.m.set_viewport(&t, 640, 480).await.unwrap();
    assert_eq!(
        e.m.evaluate(&t, "innerWidth", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        640
    );
    assert!(e.m.set_viewport(&t, 10, 10).await.is_err());

    // Scripts: isolated by default, the main world only when the session was opened with it.
    assert_eq!(
        e.m.evaluate(&t, "typeof pageVar", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        "undefined"
    );
    let mw =
        e.m.evaluate(&t, "pageVar", Duration::from_secs(10), true)
            .await
            .unwrap();
    assert_eq!(
        (mw["value"].as_str(), mw["world"].as_str()),
        (Some("from-page"), Some("main"))
    );
    assert!(
        e.m.evaluate(
            &t,
            "throw new Error('nope')",
            Duration::from_secs(10),
            false
        )
        .await
        .is_err()
    );
    assert!(
        e.m.evaluate(&t, "'x'.repeat(400000)", Duration::from_secs(10), false)
            .await
            .is_err(),
        "bounded result"
    );
    e.m.add_init_script(&t, "globalThis.fromInit = 7", false)
        .await
        .unwrap();
    e.m.navigate_in(&t, &format!("{}/two", e.base))
        .await
        .unwrap();
    assert_eq!(
        e.m.evaluate(&t, "globalThis.fromInit", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        7
    );

    // History.
    let back = e.m.back(&t).await.unwrap();
    assert_eq!(back["moved"], true);
    assert_eq!(back["title"], "main", "the page we left is loaded again");
    assert_eq!(e.m.forward(&t).await.unwrap()["moved"], true);
    assert_eq!(e.m.forward(&t).await.unwrap()["moved"], false);
    assert_eq!(e.m.refresh(&t).await.unwrap()["title"], "two");
    e.m.navigate_in(&t, &format!("{}/", e.base)).await.unwrap();

    // Reading tools.
    let links = e.m.links(&t, 50, 0).await.unwrap();
    assert!(
        links["links"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["href"].as_str().unwrap().ends_with("/two"))
    );
    assert_eq!(
        e.m.links(&t, 1, 1).await.unwrap()["links"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let imgs = e.m.images(&t, 8, true, 100_000).await.unwrap();
    let img = &imgs["images"][0];
    assert_eq!(img["mimeType"], "image/png");
    assert!(img["data"].as_str().unwrap().len() > 20, "{imgs}");
    let too_small = e.m.images(&t, 8, true, 10).await.unwrap();
    assert_eq!(too_small["images"][0]["dataSkipped"], "max_bytes_exceeded");
    let rows = e.m.table_rows(&t, "prices", 1, 2).await.unwrap();
    assert_eq!(rows["total"], 4);
    assert_eq!(rows["rows"].as_array().unwrap().len(), 2);
    assert_eq!(rows["rows"][0][0], "Apple");
    assert_eq!(rows["hasMore"], true);
    assert!(e.m.table_rows(&t, "table-9", 0, 5).await.is_err());
    let act = e.m.actionables(&t, 3).await.unwrap();
    assert_eq!(act["elements"].as_array().unwrap().len(), 3);
    assert_eq!(act["moreElements"], true);
    let ax = e.m.ax_tree(&t).await.unwrap();
    assert!(ax["tree"]["role"].is_string());

    // Extraction by x-ref with type conversion.
    let snap = e.m.snapshot_in(&t, 0, false).await.unwrap();
    let hdr = find(&snap, |x| x["name"] == "Go").to_owned();
    let schema = json!({"type": "object", "required": ["go"], "properties": {"go": {"type": "string", "x-ref": hdr}, "missing": {"type": "number"}}});
    let got = e.m.extract(&t, &schema).await.unwrap();
    assert_eq!(got["data"], json!({"go": "Go", "missing": null}));
    let strict = json!({"type": "object", "required": ["n"], "properties": {"n": {"type": "integer", "x-ref": hdr}}});
    assert!(
        e.m.extract(&t, &strict).await.is_err(),
        "Go is not an integer"
    );
    assert!(e.m.extract(&t, &json!({"type": "array"})).await.is_err());

    // Wait and consent.
    e.m.navigate_in(&t, &format!("{}/consent", e.base))
        .await
        .unwrap();
    let w =
        e.m.wait_settled(&t, Duration::from_secs(10), true, true)
            .await
            .unwrap();
    assert_eq!(w["dismissedConsent"], "Accept all");
    assert_eq!(w["networkIdle"], true);
    assert_eq!(
        e.m.evaluate(&t, "document.title", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        "accepted"
    );

    // Dialogs never block the page; the log says what happened.
    e.m.navigate_in(&t, &format!("{}/alert", e.base))
        .await
        .unwrap();
    let snap = e.m.snapshot_in(&t, 0, false).await.unwrap();
    let warn = find(&snap, |x| x["name"] == "warn").to_owned();
    e.m.click_in(&t, Pick::Ref(&warn), None, None)
        .await
        .unwrap();
    assert_eq!(
        e.m.evaluate(&t, "document.title", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        "after-alert"
    );
    let log = e.m.console(&t, 50).await.unwrap();
    assert!(
        log["log"]["dialogs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["message"] == "careful")
    );
    let net = e.m.network(&t, 50, false).await.unwrap();
    assert!(
        net["requests"].as_array().unwrap().iter().any(|r| r["url"]
            .as_str()
            .unwrap()
            .ends_with("/alert")
            && r["status"] == 200)
    );

    // Emulation: colour scheme, time zone and locale are what the page sees after a reload.
    assert!(
        e.m.emulate(
            &t,
            &Emulation {
                timezone: Some("../etc".into()),
                ..Emulation::default()
            }
        )
        .await
        .is_err(),
        "a time zone is a plain identifier"
    );
    let em =
        e.m.emulate(
            &t,
            &Emulation {
                color_scheme: Some("dark".into()),
                timezone: Some("Asia/Tokyo".into()),
                locale: Some("fr-FR".into()),
                ..Emulation::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(em["applied"].as_array().unwrap().len(), 3, "{em}");
    e.m.refresh(&t).await.unwrap();
    let sees = |expr: &'static str| {
        let (m, id) = (e.m.clone(), id.clone());
        async move {
            m.evaluate(
                &Tgt::new("o", Some(1), &id),
                expr,
                Duration::from_secs(10),
                false,
            )
            .await
            .unwrap()["value"]
                .clone()
        }
    };
    assert_eq!(
        sees("matchMedia('(prefers-color-scheme: dark)').matches").await,
        true
    );
    assert_eq!(
        sees("Intl.DateTimeFormat().resolvedOptions().timeZone").await,
        "Asia/Tokyo"
    );
    assert_eq!(sees("navigator.language").await, "fr-FR");

    // HAR: requests without query strings, cookies or credential headers.
    let har = e.m.har(&t).await.unwrap();
    let entries = har["log"]["entries"].as_array().unwrap();
    assert!(
        entries.iter().any(|x| x["request"]["url"]
            .as_str()
            .unwrap_or("")
            .ends_with("/alert")
            && x["response"]["status"] == 200),
        "{har}"
    );
    let dump = har.to_string();
    assert!(
        !dump.contains("\"cookie\"")
            && !dump.contains("set-cookie")
            && !dump.contains("authorization"),
        "no credential header in a HAR"
    );

    // A download is blocked and reported: nothing lands on disk.
    let _ = e.m.navigate_in(&t, &format!("{}/dl", e.base)).await;
    let mut state = Value::Null;
    for _ in 0..40 {
        let d = e.m.downloads(&t).await.unwrap();
        if let Some(x) = d["downloads"].as_array().and_then(|a| a.first())
            && x["state"] != "started"
        {
            state = x.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(state["name"], "x.bin", "{state}");
    assert_eq!(
        state["state"], "failed",
        "a blocked download is reported as not completed"
    );
    let _ = e.m.navigate_in(&t, &format!("{}/two", e.base)).await;

    // A session without main-world access refuses it, and keeps working.
    e.m.close("o", &id).await;
    let plain = open(&e, "/", false).await;
    let denied =
        e.m.evaluate(
            &tgt(&plain.id, None),
            "pageVar",
            Duration::from_secs(10),
            true,
        )
        .await
        .unwrap_err();
    assert!(matches!(denied, BrowserError::Denied(_)), "{denied}");
    assert!(matches!(
        e.m.add_init_script(&tgt(&plain.id, None), "1", true)
            .await
            .unwrap_err(),
        BrowserError::Denied(_)
    ));
    e.m.close("o", &plain.id).await;
    let _ = std::fs::remove_dir_all(e.root);
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_the_site_opens_are_tabs_of_the_session() {
    let Some(e) = env("popups", 1).await else {
        return;
    };
    let s = open(&e, "/opener", false).await;
    let t = tgt(&s.id, None);
    let ids = |v: &Value| -> Vec<String> {
        v["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["tabId"].as_str().unwrap().to_owned())
            .collect()
    };
    let click = async |tab: Option<&str>, name: &str| {
        let t = tgt(&s.id, tab);
        let snap = e.m.snapshot_in(&t, 0, false).await.unwrap();
        let r = find(&snap, |x| x["name"] == name).to_owned();
        e.m.click_in(&t, Pick::Ref(&r), None, None).await.unwrap()
    };

    // A link with a target: the click names the new tab and stays on its own page.
    let after = click(None, "blank").await;
    assert_eq!(after.opened_tabs, ["t2"]);
    assert_eq!(
        (after.tab_id.as_str(), after.title.as_str()),
        ("t1", "opener")
    );
    assert_eq!(ids(&e.m.list_tabs(&t).await.unwrap()), ["t1", "t2"]);
    let snap =
        e.m.snapshot_in(&tgt(&s.id, Some("t2")), 0, false)
            .await
            .unwrap();
    assert_eq!(snap["title"], "two");
    e.m.close_tab(&tgt(&s.id, Some("t2"))).await.unwrap();

    // A sign-in style window that closes itself: the click in it ends on the page that is left.
    assert_eq!(click(Some("t1"), "popup").await.opened_tabs, ["t3"]);
    let back = click(Some("t3"), "bye").await;
    assert_eq!(
        (back.tab_id.as_str(), back.title.as_str()),
        ("t1", "opener")
    );
    assert_eq!(ids(&e.m.list_tabs(&t).await.unwrap()), ["t1"]);

    // More pages than a session may have tabs: the one too many is closed and counted.
    for _ in 1..codemcp_browser::MAX_TABS {
        let one = click(None, "blank").await;
        assert_eq!((one.opened_tabs.len(), one.refused_tabs), (1, 0));
    }
    let extra = click(None, "blank").await;
    assert_eq!((extra.opened_tabs.len(), extra.refused_tabs), (0, 1));
    assert_eq!(e.m.summaries()[0].tab_ids.len(), codemcp_browser::MAX_TABS);
    assert!(e.m.new_tab(&t, None).await.is_err(), "the session is full");

    // They end with the session.
    let pid = e.m.process_id("o", &s.id).unwrap();
    e.m.close("o", &s.id).await;
    assert!(!running(pid));
    let _ = std::fs::remove_dir_all(e.root);
}

fn running(pid: u32) -> bool {
    let out = if cfg!(windows) {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
    } else {
        std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "pid="])
            .output()
    };
    String::from_utf8_lossy(&out.unwrap().stdout).contains(&pid.to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn local_storage_is_not_written_where_an_origin_redirects_to() {
    let Some(e) = env("storage-redirect", 1).await else {
        return;
    };
    let s = open(&e, "/two", false).await;
    let t = tgt(&s.id, None);
    let asked = e.base.replace("127.0.0.1", "localhost");
    let items = vec![("token".to_owned(), "S3".to_owned())];
    let refused = msg(e
        .m
        .import_local_storage(&t, &[(asked.clone(), items)])
        .await
        .unwrap_err());
    assert!(
        refused.contains(&asked) && refused.contains(&e.base) && !refused.contains("S3"),
        "{refused}"
    );
    // The open tab is on the origin the redirect leads to.
    let left =
        e.m.evaluate(
            &t,
            "localStorage.getItem('token')",
            Duration::from_secs(10),
            false,
        )
        .await
        .unwrap();
    assert_eq!(left["value"], Value::Null);
    e.m.close("o", &s.id).await;
    let _ = std::fs::remove_dir_all(e.root);
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_storage_and_cancellation() {
    let Some(e) = env("storage", 3).await else {
        return;
    };
    let a = open(&e, "/", false).await;
    let ta = tgt(&a.id, None);

    // Upload: by selector (the input itself) and with no trigger (the only file input).
    let file = e.root.join("hello.txt");
    std::fs::write(&file, b"hello").unwrap();
    e.m.upload(
        &ta,
        Some(Pick::Selector("#file")),
        std::slice::from_ref(&file),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(
        e.m.evaluate(
            &ta,
            "document.getElementById('file').files[0].name",
            Duration::from_secs(10),
            false
        )
        .await
        .unwrap()["value"],
        "hello.txt"
    );
    e.m.upload(
        &ta,
        None,
        std::slice::from_ref(&file),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(
        e.m.upload(&ta, None, &[], Duration::from_secs(1))
            .await
            .is_err()
    );

    // Storage state round trip between two private sessions; the export is only a value in this process.
    e.m.evaluate(
        &ta,
        "(document.cookie = 'sid=abc123; path=/', localStorage.setItem('k', 'v1'), 1)",
        Duration::from_secs(10),
        false,
    )
    .await
    .unwrap();
    let state = e.m.export_storage_state(&ta).await.unwrap();
    assert!(
        state["cookies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "sid" && c["value"] == "abc123")
    );
    let origin = e.base.clone();
    let ls = state["origins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["origin"] == origin.as_str())
        .expect("origin");
    assert!(
        ls["localStorage"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "k" && i["value"] == "v1")
    );

    let b = open(&e, "/two", false).await;
    let tb = tgt(&b.id, None);
    assert_eq!(
        e.m.evaluate(&tb, "document.cookie", Duration::from_secs(10), false)
            .await
            .unwrap()["value"],
        ""
    );
    let cookies: Vec<Value> = state["cookies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| json!({"name": c["name"], "value": c["value"], "domain": "127.0.0.1", "path": "/", "secure": false, "httpOnly": false, "expires": if c["name"] == "sid" { json!(-1.0) } else { json!(4102444800.0) }}))
        .collect();
    assert_eq!(e.m.import_cookies(&tb, cookies).await.unwrap(), 1);
    e.m.navigate_in(&tb, &format!("{origin}/two"))
        .await
        .unwrap();
    assert!(
        e.m.evaluate(&tb, "document.cookie", Duration::from_secs(10), false)
            .await
            .unwrap()["value"]
            .as_str()
            .unwrap()
            .contains("sid=abc123")
    );
    let n =
        e.m.import_local_storage(
            &tb,
            &[(
                origin.clone(),
                vec![("imported".to_owned(), "yes".to_owned())],
            )],
        )
        .await
        .unwrap();
    assert_eq!(n, 1);
    e.m.navigate_in(&tb, &format!("{origin}/")).await.unwrap();
    assert_eq!(
        e.m.evaluate(
            &tb,
            "localStorage.getItem('imported')",
            Duration::from_secs(10),
            false
        )
        .await
        .unwrap()["value"],
        "yes"
    );
    assert_eq!(
        e.m.list_tabs(&tb).await.unwrap()["tabs"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "no leftover tab"
    );
    assert!(
        e.m.import_local_storage(&tb, &[("file:///etc".to_owned(), vec![])])
            .await
            .is_err()
    );
    assert!(
        e.m.import_local_storage(&tb, &[("https://user@x.test".to_owned(), vec![])])
            .await
            .is_err()
    );

    // Cancellation: closing the session ends a wait that would otherwise last its whole timeout.
    let c = open(&e, "/hangpage", false).await;
    let tc = tgt(&c.id, None);
    let (m, cid) = (e.m.clone(), c.id.clone());
    let waiting = tokio::spawn(async move {
        let t = Tgt::new("o", Some(1), &cid);
        m.wait_settled(&t, Duration::from_secs(30), true, false)
            .await
    });
    tokio::time::sleep(Duration::from_millis(800)).await;
    let started = std::time::Instant::now();
    e.m.close("o", &c.id).await;
    let r = waiting.await.unwrap();
    assert!(
        matches!(r, Err(BrowserError::Cancelled) | Err(BrowserError::Crashed)),
        "{r:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(10));
    let _ = tc;

    // A session of another caller is invisible.
    assert!(
        e.m.list_tabs(&Tgt::new("someone-else", Some(1), &a.id))
            .await
            .is_err()
    );
    e.m.shutdown().await;
    let _ = std::fs::remove_dir_all(e.root);
}
