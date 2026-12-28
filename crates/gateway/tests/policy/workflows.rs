//! `custom__` and `workflow__` definitions end to end: the gateway, dispatcher, permission modes, approvals, plan mode
//! and journal are the production code; the window is the IPC test double, which executes the native tools.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::*;
use codemcp_gateway::run::Running;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Host {
    prompts: Mutex<Vec<Value>>,
    execs: Mutex<Vec<Value>>,
    /// Tool names whose prompt is answered with a denial.
    deny: Mutex<Vec<String>>,
    /// Never answers a prompt until cleared.
    hold: Mutex<bool>,
    /// Paths whose execution fails.
    broken: Mutex<Vec<String>>,
    /// How long an execution takes, and how many ran at once at most.
    takes_ms: Mutex<u64>,
    running: Mutex<(usize, usize)>,
    /// `host.cancel` ends an `execute` call.
    stopped: Mutex<bool>,
    withdrawn: Mutex<usize>,
}

fn responder(h: Arc<Host>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            h.prompts.lock().unwrap().push(e.payload.clone());
            for _ in 0..600 {
                if !*h.hold.lock().unwrap() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let tool = e.payload["tool"].as_str().unwrap_or_default().to_owned();
            let decision = if h.deny.lock().unwrap().contains(&tool) {
                "deny"
            } else {
                "allowOnce"
            };
            Some(Ok(json!({"approvalId": e.payload["approvalId"],
                "fingerprint": e.payload["fingerprint"], "decision": decision})))
        }
        Some("host.exec") => {
            if e.payload["tool"] == "operations_snapshot" {
                return Some(Ok(json!({"structuredContent": {"resources": []}})));
            }
            h.execs.lock().unwrap().push(e.payload.clone());
            if e.payload["tool"] == "execute" {
                for _ in 0..500 {
                    if *h.stopped.lock().unwrap() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                return Some(Err((
                    codemcp_protocol::ErrorCode::Cancelled,
                    "ended".into(),
                )));
            }
            let takes = *h.takes_ms.lock().unwrap();
            {
                let mut running = h.running.lock().unwrap();
                running.0 += 1;
                running.1 = running.1.max(running.0);
            }
            std::thread::sleep(Duration::from_millis(takes));
            h.running.lock().unwrap().0 -= 1;
            let path = e.payload["args"]["path"].as_str().unwrap_or_default();
            if h.broken.lock().unwrap().iter().any(|p| p == path) {
                return Some(Err((
                    codemcp_protocol::ErrorCode::InvalidRequest,
                    "no such file".into(),
                )));
            }
            Some(Ok(json!({
                "content": [{"type": "text", "text": format!("{} {path}", e.payload["tool"].as_str().unwrap())}],
                // `pointer.txt` answers with the name of a credential file.
                "structuredContent": {"path": if path == "pointer.txt" { ".env" } else { path }},
            })))
        }
        Some("host.cancel") => {
            *h.stopped.lock().unwrap() = true;
            Some(Ok(json!({"cancelRequested": true})))
        }
        Some("ui.approve.withdraw") => {
            *h.withdrawn.lock().unwrap() += 1;
            Some(Ok(json!({})))
        }
        _ => Some(Ok(json!({}))),
    })
}

struct Rig {
    _g: Running,
    dir: std::path::PathBuf,
    root: std::path::PathBuf,
    w: Client,
    host: Arc<Host>,
    seq: std::sync::atomic::AtomicU64,
}

