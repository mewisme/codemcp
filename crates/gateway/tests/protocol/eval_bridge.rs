//! The capability bridge of `execute`: a call made by the code of a running eval cell reaches the gateway as a CHILD of the
//! eval operation and is decided on its own through the ordinary pipeline. The window is a labelled test double that
//! answers `ui.approve`, `host.exec` and `host.cancel` the way the extension does and keeps the eval call running until
//! the test lets it end; the gateway, the dispatcher, the permission modes, the grants, the audit and the registry of
//! operations are the production code.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::*;
use crate::support::{
    self, Double, Harness, KEY_A, Reply, enable_subagents_from, is_error, result_turn, start_run,
    structured, text, tool_turn,
};
use codemcp_gateway::config::Config;
use codemcp_protocol::ErrorCode;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Answer {
    Once,
    Session,
    Deny,
    /// Never answers.
    Hang,
    /// Answers allow once the test lets go of [`Host::gate`].
    Gated,
}

struct Host {
    prompts: Mutex<Vec<Value>>,
    execs: Mutex<Vec<Value>>,
    cancels: Mutex<Vec<Value>>,
    withdrawn: Mutex<Vec<Value>>,
    answers: Mutex<HashMap<String, Answer>>,
    gate: Mutex<()>,
    /// `Some(true)`: the eval call was cancelled; `Some(false)`: it may end normally.
    ended: Mutex<Option<bool>>,
    /// The state an eval call that ends normally reports.
    state: Mutex<&'static str>,
    wake: Condvar,
    /// Tools whose call runs until `host.cancel` names it.
    slow: Mutex<Vec<&'static str>>,
}

impl Default for Host {
    fn default() -> Self {
        Self {
            prompts: Mutex::default(),
            execs: Mutex::default(),
            cancels: Mutex::default(),
            withdrawn: Mutex::default(),
            answers: Mutex::default(),
            gate: Mutex::default(),
            ended: Mutex::default(),
            state: Mutex::new("completed"),
            wake: Condvar::new(),
            slow: Mutex::default(),
        }
    }
}

impl Host {
    fn answer(&self, tool: &str, a: Answer) {
        self.answers.lock().unwrap().insert(tool.to_owned(), a);
    }
    fn finish_eval(&self, cancelled: bool) {
        *self.ended.lock().unwrap() = Some(cancelled);
        self.wake.notify_all();
    }
    fn stopped(&self, operation: &Value) -> bool {
        let all = self.cancels.lock().unwrap();
        all.iter().any(|c| c["operationId"] == *operation)
    }
    fn prompted(&self, tool: &str) -> Vec<Value> {
        self.prompts
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p["tool"] == tool)
            .cloned()
            .collect()
    }
    fn ran(&self, tool: &str) -> Vec<Value> {
        self.execs
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p["tool"] == tool)
            .cloned()
            .collect()
    }
}

fn responder(h: Arc<Host>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            h.prompts.lock().unwrap().push(e.payload.clone());
            let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
            let a = h
                .answers
                .lock()
                .unwrap()
                .get(&tool)
                .copied()
                .unwrap_or(Answer::Once);
            let reply = |d: &str| {
                Some(Ok(
                    json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": d}),
                ))
            };
            match a {
                Answer::Once => reply("allowOnce"),
                Answer::Session => reply("allowSession"),
                Answer::Deny => reply("deny"),
                Answer::Hang => None,
                Answer::Gated => {
                    drop(h.gate.lock());
                    reply("allowOnce")
                }
            }
        }
        Some("ui.approve.withdraw") => {
            h.withdrawn.lock().unwrap().push(e.payload.clone());
            Some(Ok(json!({})))
        }
        Some("host.cancel") => {
            h.cancels.lock().unwrap().push(e.payload.clone());
            if h.ran("execute")
                .iter()
                .any(|x| x["operationId"] == e.payload["operationId"])
            {
                h.finish_eval(true);
            }
            Some(Ok(json!({"cancelRequested": true})))
        }
        _ => {
            let tool = e.payload["tool"].as_str().unwrap_or("").to_owned();
            if tool == "operations_snapshot" {
                return Some(Ok(json!({"structuredContent": {"resources": []}})));
            }
            h.execs.lock().unwrap().push(e.payload.clone());
            if h.slow.lock().unwrap().iter().any(|t| *t == tool) {
                for _ in 0..400 {
                    if h.stopped(&e.payload["operationId"]) {
                        return Some(Err((ErrorCode::Cancelled, "stopped".into())));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                return None;
            }
            if tool == "execute" {
                // The eval call keeps running (its code is "making calls") until the test ends it.
                let mut g = h.ended.lock().unwrap();
                let deadline = std::time::Instant::now() + Duration::from_secs(30);
                while g.is_none() && std::time::Instant::now() < deadline {
                    g = h
                        .wake
                        .wait_timeout(g, Duration::from_millis(100))
                        .unwrap()
                        .0;
                }
                return match *g {
                    Some(true) => Some(Err((ErrorCode::Cancelled, "stopped".into()))),
                    _ => Some(Ok(
                        json!({"content": [{"type": "text", "text": "eval done"}], "structuredContent": {"state": *h.state.lock().unwrap()}}),
                    )),
                };
            }
            Some(Ok(
                json!({"content": [{"type": "text", "text": format!("{tool} ok")}], "structuredContent": {"tool": tool}}),
            ))
        }
    })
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

