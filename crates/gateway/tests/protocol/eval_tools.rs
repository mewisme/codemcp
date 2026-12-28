//! The eval tools through the real gateway: schema and review parity with the workspace host (one shared fixture), the
//! approval the user sees, and which of the tools ask. The window is a labelled test double that answers `ui.approve` and
//! `host.exec` the way the extension does; what is under test is the gateway's policy.
#![allow(missing_docs)]

use crate::common::*;
use codemcp_gateway::governance::{
    SubagentReview, approval_preview, grant_label, is_own_stop, needs_approval,
};
use codemcp_gateway::tools::{resources, tools};
use codemcp_mcp::Registry;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

/// The eval tools start no subagent: no model is involved in what the prompt shows.
struct NoModel;

impl SubagentReview for NoModel {
    fn review_lines(&self, _: &Value) -> Option<Vec<String>> {
        None
    }
}

/// The gateway's review of a call.
fn review(tool: &str, args: &Value) -> Result<(), String> {
    codemcp_gateway::governance::review(tool, args, &NoModel)
}

/// See [`review`].
fn summary(tool: &str, args: &Value) -> Vec<String> {
    codemcp_gateway::governance::summary(tool, args, &NoModel)
}

/// Replaces `{"$repeat": [text, count]}` placeholders by the repeated text.
fn expand(v: &Value) -> Value {
    match v {
        Value::Object(m) if m.len() == 1 && m.contains_key("$repeat") => {
            let a = m["$repeat"].as_array().unwrap();
            Value::String(
                a[0].as_str()
                    .unwrap()
                    .repeat(usize::try_from(a[1].as_u64().unwrap()).unwrap()),
            )
        }
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), expand(x))).collect()),
        Value::Array(a) => Value::Array(a.iter().map(expand).collect()),
        other => other.clone(),
    }
}

#[test]
fn the_schema_and_the_review_accept_exactly_what_the_fixture_says() {
    let fixture: Value = serde_json::from_slice(
        &std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/eval-args.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let registry = Registry::new(tools(), resources()).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let args = expand(&case["args"]);
        let verdict =
            registry.validate("execute", &args).is_ok() && review("execute", &args).is_ok();
        assert_eq!(verdict, case["valid"].as_bool().unwrap(), "{name}");
    }
}

#[test]
fn categories_and_who_asks_follow_the_rules_for_stopping_ones_own_work() {
    let by_name = |n: &str| tools().into_iter().find(|t| t.name == n).unwrap();
    assert_eq!(by_name("execute").category, Category::Execute);
    assert_eq!(by_name("execute_sessions").category, Category::Read);
    assert_eq!(by_name("execute_status").category, Category::Read);
    assert_eq!(by_name("execute_interrupt").category, Category::Control);
    assert_eq!(by_name("execute_reset").category, Category::Control);
    assert!(needs_approval(Category::Execute, "execute"));
    for t in ["execute_sessions", "execute_status"] {
        assert!(!needs_approval(Category::Read, t));
    }
    for t in ["execute_interrupt", "execute_reset"] {
        assert!(
            is_own_stop(t) && !needs_approval(Category::Control, t),
            "{t} only ends the caller's own work"
        );
    }
    let d = by_name("execute").description;
    assert!(d.contains("ARBITRARY CODE") && d.contains("NOT A SANDBOX"));
}

#[test]
fn the_prompt_names_the_runtime_shows_the_code_and_the_grant_covers_only_that_code() {
    let args = json!({"language": "ts", "code": "const x: number = 1;\nconsole.log(x)", "sessionId": "work"});
    let lines = summary("execute", &args).join("\n");
    assert!(
        lines.contains("TypeScript") && lines.contains("bun") && lines.contains("session work")
    );
    assert!(
        lines.contains("const x: number = 1;\nconsole.log(x)"),
        "the code is shown exactly"
    );
    assert!(lines.contains("NOT A SANDBOX"));
    let preview = approval_preview("execute", &args).unwrap();
    assert_eq!(
        (preview["complete"].as_bool(), preview["runtime"].as_str()),
        (Some(true), Some("bun"))
    );
    assert_eq!(preview["text"], args["code"]);
    assert!(grant_label("execute", &args).is_some());
    let other = json!({"language": "ts", "code": "Deno.exit()", "sessionId": "work"});
    assert!(
        review("execute", &other).is_ok(),
        "a different cell is a different decision"
    );
    // The throw-away kernel and the restart are said in words.
    assert!(
        summary(
            "execute",
            &json!({"language": "py", "code": "1", "persistent": false})
        )
        .join(" ")
        .contains("throw-away")
    );
    assert!(
        summary(
            "execute",
            &json!({"language": "py", "code": "1", "reset": true})
        )
        .join(" ")
        .contains("fresh globals")
    );
    // A cell that may keep running after the call says so, with the wait and the limits of what it can still do.
    let shown = summary(
        "execute",
        &json!({"language": "py", "code": "1", "background": true, "foregroundMs": 1500}),
    )
    .join(" ");
    assert!(shown.contains("KEEPS RUNNING in the background"), "{shown}");
    assert!(shown.contains("after 1500 ms"), "{shown}");
    assert!(shown.contains("cannot call CodeMCP tools"), "{shown}");
    assert!(
        !summary("execute", &json!({"language": "py", "code": "1"}))
            .join(" ")
            .contains("background")
    );
}

