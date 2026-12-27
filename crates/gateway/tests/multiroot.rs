//! Multi-root admission through the real gateway: the selector a call carries names a folder, not an index, and a
//! reorder while the call waits for a person ends it before anything runs.
#![allow(missing_docs)]

mod common;
mod managed_support;

use codemcp_coordinator::{FolderUri, root_id};
use codemcp_gateway::run::{StartOptions, start_with};
use common::{Client, Responder, cfg, eventually, temp_state_dir};
use managed_support::{Mcp, is_error, text};
use serde_json::{Value, json};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Person {
    allow: Mutex<bool>,
    decided: Condvar,
    prompts: Mutex<Vec<Value>>,
    ran: Mutex<Vec<Value>>,
    withdrawn: Mutex<usize>,
}

fn responder(me: &Arc<Person>) -> Responder {
    let me = Arc::clone(me);
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            me.prompts.lock().unwrap().push(e.payload.clone());
            let g = me.allow.lock().unwrap();
            let (g, _) = me
                .decided
                .wait_timeout_while(g, Duration::from_secs(8), |a| !*a)
                .unwrap();
            if !*g {
                return None;
            }
            Some(Ok(
                json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
            ))
        }
        Some("ui.approve.withdraw") => {
            *me.withdrawn.lock().unwrap() += 1;
            Some(Ok(json!({})))
        }
        Some("host.exec") => {
            me.ran.lock().unwrap().push(e.payload.clone());
            if e.payload["tool"] == "execute" {
                return None; // the cell keeps running while it makes calls
            }
            Some(Ok(
                json!({"content": [{"type": "text", "text": "ran"}], "structuredContent": {}}),
            ))
        }
        _ => Some(Ok(json!({}))),
    })
}

fn folder(path: &str) -> FolderUri {
    FolderUri {
        scheme: "file".into(),
        authority: String::new(),
        path: path.into(),
    }
}

async fn register(win: &Client, paths: &[&str]) {
    let folders: Vec<Value> = paths
        .iter()
        .map(|p| json!({"scheme": "file", "authority": "", "path": p}))
        .collect();
    let r = win
        .request(
            "workspace.update",
            json!({"label": "w", "environment": "local", "editor": "test", "folders": folders}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_root_id_names_its_folder_and_a_reorder_ends_a_waiting_call() {
    let dir = temp_state_dir("multiroot");
    let mut c = cfg(&dir);
    c.approval_inline = Duration::from_secs(10);
    c.approval_timeout = Duration::from_secs(10);
    let running = start_with(c, StartOptions::default()).await.unwrap();
    let person = Arc::new(Person::default());
    let win = Client::connect(&dir, "wa", responder(&person)).await;
    register(&win, &["/proj/a", "/proj/b"]).await;
    win.activate().await;
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let mcp = Arc::new(Mcp::new(
        v["url"].as_str().unwrap(),
        Some(v["token"].as_str().unwrap().to_owned()),
    ));
    let b = root_id("local", &folder("/proj/b")).unwrap();

    let unnamed = mcp
        .call("write_file", json!({"path": "f", "content": "x"}))
        .await;
    assert!(is_error(&unnamed), "{unnamed}");
    assert!(
        text(&unnamed).contains("several roots"),
        "{}",
        text(&unnamed)
    );
    assert!(person.prompts.lock().unwrap().is_empty());

    let call = {
        let (mcp, b) = (Arc::clone(&mcp), b.clone());
        tokio::spawn(async move {
            mcp.call(
                "write_file",
                json!({"path": "f", "content": "x", "rootId": b}),
            )
            .await
        })
    };
    eventually(|| !person.prompts.lock().unwrap().is_empty(), "the prompt").await;
    let shown = person.prompts.lock().unwrap()[0]["summary"].to_string();
    assert!(shown.contains("Root: b (1)"), "{shown}");
    register(&win, &["/proj/b", "/proj/a"]).await;
    let ended = call.await.unwrap();
    assert!(is_error(&ended), "{ended}");
    assert!(text(&ended).contains("folders changed"), "{}", text(&ended));
    assert!(person.ran.lock().unwrap().is_empty());
    eventually(
        || *person.withdrawn.lock().unwrap() == 1,
        "the prompt to be withdrawn",
    )
    .await;

    *person.allow.lock().unwrap() = true;
    person.decided.notify_all();
    let again = mcp
        .call(
            "write_file",
            json!({"path": "f", "content": "x", "rootId": b}),
        )
        .await;
    assert!(!is_error(&again), "{}", text(&again));
    {
        let ran = person.ran.lock().unwrap();
        assert_eq!(ran.len(), 1);
        assert_eq!(ran[0]["args"]["root"], 0);
        assert!(ran[0]["args"].get("rootId").is_none());
        assert_eq!(ran[0]["roots"]["ids"][0], json!(b));
    }

    // A cell running in root `a` writes without naming a root, then names `b` by index.
    let cell = {
        let mcp = Arc::clone(&mcp);
        let a = root_id("local", &folder("/proj/a")).unwrap();
        tokio::spawn(async move {
            mcp.call(
                "execute",
                json!({"language": "py", "code": "1", "rootId": a}),
            )
            .await
        })
    };
    eventually(|| person.ran.lock().unwrap().len() == 2, "the cell").await;
    let parent = person.ran.lock().unwrap()[1]["operationId"].clone();
    for (id, args) in [
        ("n1", json!({"path": "f", "content": "x"})),
        ("n2", json!({"path": "f", "content": "x", "root": 0})),
    ] {
        let r = win
            .request(
                "eval.toolCall",
                json!({"parentOperationId": parent, "requestId": id, "tool": "write_file", "args": args}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
    {
        let ran = person.ran.lock().unwrap();
        assert_eq!(ran[2]["args"]["root"], 1, "inherits the cell's folder");
        assert_eq!(ran[3]["args"]["root"], 0, "an explicit root wins");
    }
    cell.abort();
    win.close();
    running.shutdown().await;
}