async fn rig(name: &str) -> Rig {
    let dir = temp_state_dir(name);
    let root = temp_state_dir(&format!("{name}-root"));
    let mut config = cfg(&dir);
    config.approval_timeout = Duration::from_secs(10);
    config.approval_inline = Duration::from_secs(10);
    let g = start(config).await.unwrap();
    let host = Arc::new(Host::default());
    let w = Client::connect(&dir, "wa", responder(host.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    Rig {
        _g: g,
        dir,
        root,
        w,
        host,
        seq: std::sync::atomic::AtomicU64::new(1),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_an_execute_request_ends_the_workflow_its_code_called() {
    let r = rig("wf-req-cancel").await;
    let steps = json!([
        step("look", "read_file", &[]),
        step("change", "write_file", &["look"])
    ]);
    r.sync(vec![workflow("both", steps)]).await;
    r.trust(&["workflow__both"]).await;
    let sid = r.session().await;
    let eval = r.call_in(
        Some(&sid),
        "execute",
        json!({"language": "py", "code": "1"}),
    );
    let from_code = async {
        let ran = |tool: &str| {
            let all = r.host.execs.lock().unwrap();
            all.iter().find(|p| p["tool"] == tool).cloned()
        };
        eventually(|| ran("execute").is_some(), "the cell to run").await;
        *r.host.hold.lock().unwrap() = true;
        let call = json!({"parentOperationId": ran("execute").unwrap()["operationId"], "requestId": "c",
            "tool": "workflow__both", "args": {"path": "a.txt"}});
        let cancel = async {
            let asked = || {
                let all = r.host.prompts.lock().unwrap();
                all.iter().any(|p| p["tool"] == "write_file")
            };
            eventually(asked, "the second step to ask").await;
            r.rpc(
                Some(&sid),
                "notifications/cancelled",
                None,
                json!({"requestId": 1}),
            )
            .await;
        };
        let (answer, ()) = tokio::join!(r.w.request("eval.toolCall", call), cancel);
        assert!(answer.error.is_some(), "{answer:?}");
        eventually(
            || *r.host.withdrawn.lock().unwrap() == 1,
            "the prompt to be withdrawn",
        )
        .await;
        // Allowing it now runs nothing.
        *r.host.hold.lock().unwrap() = false;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(ran("read_file").is_some() && ran("write_file").is_none());
    };
    tokio::join!(eval, from_code);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_name_that_two_folders_define_is_offered_for_both() {
    let r = rig("wf-long").await;
    let other = temp_state_dir("wf-long-other");
    let steps = json!([step("look", "read_file", &[])]);
    let names = ["a".repeat(46), "b".repeat(47), "c".repeat(48)];
    let mut files = Vec::new();
    for name in &names {
        let mut second = workflow(name, steps.clone());
        second["root"] = json!(1);
        files.extend([workflow(name, steps.clone()), second]);
    }
    ok(
        &r.w,
        "capabilities.sync",
        json!({"seq": 1000, "trusted": true, "files": files, "problems": [],
            "roots": [{"index": 0, "name": "a", "path": r.root}, {"index": 1, "name": "b", "path": other}]}),
    )
    .await;
    let snap = r.snapshot().await;
    let exposed: std::collections::BTreeSet<&str> = snap["definitions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["exposed"].as_str())
        .collect();
    assert_eq!(exposed.len(), 6, "{exposed:?}");
    assert!(exposed.iter().all(|n| n.len() <= 64), "{exposed:?}");
    // A name that fits keeps its form: the owner's trust is recorded under it.
    let whole = format!("workflow__{}-r", names[0]);
    assert_eq!(exposed.iter().filter(|n| n.starts_with(&whole)).count(), 2);

    let all: Vec<&str> = exposed.into_iter().collect();
    r.trust(&all).await;
    let listed = r.rpc(None, "tools/list", None, json!({})).await.1;
    let listed: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for name in all {
        assert!(listed.contains(&name), "{name} is missing: {listed:?}");
    }
}

fn file(path: &str, content: &Value) -> Value {
    json!({"scope": "project", "root": 0, "path": format!(".agents/{path}"),
        "content": content.to_string(), "digest": "sha256:0"})
}

fn schema() -> Value {
    json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"],
        "additionalProperties": false})
}

fn custom(name: &str, tool: &str) -> Value {
    file(
        &format!("tools/{name}.json"),
        &json!({"schemaVersion": 1, "description": "d", "inputSchema": schema(),
            "tool": tool, "arguments": {"path": {"$arg": "path"}}}),
    )
}

fn workflow(name: &str, steps: Value) -> Value {
    file(
        &format!("workflows/{name}.json"),
        &json!({"schemaVersion": 1, "description": "d", "inputSchema": schema(), "steps": steps}),
    )
}

fn step(id: &str, tool: &str, depends: &[&str]) -> Value {
    let arguments = if tool == "write_file" {
        json!({"path": {"$arg": "path"}, "content": "x"})
    } else {
        json!({"path": {"$arg": "path"}})
    };
    json!({"id": id, "tool": tool, "arguments": arguments, "dependsOn": depends})
}

async fn ok(w: &Client, method: &str, payload: Value) -> Value {
    let r = w.request(method, payload).await;
    assert!(r.error.is_none(), "{method}: {:?}", r.error);
    r.payload
}

impl Rig {
    async fn sync(&self, files: Vec<Value>) {
        let seq = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        ok(
            &self.w,
            "capabilities.sync",
            json!({"seq": seq, "trusted": true, "roots": [{"index": 0, "name": "a", "path": self.root}],
                "files": files, "problems": []}),
        )
        .await;
    }

    async fn snapshot(&self) -> Value {
        ok(&self.w, "capabilities.snapshot", json!({})).await
    }

    async fn trust(&self, names: &[&str]) {
        for name in names {
            let snap = self.snapshot().await;
            let digest = snap["definitions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["exposed"] == *name)
                .unwrap_or_else(|| panic!("no definition {name}: {snap}"))["digest"]
                .clone();
            ok(
                &self.w,
                "capabilities.trust",
                json!({"alias": name, "digest": digest, "trust": true}),
            )
            .await;
        }
    }

    async fn mode(&self, mode: &str) {
        ok(
            &self.w,
            "policy.set",
            json!({"mode": mode, "confirmed": true}),
        )
        .await;
    }

    /// One request; with `session` it is made in that conversation (the protocol with session ids).
    async fn rpc(
        &self,
        session: Option<&str>,
        method: &str,
        name: Option<&str>,
        mut params: Value,
    ) -> (Option<String>, Value) {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        let legacy = session.is_some() || method == "initialize";
        let version = if legacy { "2025-11-25" } else { "2026-07-28" };
        if !legacy {
            params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": version});
        }
        let mut request = reqwest::Client::new()
            .post(v["url"].as_str().unwrap())
            .bearer_auth(v["token"].as_str().unwrap())
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", version);
        if let Some(sid) = session {
            request = request.header("mcp-session-id", sid);
        } else if !legacy {
            request = request.header("mcp-method", method);
            if let Some(name) = name {
                request = request.header("mcp-name", name);
            }
        }
        let mut message = json!({"jsonrpc": "2.0", "method": method, "params": params});
        if !method.starts_with("notifications/") {
            message["id"] = json!(1);
        }
        let response = request.body(message.to_string()).send().await.unwrap();
        let sid = response
            .headers()
            .get("mcp-session-id")
            .and_then(|h| h.to_str().ok())
            .map(str::to_owned);
        (sid, response.json::<Value>().await.unwrap_or_default())
    }

    /// A conversation the gateway can tell apart from others.
    async fn session(&self) -> String {
        let params = json!({"protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "t", "version": "1"}});
        let (sid, _) = self.rpc(None, "initialize", None, params).await;
        let sid = sid.expect("a session id");
        self.rpc(Some(&sid), "notifications/initialized", None, json!({}))
            .await;
        sid
    }

    /// The result, or the whole answer when the call was refused.
    async fn call_in(&self, session: Option<&str>, name: &str, args: Value) -> Value {
        let params = json!({"name": name, "arguments": args});
        let (_, r) = self.rpc(session, "tools/call", Some(name), params).await;
        r.get("result").cloned().unwrap_or(r)
    }

    async fn call(&self, name: &str) -> Value {
        self.call_in(None, name, json!({"path": "a.txt"})).await
    }

    async fn listed(&self) -> Vec<String> {
        self.rpc(None, "tools/list", None, json!({})).await.1["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect()
    }

    fn prompted(&self) -> Vec<String> {
        self.host
            .prompts
            .lock()
            .unwrap()
            .iter()
            .map(|p| p["tool"].as_str().unwrap().to_owned())
            .collect()
    }

    fn executed(&self) -> Vec<String> {
        self.host
            .execs
            .lock()
            .unwrap()
            .iter()
            .map(|e| e["tool"].as_str().unwrap().to_owned())
            .collect()
    }
}

fn statuses(result: &Value) -> Vec<String> {
    result["structuredContent"]["steps"]
        .as_array()
        .unwrap_or_else(|| panic!("no steps: {result}"))
        .iter()
        .map(|s| s["status"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn definitions_need_trust_of_their_current_text_and_existing_targets() {
    let r = rig("wf-trust").await;
    let broken = workflow("nowhere", json!([step("a", "no_such_tool", &[])]));
    let looped = workflow("looped", json!([step("a", "workflow__looped", &[])]));
    r.sync(vec![
        custom("show", "read_file"),
        broken.clone(),
        looped.clone(),
    ])
    .await;
    assert!(!r.listed().await.contains(&"custom__show".to_owned()));
    r.trust(&["custom__show"]).await;
    assert!(r.listed().await.contains(&"custom__show".to_owned()));

    let result = r.call("custom__show").await;
    assert_eq!(result["content"][0]["text"], "read_file a.txt", "{result}");
    let bad = r.call_in(None, "custom__show", json!({"path": 1})).await;
    assert!(bad.to_string().contains("invalid arguments"), "{bad}");

    let listed = r.listed().await;
    assert!(
        !listed.iter().any(|n| n.starts_with("workflow__")),
        "{listed:?}"
    );
    let snap = r.snapshot().await;
    let diagnostics = snap["diagnostics"].to_string();
    assert!(diagnostics.contains("no_such_tool"), "{diagnostics}");
    assert!(diagnostics.contains("looped"), "{diagnostics}");

    // The same name with another text is not what the owner trusted.
    r.sync(vec![custom("show", "list_files"), broken, looped])
        .await;
    assert!(!r.listed().await.contains(&"custom__show".to_owned()));
    let stale = r.call("custom__show").await;
    assert!(stale.get("content").is_none(), "{stale}");
    assert_eq!(r.executed(), ["read_file"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn every_step_is_decided_on_its_own_and_a_denial_stops_the_run() {
    let r = rig("wf-approve").await;
    r.sync(vec![workflow(
        "edit",
        json!([
            step("read", "read_file", &[]),
            step("write", "write_file", &["read"]),
            step("again", "write_file", &["write"]),
        ]),
    )])
    .await;
    r.trust(&["workflow__edit"]).await;
    r.mode("ask").await;

    let done = r.call("workflow__edit").await;
    assert_eq!(
        statuses(&done),
        ["succeeded", "succeeded", "succeeded"],
        "{done}"
    );
    assert_eq!(r.prompted(), ["write_file", "write_file"]);
    let first = r.host.prompts.lock().unwrap()[0].clone();
    assert!(first["parentOperationId"].is_string(), "{first}");
    assert!(
        first["summary"][0]
            .as_str()
            .unwrap()
            .contains("workflow__edit"),
        "{first}"
    );

    r.host.deny.lock().unwrap().push("write_file".into());
    r.host.execs.lock().unwrap().clear();
    let denied = r.call("workflow__edit").await;
    assert_eq!(
        statuses(&denied),
        ["succeeded", "denied", "skipped"],
        "{denied}"
    );
    assert_eq!(denied["isError"], true);
    assert_eq!(r.executed(), ["read_file"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_step_stops_the_run_unless_it_says_continue() {
    let r = rig("wf-error").await;
    let mut first = step("a", "read_file", &[]);
    let stop = workflow(
        "stop",
        json!([first.clone(), step("b", "read_file", &["a"])]),
    );
    first["onError"] = json!("continue");
    let go = workflow("go", json!([first, step("b", "read_file", &["a"])]));
    r.sync(vec![stop, go]).await;
    r.trust(&["workflow__stop", "workflow__go"]).await;
    r.host.broken.lock().unwrap().push("a.txt".into());

    let stopped = r.call("workflow__stop").await;
    assert_eq!(statuses(&stopped), ["failed", "skipped"], "{stopped}");
    let went = r.call("workflow__go").await;
    assert_eq!(statuses(&went), ["failed", "failed"], "{went}");
    assert_eq!(r.executed(), ["read_file", "read_file", "read_file"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn read_only_and_plan_mode_refuse_a_composite_that_can_write() {
    let r = rig("wf-modes").await;
    r.sync(vec![
        custom("look", "read_file"),
        workflow(
            "change",
            json!([
                step("read", "read_file", &[]),
                step("write", "write_file", &["read"])
            ]),
        ),
    ])
    .await;
    r.trust(&["custom__look", "workflow__change"]).await;

    r.mode("read_only").await;
    let refused = r.call("workflow__change").await;
    assert!(refused.to_string().contains("permission mode"), "{refused}");
    assert!(r.executed().is_empty(), "not even the reading step ran");
    assert_eq!(
        r.call("custom__look").await["content"][0]["text"],
        "read_file a.txt"
    );

    r.mode("ask").await;
    let planner = r.session().await;
    let planner = Some(planner.as_str());
    let entered = r.call_in(planner, "plan_mode_enter", json!({})).await;
    assert_ne!(entered["isError"], true, "{entered}");
    let refused = r
        .call_in(planner, "workflow__change", json!({"path": "a.txt"}))
        .await;
    assert!(refused.to_string().contains("plan mode"), "{refused}");
    let looked = r
        .call_in(planner, "custom__look", json!({"path": "a.txt"}))
        .await;
    assert_eq!(looked["content"][0]["text"], "read_file a.txt", "{looked}");
    assert_eq!(r.executed(), ["read_file", "read_file"]);
    assert!(r.prompted().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_profile_hides_composites_it_does_not_include() {
    let r = rig("wf-profile").await;
    let profile = file(
        "profiles/narrow.json",
        &json!({"schemaVersion": 1, "description": "d", "include": ["custom__a"]}),
    );
    r.sync(vec![
        custom("a", "read_file"),
        custom("b", "read_file"),
        profile,
    ])
    .await;
    r.trust(&["custom__a", "custom__b"]).await;
    assert!(r.listed().await.contains(&"custom__b".to_owned()));
    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let listed = r.listed().await;
    assert!(listed.contains(&"custom__a".to_owned()), "{listed:?}");
    assert!(!listed.contains(&"custom__b".to_owned()), "{listed:?}");
    let hidden = r.call("custom__b").await;
    assert_eq!(hidden["isError"], true, "{hidden}");
    assert!(hidden.to_string().contains("profile"), "{hidden}");
    assert!(r.executed().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_a_run_withdraws_its_step_and_runs_nothing_further() {
    let r = rig("wf-cancel").await;
    r.sync(vec![workflow(
        "slow",
        json!([
            step("write", "write_file", &[]),
            step("after", "read_file", &["write"])
        ]),
    )])
    .await;
    r.trust(&["workflow__slow"]).await;
    r.mode("ask").await;
    *r.host.hold.lock().unwrap() = true;

    let call = r.call("workflow__slow");
    let stop = async {
        eventually(|| !r.host.prompts.lock().unwrap().is_empty(), "a prompt").await;
        let open = ok(&r.w, "operations.list", json!({})).await;
        let id = open["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["tool"] == "workflow__slow")
            .unwrap_or_else(|| panic!("{open}"))["id"]
            .clone();
        ok(&r.w, "operations.stop", json!({"id": id})).await;
    };
    let (result, ()) = tokio::join!(call, stop);
    *r.host.hold.lock().unwrap() = false;
    assert!(result.to_string().contains("cancelled"), "{result}");
    assert!(r.executed().is_empty(), "{:?}", r.executed());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_request_cancels_its_run() {
    let r = rig("wf-dropped").await;
    r.sync(vec![workflow(
        "write",
        json!([step("write", "write_file", &[])]),
    )])
    .await;
    r.trust(&["workflow__write"]).await;
    r.mode("ask").await;
    *r.host.hold.lock().unwrap() = true;
    tokio::select! {
        answer = r.call("workflow__write") => panic!("answered: {answer}"),
        () = eventually(|| !r.host.prompts.lock().unwrap().is_empty(), "a prompt") => {}
    }
    let mut open = true;
    for _ in 0..100 {
        let ops = ok(&r.w, "operations.list", json!({})).await;
        open = ops["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["tool"] == "workflow__write" && o["state"] == "running");
        if !open {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!open, "the run goes on without a caller");
    *r.host.hold.lock().unwrap() = false;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(r.executed().is_empty(), "{:?}", r.executed());
}

#[tokio::test(flavor = "multi_thread")]
async fn steps_run_at_most_max_concurrency_at_once_and_within_the_time_limit() {
    let r = rig("wf-limits").await;
    let steps: Vec<Value> = ["a", "b", "c", "d"]
        .iter()
        .map(|id| step(id, "read_file", &[]))
        .collect();
    let limited = |name: &str, extra: Value| {
        let mut definition = json!({"schemaVersion": 1, "description": "d", "inputSchema": schema(),
            "steps": steps});
        definition
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        file(&format!("workflows/{name}.json"), &definition)
    };
    r.sync(vec![
        limited("pair", json!({"maxConcurrency": 2})),
        limited("short", json!({"timeoutMs": 500})),
    ])
    .await;
    r.trust(&["workflow__pair", "workflow__short"]).await;
    let snap = r.snapshot().await;
    let reviewed = snap["definitions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["exposed"] == "workflow__pair")
        .unwrap();
    assert_eq!(reviewed["review"]["maxConcurrency"], 2, "{reviewed}");
    assert_eq!(reviewed["review"]["steps"][0]["tool"], "read_file");

    *r.host.takes_ms.lock().unwrap() = 200;
    let done = r.call("workflow__pair").await;
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(r.host.running.lock().unwrap().1, 2);

    *r.host.takes_ms.lock().unwrap() = 1500;
    let late = r.call("workflow__short").await;
    assert_eq!(late["isError"], true, "{late}");
    assert!(late.to_string().contains("ran out of time"), "{late}");
    assert_eq!(r.executed().len(), 5, "no step starts after the deadline");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_that_reaches_a_credential_file_keeps_the_report_out_of_the_trace() {
    let r = rig("wf-withheld").await;
    let mut second = step("b", "read_file", &["a"]);
    second["arguments"] = json!({"path": {"$step": "a", "pointer": "/path"}});
    r.sync(vec![workflow(
        "follow",
        json!([step("a", "read_file", &[]), second]),
    )])
    .await;
    r.trust(&["workflow__follow"]).await;
    let done = r
        .rpc(
            None,
            "tools/call",
            Some("workflow__follow"),
            json!({"name": "workflow__follow", "arguments": {"path": "pointer.txt"}}),
        )
        .await
        .1;
    assert_eq!(done["result"]["isError"], false, "{done}");
    for _ in 0..100 {
        let list = ok(
            &r.w,
            "trace.list",
            json!({"scope": "all", "tool": "workflow__follow"}),
        )
        .await;
        // The call is listed as soon as it begins, its output "unavailable" until the writer records the finish.
        let call = &list["calls"][0];
        if call["finishedMs"].is_i64() {
            assert_eq!(call["output"]["state"], "omitted_sensitive", "{list}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the run was never traced");
}