struct Window {
    prompts: Arc<Mutex<Vec<Value>>>,
    execs: Arc<Mutex<Vec<Value>>>,
    asked: Arc<AtomicU64>,
}

fn window() -> (Responder, Window) {
    let w = Window {
        prompts: Arc::default(),
        execs: Arc::default(),
        asked: Arc::default(),
    };
    let (prompts, execs, asked) = (w.prompts.clone(), w.execs.clone(), w.asked.clone());
    let r: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            asked.fetch_add(1, Relaxed);
            prompts.lock().unwrap().push(e.payload.clone());
            Some(Ok(
                json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
            ))
        }
        _ => {
            execs.lock().unwrap().push(e.payload.clone());
            Some(Ok(
                json!({"content": [{"type": "text", "text": "done"}], "structuredContent": {"tool": e.payload["tool"]}}),
            ))
        }
    });
    (r, w)
}

struct Mcp {
    url: String,
    token: String,
}

fn mcp(dir: &std::path::Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    }
}

async fn call(m: &Mcp, name: &str, args: Value) -> Value {
    let r = reqwest::Client::new()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}).to_string())
        .send()
        .await
        .unwrap();
    r.json::<Value>().await.unwrap()["result"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_eval_call_asks_with_the_exact_code_and_a_cell_that_cannot_be_shown_is_refused_unasked()
{
    let dir = temp_state_dir("eval-tools");
    let g = start(cfg(&dir)).await.unwrap();
    let (r, w) = window();
    let c = Client::connect(&dir, "wa", r).await;
    c.register("/proj/a").await;
    c.activate().await;
    let m = mcp(&dir);

    let code = "import os\nprint(os.getcwd())  # ünïcode ok";
    let ok = call(
        &m,
        "execute",
        json!({"language": "py", "code": code, "sessionId": "s1"}),
    )
    .await;
    assert_eq!(ok["isError"], false, "{ok}");
    let prompts = w.prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0]["tool"], "execute");
    assert_eq!(
        prompts[0]["preview"]["text"], code,
        "the editor receives the exact cell"
    );
    assert_eq!(prompts[0]["preview"]["runtime"], "python");
    assert!(prompts[0]["summary"].to_string().contains("os.getcwd()"));
    assert_eq!(
        w.execs.lock().unwrap().last().unwrap()["tool"],
        "execute",
        "the host got the approved call"
    );

    for bad in [
        json!({"language": "py", "code": "x\u{202e}y"}),
        json!({"language": "py", "code": "1", "persistent": false, "sessionId": "s"}),
    ] {
        let r = call(&m, "execute", bad).await;
        assert_eq!(r["isError"], true);
        assert_eq!(
            r["structuredContent"]["error"]["code"], "InvalidRequest",
            "{r}"
        );
    }
    assert_eq!(
        w.asked.load(Relaxed),
        1,
        "nothing that could not be shown completely was asked about"
    );

    // Stopping one's own kernel never asks.
    for (tool, args) in [
        ("execute_interrupt", json!({"language": "py"})),
        (
            "execute_reset",
            json!({"language": "js", "sessionId": "s1"}),
        ),
        ("execute_sessions", json!({})),
        ("execute_status", json!({})),
    ] {
        let r = call(&m, tool, args).await;
        assert_eq!(r["isError"], false, "{tool}: {r}");
    }
    assert_eq!(w.asked.load(Relaxed), 1);

    // Waiting the longest time for a job that keeps running ends in its state, not in the end of the call.
    let sent = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let r = call(
        &m,
        "execute_status",
        json!({"jobId": "evj-0123456789abcdef", "waitMs": 30000}),
    )
    .await;
    assert_eq!(r["isError"], false, "{r}");
    let deadline = w.execs.lock().unwrap().last().unwrap()["deadlineUnixMs"]
        .as_u64()
        .unwrap();
    assert!(
        u128::from(deadline) >= sent + 40_000,
        "the wait of 30 s and the way back fit into the call"
    );

    // A job is stopped or read by id alone and never asks; the id has a fixed shape, and a job id cannot be mixed with a session.
    for (tool, args) in [
        (
            "execute_interrupt",
            json!({"jobId": "evj-0123456789abcdef"}),
        ),
        (
            "execute_status",
            json!({"jobId": "evj-0123456789abcdef", "waitMs": 100}),
        ),
    ] {
        let r = call(&m, tool, args).await;
        assert_eq!(r["isError"], false, "{tool}: {r}");
    }
    for (tool, args) in [
        ("execute_status", json!({"jobId": "job-1"})),
        (
            "execute_interrupt",
            json!({"jobId": "evj-0123456789abcdef", "waitMs": 1, "extra": 1}),
        ),
        (
            "execute_status",
            json!({"jobId": "evj-0123456789abcdef", "waitMs": 30001}),
        ),
    ] {
        let r = call(&m, tool, args).await;
        // A schema violation is a protocol error (no result); a combination the schema cannot express is a tool error.
        assert!(r.is_null() || r["isError"] == true, "{tool}: {r}");
    }
    assert_eq!(w.asked.load(Relaxed), 1);
    g.shutdown().await;
}