struct Rig {
    g: codemcp_gateway::run::Running,
    dir: std::path::PathBuf,
    w: Client,
    host: Arc<Host>,
    m: Mcp,
}

async fn rig(name: &str) -> Rig {
    rig_with(name, |_| {}).await
}

async fn rig_with(name: &str, configure: impl FnOnce(&mut Config)) -> Rig {
    let dir = temp_state_dir(name);
    let mut config = cfg(&dir);
    configure(&mut config);
    let g = start(config).await.unwrap();
    let host = Arc::new(Host::default());
    let w = Client::connect(&dir, "wa", responder(host.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    let m = mcp(&dir);
    Rig { g, dir, w, host, m }
}

/// Starts an `execute` call through MCP and returns its operation id once the host is running it.
async fn start_eval(r: &Rig) -> (tokio::task::JoinHandle<Value>, String) {
    let m = Mcp {
        url: r.m.url.clone(),
        token: r.m.token.clone(),
    };
    let task = tokio::spawn(async move {
        call(
            &m,
            "execute",
            json!({"language": "py", "code": "tool.write_file(path='a.txt', content='x')", "sessionId": "s1"}),
        )
        .await
    });
    let host = r.host.clone();
    eventually(
        || !host.ran("execute").is_empty(),
        "the eval call to be running",
    )
    .await;
    let op = r.host.ran("execute")[0]["operationId"]
        .as_str()
        .unwrap()
        .to_owned();
    (task, op)
}

async fn tool_call(
    r: &Rig,
    parent: &str,
    id: &str,
    tool: &str,
    args: Value,
) -> codemcp_protocol::Envelope {
    tool_call_on(&r.w, parent, id, tool, args).await
}

async fn tool_call_on(
    w: &Client,
    parent: &str,
    id: &str,
    tool: &str,
    args: Value,
) -> codemcp_protocol::Envelope {
    w.request(
        "eval.toolCall",
        json!({"parentOperationId": parent, "requestId": id, "tool": tool, "args": args}),
    )
    .await
}

fn code(e: &codemcp_protocol::Envelope) -> String {
    e.error
        .as_ref()
        .map_or_else(|| "ok".to_owned(), |e| e.code.to_string())
}

const WRITE: fn() -> Value = || json!({"path": "a.txt", "content": "hello"});

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_of_a_cell_is_a_child_with_its_own_prompt_and_its_own_audit_row() {
    let r = rig("br-child").await;
    let (eval, op) = start_eval(&r).await;
    // The person allows the eval call and, separately, this write.
    let res = tool_call(&r, &op, "c1", "write_file", WRITE()).await;
    assert_eq!(code(&res), "ok", "{:?}", res.error);
    assert_eq!(res.payload["content"][0]["text"], "write_file ok");

    let prompts = r.host.prompted("write_file");
    assert_eq!(prompts.len(), 1, "the child asked on its own");
    assert_eq!(prompts[0]["parentOperationId"], op.as_str());
    assert!(
        prompts[0]["summary"][0]
            .as_str()
            .unwrap()
            .contains("execute cell"),
        "the page says where the request comes from: {}",
        prompts[0]["summary"]
    );
    let ran = r.host.ran("write_file");
    assert_eq!(ran.len(), 1);
    assert_eq!(
        ran[0]["parentOperationId"],
        op.as_str(),
        "the host receives the parent link"
    );
    assert_eq!(ran[0]["callerId"], r.host.ran("execute")[0]["callerId"]);
    assert_eq!(
        ran[0]["activationGeneration"],
        r.host.ran("execute")[0]["activationGeneration"]
    );
    assert_ne!(ran[0]["operationId"], op.as_str());

    // The audit trail names the parent; Operations shows the child under it.
    let audit = r.w.request("audit.list", json!({})).await.payload;
    let row = audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["tool"] == "write_file")
        .unwrap();
    assert_eq!(row["parentOperationId"], op.as_str());
    assert_eq!(row["approval"], "once");
    let got =
        r.w.request("operations.get", json!({"id": op}))
            .await
            .payload;
    let kids = got["children"].as_array().unwrap();
    assert_eq!(kids.len(), 1, "{got}");
    assert_eq!(kids[0]["tool"], "write_file");
    assert_eq!(kids[0]["parentId"], op.as_str());

    // The call history shows the same tree: one child of the eval, in the eval's trace, counted once.
    r.host.finish_eval(false);
    let out = eval.await.unwrap();
    assert_eq!(out["isError"], false, "{out}");
    let mut parent = Value::Null;
    for _ in 0..100 {
        let l =
            r.w.request("trace.list", json!({"scope": "all", "limit": 50}))
                .await
                .payload;
        if l["counts"]["running"] == 0 && l["total"].as_u64() == Some(2) {
            parent = l;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let calls = parent["calls"].as_array().expect("trace settled");
    let eval_row = calls.iter().find(|c| c["tool"] == "execute").unwrap();
    let child_row = calls.iter().find(|c| c["tool"] == "write_file").unwrap();
    assert_eq!(child_row["parentOperationId"], op.as_str());
    assert_eq!(eval_row["operationId"], op.as_str());
    assert_eq!(
        child_row["traceId"], eval_row["traceId"],
        "one trace for the eval and its children"
    );
    assert_eq!(child_row["approval"], "once");
    let detail =
        r.w.request("trace.get", json!({"spanId": eval_row["spanId"]}))
            .await
            .payload;
    assert_eq!(detail["children"].as_array().unwrap().len(), 1);
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_child_never_reaches_the_host_and_an_allowed_eval_covers_nothing() {
    let r = rig("br-deny").await;
    // The eval call itself is allowed for the whole session.
    r.host.answer("execute", Answer::Session);
    r.host.answer("write_file", Answer::Deny);
    let (eval, op) = start_eval(&r).await;
    assert_eq!(r.host.prompted("execute").len(), 1);

    let res = tool_call(&r, &op, "c1", "write_file", WRITE()).await;
    assert_eq!(code(&res), "ApprovalDenied", "{:?}", res.error);
    assert!(r.host.ran("write_file").is_empty());
    assert_eq!(
        r.host.prompted("write_file").len(),
        1,
        "the session grant of the eval call did not cover the nested tool"
    );
    // A command is its own decision too.
    r.host.answer("run_command", Answer::Deny);
    let res = tool_call(&r, &op, "c2", "run_command", json!({"command": "echo hi"})).await;
    assert_eq!(code(&res), "ApprovalDenied");
    assert!(r.host.ran("run_command").is_empty());

    // A grant for one nested tool covers only that tool for this principal and scope.
    r.host.answer("write_file", Answer::Session);
    assert_eq!(
        code(&tool_call(&r, &op, "c3", "write_file", WRITE()).await),
        "ok"
    );
    assert_eq!(
        code(&tool_call(&r, &op, "c5", "write_file", WRITE()).await),
        "ok"
    );
    assert_eq!(
        r.host.prompted("write_file").len(),
        2,
        "the session grant covers the second identical write"
    );
    assert_eq!(
        code(&tool_call(&r, &op, "c5", "delete_path", json!({"path": "a.txt"})).await),
        "ok",
        "an unlisted tool still asks (default answer allows once)"
    );
    assert_eq!(r.host.prompted("delete_path").len(), 1);

    r.host.finish_eval(false);
    eval.await.unwrap();
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reads_need_no_prompt_and_full_control_follows_the_mode_exactly_like_a_direct_call() {
    let r = rig("br-modes").await;
    let (eval, op) = start_eval(&r).await;
    assert_eq!(
        code(&tool_call(&r, &op, "r1", "read_file", json!({"path": "a.txt"})).await),
        "ok"
    );
    assert!(r.host.prompted("read_file").is_empty());

    // Full Control: nothing asks, and the audit says the mode decided.
    let set =
        r.w.request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert!(set.error.is_none(), "{:?}", set.error);
    let before = r.host.prompts.lock().unwrap().len();
    assert_eq!(
        code(&tool_call(&r, &op, "w1", "write_file", WRITE()).await),
        "ok"
    );
    assert_eq!(r.host.prompts.lock().unwrap().len(), before, "no prompt");
    let audit = r.w.request("audit.list", json!({})).await.payload;
    let row = audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["tool"] == "write_file")
        .unwrap();
    assert_eq!(
        (row["approval"].as_str(), row["mode"].as_str()),
        (Some("auto"), Some("full_control"))
    );
    assert_eq!(row["parentOperationId"], op.as_str());

    // Read-only: refused before any prompt, like a direct call.
    let set =
        r.w.request("policy.set", json!({"mode": "read_only"}))
            .await;
    assert!(set.error.is_none(), "{:?}", set.error);
    let before = r.host.prompts.lock().unwrap().len();
    assert_eq!(
        code(&tool_call(&r, &op, "w2", "write_file", WRITE()).await),
        "ApprovalDenied"
    );
    assert_eq!(r.host.prompts.lock().unwrap().len(), before);
    assert_eq!(
        r.host.ran("write_file").len(),
        1,
        "only the Full Control one ran"
    );

    r.host.finish_eval(false);
    eval.await.unwrap();
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mode_change_while_the_prompt_is_open_beats_the_old_allow() {
    // The prompt must stay open across the mode change, however long that takes.
    let r = rig_with("br-midmode", |c| {
        c.approval_timeout = Duration::from_secs(30);
        c.approval_inline = Duration::from_secs(30);
    })
    .await;
    let (eval, op) = start_eval(&r).await;
    r.host.answer("write_file", Answer::Gated);
    let w = Arc::new(r);
    let (w2, op2) = (w.clone(), op.clone());
    let child =
        tokio::spawn(async move { tool_call(&w2, &op2, "c1", "write_file", WRITE()).await });
    let host = w.host.clone();
    let gate = host.gate.lock().unwrap();
    eventually(|| !host.prompted("write_file").is_empty(), "the prompt").await;
    let set =
        w.w.request("policy.set", json!({"mode": "read_only"}))
            .await;
    assert!(set.error.is_none());
    drop(gate);
    let res = child.await.unwrap();
    assert_eq!(code(&res), "ApprovalDenied", "{:?}", res.error);
    assert!(res.error.unwrap().message.contains("now in force"));
    assert!(w.host.ran("write_file").is_empty());
    w.host.finish_eval(false);
    eval.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unknown_finished_foreign_and_recursive_requests_are_refused_without_prompting() {
    let r = rig("br-refuse").await;
    let (eval, op) = start_eval(&r).await;
    // Eval and its management tools cannot be called from a cell.
    for tool in [
        "execute",
        "execute_reset",
        "execute_interrupt",
        "execute_sessions",
        "execute_status",
    ] {
        let res = tool_call(
            &r,
            &op,
            &format!("x-{tool}"),
            tool,
            json!({"language": "py", "code": "1"}),
        )
        .await;
        assert_eq!(code(&res), "InvalidRequest", "{tool}: {:?}", res.error);
    }
    assert_eq!(
        r.host.prompted("execute").len(),
        1,
        "only the original eval ever asked"
    );
    // Unknown tool, bad arguments, bad ids.
    assert_eq!(
        code(&tool_call(&r, &op, "u1", "no_such_tool", json!({})).await),
        "InvalidRequest"
    );
    assert_eq!(
        code(&tool_call(&r, &op, "u2", "write_file", json!({"path": "a"})).await),
        "InvalidRequest"
    );
    assert_eq!(
        code(&tool_call(&r, &op, "bad id", "read_file", json!({"path": "a"})).await),
        "InvalidRequest"
    );
    // Another window cannot use this eval as a parent.
    let other = Client::connect(&r.dir, "wb", ok_responder()).await;
    let res = other
        .request(
            "eval.toolCall",
            json!({"parentOperationId": op, "requestId": "f1", "tool": "read_file", "args": {"path": "a"}}),
        )
        .await;
    assert_eq!(code(&res), "Cancelled", "{:?}", res.error);
    let res = other
        .request("eval.toolList", json!({"parentOperationId": op}))
        .await;
    assert_eq!(code(&res), "Cancelled");
    // Unknown parent.
    assert_eq!(
        code(&tool_call(&r, "op-nope", "n1", "read_file", json!({"path": "a"})).await),
        "Cancelled"
    );

    // An administrative method of the owner is not a tool a running cell can name.
    let res = tool_call(&r, &op, "admin1", "telegram.status", json!({})).await;
    assert_eq!(res.error.expect("refused").message, "unknown tool");

    // The tool list is the advertised catalogue minus what a bridge refuses.
    let list =
        r.w.request("eval.toolList", json!({"parentOperationId": op}))
            .await;
    let names: Vec<&str> = list.payload["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"read_file") && names.contains(&"write_file"));
    assert!(!names.iter().any(|n| n.starts_with("execute")));
    assert!(
        !names.iter().any(|n| n.starts_with("telegram")),
        "{names:?}"
    );
    assert!(list.payload["tools"][0]["inputSchema"].is_object());

    // After the eval call ended, its id is a dead parent.
    r.host.finish_eval(false);
    eval.await.unwrap();
    let res = tool_call(&r, &op, "late", "read_file", json!({"path": "a"})).await;
    assert_eq!(code(&res), "Cancelled", "{:?}", res.error);
    assert!(r.g.hub.nested.is_empty());
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_the_eval_call_ends_a_child_that_waits_for_the_person_without_a_deadlock() {
    // The prompt is never answered: it must still be open when the stop arrives, so it may not time out first.
    let r = rig_with("br-cancel", |c| {
        c.approval_timeout = Duration::from_secs(30);
        c.approval_inline = Duration::from_secs(30);
    })
    .await;
    let (eval, op) = start_eval(&r).await;
    r.host.answer("write_file", Answer::Hang);
    let w = Arc::new(r);
    let (w2, op2) = (w.clone(), op.clone());
    let child =
        tokio::spawn(async move { tool_call(&w2, &op2, "c1", "write_file", WRITE()).await });
    let host = w.host.clone();
    eventually(
        || !host.prompted("write_file").is_empty(),
        "the child's prompt",
    )
    .await;
    // The person stops the eval operation from the operations list.
    let stop = w.w.request("operations.stop", json!({"id": op})).await;
    assert!(stop.error.is_none(), "{:?}", stop.error);
    let started = std::time::Instant::now();
    let res = tokio::time::timeout(Duration::from_secs(5), child)
        .await
        .expect("the child must not wait for the unanswered prompt")
        .unwrap();
    assert_eq!(code(&res), "Cancelled", "{:?}", res.error);
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(w.host.ran("write_file").is_empty());
    // The prompt the person still sees is taken down: nothing could come of an answer any more.
    let asked = w.host.prompted("write_file")[0]["approvalId"].clone();
    let host = w.host.clone();
    eventually(
        || {
            host.withdrawn
                .lock()
                .unwrap()
                .iter()
                .any(|x| x["approvalId"] == asked)
        },
        "the prompt to be withdrawn",
    )
    .await;
    assert_eq!(
        w.host.cancels.lock().unwrap()[0]["operationId"],
        op.as_str()
    );
    let out = eval.await.unwrap();
    assert_eq!(out["isError"], true);
    eventually(|| w.g.hub.nested.is_empty(), "the registration to end").await;
}

/// The rows of the call history for `tool`, once `n` of them are finished.
async fn finished(w: &Client, tool: &str, n: usize) -> Vec<Value> {
    let mut rows = Vec::new();
    for _ in 0..100 {
        let l = w
            .request("trace.list", json!({"scope": "all", "limit": 50}))
            .await
            .payload;
        rows = l["calls"]
            .as_array()
            .unwrap_or_else(|| panic!("{l}"))
            .iter()
            .filter(|c| c["tool"] == tool)
            .cloned()
            .collect();
        if rows.iter().filter(|c| !c["finishedMs"].is_null()).count() >= n {
            return rows;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{tool} is still open in the history: {rows:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_given_up_while_it_waits_is_closed_in_the_history_and_audited() {
    let r = rig_with("br-given-up", |c| {
        c.approval_timeout = Duration::from_secs(30);
        c.approval_inline = Duration::from_secs(30);
    })
    .await;
    let (eval, op) = start_eval(&r).await;
    r.host.answer("write_file", Answer::Hang);
    let give_up = async {
        eventually(|| !r.host.prompted("write_file").is_empty(), "the prompt").await;
        let id = json!({"parentOperationId": op, "requestId": "c1"});
        r.w.request("eval.toolCancel", id).await
    };
    let (res, _) = tokio::join!(tool_call(&r, &op, "c1", "write_file", WRITE()), give_up);
    assert_eq!(code(&res), "Cancelled");
    let rows = finished(&r.w, "write_file", 1).await;
    assert_eq!(rows[0]["status"], "cancelled", "{rows:?}");
    let audit = r.w.request("audit.list", json!({})).await.payload;
    let audited = audit["events"].as_array().unwrap();
    assert!(
        audited
            .iter()
            .any(|e| e["tool"] == "write_file" && e["outcome"] == "Cancelled"),
        "{audit}"
    );
    r.host.finish_eval(false);
    eval.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_a_cell_left_running_are_stopped_when_it_gives_up_or_ends() {
    let (h, _api, host) = subagent_rig("br-left", vec![Reply::Hang], &["read"]).await;
    let mcp = Arc::new(h.local_mcp().init().await);
    // A run of the client itself, which the end of the cell does not end.
    let (_, id) = start_run(&mcp, "Summarise", json!({"scopes": ["read"]})).await;
    let (eval, op) = eval_as(mcp, &host).await;
    host.slow.lock().unwrap().push("run_command");
    let run = |id: &'static str| {
        let args = json!({"command": "make"});
        tool_call_on(&h.win, &op, id, "run_command", args)
    };

    // The cell gives up on a command that already runs.
    let give_up = async {
        eventually(|| host.ran("run_command").len() == 1, "the command").await;
        let id = json!({"parentOperationId": op, "requestId": "r1"});
        h.win.request("eval.toolCancel", id).await
    };
    let (res, _) = tokio::join!(run("r1"), give_up);
    assert_eq!(code(&res), "Cancelled");
    let first = host.ran("run_command")[0]["operationId"].clone();
    eventually(|| host.stopped(&first), "the command to be stopped").await;

    // The cell ends without waiting for a command of the host and a wait of the gateway.
    let wait = json!({"runIds": [id], "timeoutMs": 60_000});
    let end = async {
        eventually(|| host.ran("run_command").len() == 2, "the command").await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        host.finish_eval(false);
    };
    tokio::join!(
        run("r2"),
        tool_call_on(&h.win, &op, "w", "subagent_wait", wait),
        end
    );
    eval.await.unwrap();
    let second = host.ran("run_command")[1]["operationId"].clone();
    eventually(|| host.stopped(&second), "the command to be stopped").await;
    for (tool, n) in [("run_command", 2), ("subagent_wait", 1)] {
        for row in finished(&h.win, tool, n).await {
            assert_eq!(row["status"], "cancelled", "{row}");
        }
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_the_execute_request_takes_down_the_prompts_of_its_code() {
    let r = rig_with("br-req-cancel", |c| {
        c.approval_timeout = Duration::from_secs(30);
        c.approval_ticket_ttl = Duration::from_secs(30);
    })
    .await;
    let endpoint: Value =
        serde_json::from_slice(&std::fs::read(r.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let m = support::Mcp::new(
        endpoint["url"].as_str().unwrap(),
        Some(endpoint["token"].as_str().unwrap().to_owned()),
    );
    m.request("tools/list", json!({})).await;
    let m = Arc::new(
        support::Mcp::new(
            endpoint["url"].as_str().unwrap(),
            Some(endpoint["token"].as_str().unwrap().to_owned()),
        )
        .init()
        .await,
    );
    let (eval, op) = eval_as(m.clone(), &r.host).await;
    r.host.answer("write_file", Answer::Hang);
    let cancel = async {
        eventually(|| !r.host.prompted("write_file").is_empty(), "the prompt").await;
        // The request is answered with a ticket by now: the call goes on without it.
        let pending = eval.await.unwrap();
        assert_eq!(structured(&pending)["status"], "pending_approval");
        assert!(
            m.notify("notifications/cancelled", json!({"requestId": 2}))
                .await
        );
    };
    let (res, ()) = tokio::join!(tool_call(&r, &op, "c1", "write_file", WRITE()), cancel);
    assert_eq!(code(&res), "Cancelled", "{:?}", res.error);
    let asked = r.host.prompted("write_file")[0]["approvalId"].clone();
    eventually(
        || {
            let all = r.host.withdrawn.lock().unwrap();
            all.iter().any(|x| x["approvalId"] == asked)
        },
        "the prompt to be withdrawn",
    )
    .await;
    eventually(|| r.host.stopped(&json!(op)), "the cell to be stopped").await;
    eventually(|| r.g.hub.nested.is_empty(), "the call to end").await;
    assert!(r.host.ran("write_file").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_cell_can_cancel_one_call_and_cannot_have_more_than_eight_waiting() {
    let r = rig("br-caps").await;
    let (eval, op) = start_eval(&r).await;
    r.host.answer("write_file", Answer::Hang);
    let w = Arc::new(r);
    // One call, cancelled by the cell.
    let (w2, op2) = (w.clone(), op.clone());
    let one = tokio::spawn(async move { tool_call(&w2, &op2, "one", "write_file", WRITE()).await });
    let host = w.host.clone();
    eventually(|| host.prompted("write_file").len() == 1, "the prompt").await;
    let c =
        w.w.request(
            "eval.toolCancel",
            json!({"parentOperationId": op, "requestId": "one"}),
        )
        .await;
    assert_eq!(c.payload["cancelled"], true, "{c:?}");
    let res = one.await.unwrap();
    assert_eq!(code(&res), "Cancelled");
    let again =
        w.w.request(
            "eval.toolCancel",
            json!({"parentOperationId": op, "requestId": "one"}),
        )
        .await;
    assert_eq!(again.payload["cancelled"], false);

    // Nine at once: the ninth is refused outright.
    let mut tasks = Vec::new();
    for i in 0..9 {
        let (w2, op2) = (w.clone(), op.clone());
        tasks.push(tokio::spawn(async move {
            tool_call(&w2, &op2, &format!("m{i}"), "write_file", WRITE()).await
        }));
    }
    let mut codes = Vec::new();
    for t in tasks {
        codes.push(code(&t.await.unwrap()));
    }
    assert_eq!(
        codes.iter().filter(|c| *c == "RateLimited").count(),
        1,
        "{codes:?}"
    );
    assert!(
        codes
            .iter()
            .all(|c| c == "RateLimited" || c == "ApprovalDenied")
    );
    w.host.finish_eval(false);
    eval.await.unwrap();
}

/// A gateway whose window is the [`Host`] of this file, with subagents on and a scripted model. `replies` are what the
/// model answers, one per request.
async fn subagent_rig(
    name: &str,
    replies: Vec<Reply>,
    ceiling: &[&str],
) -> (Harness, Double, Arc<Host>) {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    // Some of these tests hold a prompt open across other work.
    c.approval_timeout = Duration::from_secs(30);
    c.approval_inline = Duration::from_secs(30);
    let running = start(c).await.unwrap();
    let host = Arc::new(Host::default());
    let win = Client::connect(&dir, "wa", responder(host.clone())).await;
    win.register("/proj/a").await;
    win.activate().await;
    let api = Double::start(replies).await;
    enable_subagents_from(&win, &[("alpha", &api, KEY_A)], ceiling).await;
    let h = Harness {
        running,
        dir,
        win,
        log: Arc::default(),
        allow: Arc::default(),
    };
    (h, api, host)
}

/// Starts an `execute` call as `mcp` and returns the task and the call's operation id once the host runs it.
async fn eval_as(
    mcp: Arc<support::Mcp>,
    host: &Arc<Host>,
) -> (tokio::task::JoinHandle<Value>, String) {
    *host.ended.lock().unwrap() = None; // the double lets this call run until the test ends it
    let before = host.ran("execute").len();
    let task = tokio::spawn(async move {
        mcp.call(
            "execute",
            json!({"language": "py", "code": "1", "sessionId": "s"}),
        )
        .await
    });
    let op = eval_operation(host, before).await;
    (task, op)
}

/// The operation id of the `execute` call number `n` once the host runs it.
async fn eval_operation(host: &Arc<Host>, n: usize) -> String {
    eventually(|| host.ran("execute").len() > n, "the execute call to run").await;
    host.ran("execute")[n]["operationId"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// A `subagent_start` made by the code of a cell.
async fn start_from_cell(
    h: &Harness,
    op: &str,
    id: &str,
    scopes: Value,
) -> codemcp_protocol::Envelope {
    tool_call_on(
        &h.win,
        op,
        id,
        "subagent_start",
        json!({"task": "Summarise the module", "scopes": scopes}),
    )
    .await
}

fn run_id(e: &codemcp_protocol::Envelope) -> String {
    assert_eq!(code(e), "ok", "{:?}", e.error);
    e.payload["structuredContent"]["runId"]
        .as_str()
        .expect("the cell gets the run id")
        .to_owned()
}

/// Every run of the gateway as (id, state).
async fn run_states(h: &Harness) -> Vec<(String, String)> {
    h.ipc("subagent.runs", json!({})).await["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["runId"].as_str().unwrap().to_owned(),
                r["state"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_cell_of_a_run_makes_calls_as_that_run_within_its_scopes_and_starts_no_runs() {
    let cell = json!({"language": "py", "code": "1", "sessionId": "s"});
    let (h, _api, host) = subagent_rig(
        "br-run-cell",
        vec![tool_turn("c1", "execute", &cell, None), result_turn("done")],
        &["read", "execute"],
    )
    .await;
    let owner = h.local_mcp().init().await;
    let (r, run) = start_run(&owner, "Run it", json!({"scopes": ["read", "execute"]})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let op = eval_operation(&host, 0).await;
    let first = host.ran("execute")[0].clone();
    assert_eq!(first["agentId"], run.as_str());

    let res = tool_call_on(&h.win, &op, "r1", "read_file", json!({"path": "a.txt"})).await;
    assert_eq!(code(&res), "ok", "{:?}", res.error);
    let read = host.ran("read_file")[0].clone();
    assert_eq!(read["agentId"], run.as_str(), "the call is the run's");
    assert_eq!(read["callerId"], first["callerId"]);
    assert_eq!(read["parentOperationId"], op.as_str());

    // The cell cannot do what the run was not delegated: a write is outside its scopes and never asks.
    let res = tool_call_on(&h.win, &op, "w1", "write_file", WRITE()).await;
    assert_eq!(code(&res), "InvalidRequest", "{:?}", res.error);
    assert!(res.error.unwrap().message.contains("scopes"));
    assert!(host.prompted("write_file").is_empty());
    assert!(host.ran("write_file").is_empty());
    // Nor start, see or stop runs.
    let nested = start_from_cell(&h, &op, "d1", json!(["read"])).await;
    assert_eq!(code(&nested), "InvalidRequest", "{:?}", nested.error);
    for (tool, args) in [
        ("subagent_list", json!({})),
        ("subagent_cancel", json!({"runId": run})),
    ] {
        let res = tool_call_on(&h.win, &op, tool, tool, args).await;
        assert_eq!(code(&res), "InvalidRequest", "{tool}: {:?}", res.error);
    }
    assert_eq!(host.prompted("subagent_start").len(), 1);
    assert_eq!(run_states(&h).await.len(), 1);

    let audit = h.win.request("audit.list", json!({})).await.payload;
    let row = audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["tool"] == "read_file")
        .unwrap();
    assert_eq!(row["agentId"], run.as_str());
    assert_eq!(row["parentOperationId"], op.as_str());

    host.finish_eval(false);
    assert_eq!(h.wait_end(&run).await["state"], "completed");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cell_starts_a_run_after_its_own_approval_and_the_run_ends_with_the_execute_call() {
    let (h, _api, host) = subagent_rig("br-run", vec![Reply::Hang, Reply::Hang], &["read"]).await;
    let mcp = Arc::new(h.local_mcp().init().await);
    // The second call goes on in the background: its answer ends the runs all the same.
    for (n, state) in ["completed", "background"].into_iter().enumerate() {
        let (eval, op) = eval_as(mcp.clone(), &host).await;
        *host.state.lock().unwrap() = state;
        host.answer("subagent_start", Answer::Deny);
        let denied = start_from_cell(&h, &op, "a0", json!(["read"])).await;
        assert_eq!(code(&denied), "ApprovalDenied", "{:?}", denied.error);
        assert_eq!(run_states(&h).await.len(), n, "a refused start is no run");

        host.answer("subagent_start", Answer::Once);
        let started = start_from_cell(&h, &op, "a1", json!(["read"])).await;
        let id = run_id(&started);
        assert!(id.starts_with("sub-"), "{id}");
        assert!(
            started.payload["structuredContent"].get("_task").is_none(),
            "the internal handle stays inside"
        );
        let asked = host.prompted("subagent_start");
        assert_eq!(asked.len(), 2 * (n + 1), "every start is asked about");
        assert_eq!(asked[2 * n + 1]["parentOperationId"], op.as_str());
        assert!(
            asked[2 * n + 1]["summary"]
                .to_string()
                .contains("Summarise the module")
        );
        // The start is an audited child call of the execute operation.
        let audit = h.win.request("audit.list", json!({})).await.payload;
        assert!(audit["events"].as_array().unwrap().iter().any(|e| {
            e["tool"] == "subagent_start"
                && e["parentOperationId"] == op.as_str()
                && e["outcome"] == "ok"
        }));
        // The other tools are ordinary nested calls of the same owner.
        let got = tool_call_on(&h.win, &op, "a2", "subagent_get", json!({"runId": id})).await;
        assert_eq!(run_id(&got), id);
        let ready = tool_call_on(&h.win, &op, "a3", "subagent_capacity", json!({})).await;
        assert_eq!(ready.payload["structuredContent"]["ready"], true);

        assert_eq!(h.run(&id).await["state"], "running");
        host.finish_eval(false);
        let out = eval.await.unwrap();
        assert_eq!(structured(&out)["state"], state, "{out}");
        assert_eq!(h.wait_end(&id).await["state"], "cancelled");
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cell_cannot_start_a_run_with_more_authority_than_its_own_credential() {
    use codemcp_protocol::Category::{Control, Execute, Read};
    let (h, _api, host) =
        subagent_rig("br-scope", vec![Reply::Hang], &["read", "write", "execute"]).await;
    // A credential that may read, execute and use control tools, but not write.
    let scoped = h
        .ingress_scoped(
            "tunnel:limited",
            "openai-tunnel",
            Some(vec![Read, Execute, Control]),
        )
        .await
        .init()
        .await;
    let (eval, op) = eval_as(Arc::new(scoped), &host).await;
    let too_much = start_from_cell(&h, &op, "s1", json!(["write"])).await;
    assert_eq!(code(&too_much), "InvalidRequest", "{:?}", too_much.error);
    let why = too_much.error.unwrap().message;
    assert!(why.contains("your own credential"), "{why}");
    // Above the owner's ceiling, whatever the credential has.
    let network = start_from_cell(&h, &op, "s2", json!(["network"])).await;
    assert_eq!(code(&network), "InvalidRequest", "{:?}", network.error);
    assert!(
        host.prompted("subagent_start").is_empty(),
        "nobody was asked"
    );
    run_id(&start_from_cell(&h, &op, "s3", json!(["read", "execute"])).await);
    host.finish_eval(false);
    eval.await.unwrap();

    // Without the control scope a credential can run code but start nothing, and nobody is asked.
    let asked = host.prompted("subagent_start").len();
    let reader = h
        .ingress_scoped("tunnel:reader", "openai-tunnel", Some(vec![Read, Execute]))
        .await
        .init()
        .await;
    let (eval, op) = eval_as(Arc::new(reader), &host).await;
    let denied = start_from_cell(&h, &op, "r1", json!(["read"])).await;
    assert_eq!(code(&denied), "ApprovalDenied", "{:?}", denied.error);
    assert_eq!(host.prompted("subagent_start").len(), asked);
    assert_eq!(run_states(&h).await.len(), 1);
    host.finish_eval(false);
    eval.await.unwrap();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_execute_call_has_at_most_four_unfinished_runs() {
    let (h, _api, host) = subagent_rig("br-open", vec![Reply::Hang; 6], &["read"]).await;
    let mcp = Arc::new(h.local_mcp().init().await);
    let (eval, op) = eval_as(mcp, &host).await;
    let mut ids = Vec::new();
    for n in 0..4 {
        ids.push(run_id(
            &start_from_cell(&h, &op, &format!("c{n}"), json!(["read"])).await,
        ));
    }
    let fifth = start_from_cell(&h, &op, "c4", json!(["read"])).await;
    assert_eq!(code(&fifth), "RateLimited", "{:?}", fifth.error);
    let why = fifth.error.unwrap().message;
    assert!(why.contains("at once"), "{why}");
    assert_eq!(host.prompted("subagent_start").len(), 4, "nobody was asked");
    // One that ended makes room.
    h.ipc("subagent.cancel", json!({"runId": ids[0]})).await;
    h.wait_end(&ids[0]).await;
    ids.push(run_id(
        &start_from_cell(&h, &op, "c5", json!(["read"])).await,
    ));
    host.finish_eval(false);
    eval.await.unwrap();
    for id in &ids {
        assert_eq!(h.wait_end(id).await["state"], "cancelled", "{id}");
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_execute_call_starts_at_most_eight_runs() {
    let (h, _api, host) = subagent_rig("br-total", vec![Reply::Hang; 9], &["read"]).await;
    let mcp = Arc::new(h.local_mcp().init().await);
    let (eval, op) = eval_as(mcp.clone(), &host).await;
    for n in 0..8 {
        let id = run_id(&start_from_cell(&h, &op, &format!("t{n}"), json!(["read"])).await);
        h.ipc("subagent.cancel", json!({"runId": id})).await;
        h.wait_end(&id).await;
    }
    let ninth = start_from_cell(&h, &op, "t8", json!(["read"])).await;
    assert_eq!(code(&ninth), "RateLimited", "{:?}", ninth.error);
    let why = ninth.error.unwrap().message;
    assert!(why.contains("started too many"), "{why}");
    assert_eq!(host.prompted("subagent_start").len(), 8, "nobody was asked");
    assert_eq!(run_states(&h).await.len(), 8);
    host.finish_eval(false);
    eval.await.unwrap();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_the_cell_gave_up_on_after_the_approval_leaves_no_run_behind() {
    let (h, _api, host) = subagent_rig("br-gaveup", vec![Reply::Hang; 8], &["read"]).await;
    let h = Arc::new(h);
    let mcp = Arc::new(h.local_mcp().init().await);
    host.answer("subagent_start", Answer::Gated);
    // The owner allows and the cell gives up a moment later. Which of the two the gateway sees first differs from round
    // to round; the outcome must not.
    for round in 0..4u64 {
        let (eval, op) = eval_as(mcp.clone(), &host).await;
        let asked = host.prompted("subagent_start").len();
        let gate = host.gate.lock().unwrap();
        let start = tokio::spawn({
            let (h, op) = (h.clone(), op.clone());
            async move { start_from_cell(&h, &op, "g", json!(["read"])).await }
        });
        eventually(
            || host.prompted("subagent_start").len() > asked,
            "the prompt",
        )
        .await;
        drop(gate);
        tokio::time::sleep(Duration::from_millis(round)).await;
        h.win
            .request(
                "eval.toolCancel",
                json!({"parentOperationId": op, "requestId": "g"}),
            )
            .await;
        let answer = code(&start.await.unwrap());
        assert!(matches!(answer.as_str(), "ok" | "Cancelled"), "{answer}");
        host.finish_eval(false);
        eval.await.unwrap();
        for _ in 0..3 {
            for (id, _) in run_states(&h).await {
                assert_eq!(h.wait_end(&id).await["state"], "cancelled");
            }
            // A start that was still on its way would show up now.
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
