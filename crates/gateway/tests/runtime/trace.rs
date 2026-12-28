//! The durable trace through the real gateway: what is captured at the request and response boundary, what is never
//! captured, live delivery to a subscribed window, and that no MCP caller can reach any of it. The window is a labelled
//! test double that answers `ui.approve` and `host.exec` the way the extension does.
#![allow(missing_docs)]

use crate::common::*;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Duration;

const META: fn() -> Value = || json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});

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
async fn rpc(m: &Mcp, method: &str, name: &str, params: Value) -> Value {
    reqwest::Client::new()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", method)
        .header("mcp-name", name)
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()
}
async fn call(m: &Mcp, name: &str, args: Value) -> Value {
    rpc(m, "tools/call", name, json!({"name": name, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}})).await["result"].clone()
}

fn responder(decision: &'static str) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(
            json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": decision}),
        )),
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "done"}], "structuredContent": {"tool": e.payload["tool"]}}),
        )),
    })
}

async fn setup(
    name: &str,
    decision: &'static str,
) -> (codemcp_gateway::run::Running, std::path::PathBuf, Client) {
    let dir = temp_state_dir(name);
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", responder(decision)).await;
    w.register("/proj/a").await;
    w.activate().await;
    (g, dir, w)
}

async fn list(w: &Client, extra: Value) -> Value {
    let mut p = json!({"scope": "all"});
    p.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let r = w.request("trace.list", p).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    r.payload
}

async fn settle(w: &Client, n: u64) -> Value {
    for _ in 0..100 {
        let l = list(w, json!({})).await;
        // The counts are read after the rows, so they can already show a call as finished that the rows still show open:
        // judge by the rows being returned (a finished call never changes again).
        let open = l["calls"].as_array().is_none_or(|c| {
            c.iter().any(|x| {
                matches!(
                    x["status"].as_str(),
                    Some("received" | "awaiting_approval" | "dispatched" | "running")
                )
            })
        });
        if !open && l["total"].as_u64().unwrap_or(0) >= n {
            return l;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("trace did not settle");
}

async fn payload(w: &Client, span: &str, kind: &str) -> String {
    let r = stored_payload(w, json!({"spanId": span, "kind": kind, "maxBytes": 65536})).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    r.payload["text"].as_str().unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approved_and_read_calls_keep_input_and_the_exact_mcp_result() {
    let (g, dir, w) = setup("trace-ok", "allowOnce").await;
    let m = mcp(&dir);
    let r = call(
        &m,
        "edit_file",
        json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
    )
    .await;
    assert_eq!(r["isError"], false);
    call(&m, "workspace_info", json!({})).await;
    let l = settle(&w, 2).await;
    let calls = l["calls"].as_array().unwrap();
    let edit = calls.iter().find(|c| c["tool"] == "edit_file").unwrap();
    assert_eq!(edit["status"], "completed");
    assert_eq!(edit["approval"], "once");
    assert_eq!(edit["principal"], "local-token");
    assert_eq!(edit["ingress"], "local-http");
    assert!(edit["operationId"].as_str().unwrap().len() > 3);
    assert!(edit["workspace"].as_str().is_some());
    assert_eq!(
        edit["delivery"], "not_tracked",
        "the gateway cannot see the transport write"
    );
    let span = edit["spanId"].as_str().unwrap();
    assert!(payload(&w, span, "input").await.contains("a.txt"));
    let out: Value = serde_json::from_str(&payload(&w, span, "output").await).unwrap();
    assert_eq!(
        out["content"][0]["text"], "done",
        "the result as the gateway returned it"
    );
    let got = w
        .request("trace.get", json!({"spanId": span}))
        .await
        .payload;
    let types: Vec<&str> = got["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        types,
        [
            "call.received",
            "call.bound",
            "approval.requested",
            "call.dispatched",
            "call.finished"
        ]
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_call_is_recorded_without_any_output_or_execution() {
    let (g, dir, w) = setup("trace-deny", "deny").await;
    let r = call(&mcp(&dir), "run_command", json!({"command": "echo hi"})).await;
    assert_eq!(r["isError"], true);
    let l = settle(&w, 1).await;
    let c = &l["calls"][0];
    assert_eq!(c["status"], "denied");
    assert_eq!(c["outcome"], "ApprovalDenied");
    assert_eq!(c["output"]["state"], "not_applicable");
    let span = c["spanId"].as_str().unwrap();
    assert!(payload(&w, span, "error").await.contains("ApprovalDenied"));
    let r = w
        .request("trace.payload", json!({"spanId": span, "kind": "output"}))
        .await;
    assert!(
        r.error.is_some(),
        "no output payload exists for a denied call"
    );
    assert_eq!(w.exec_seen.load(std::sync::atomic::Ordering::Relaxed), 0);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_refused_before_binding_still_leaves_a_record_with_no_workspace() {
    let dir = temp_state_dir("trace-prebind");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", responder("allowOnce")).await; // never activated
    let r = call(&mcp(&dir), "workspace_info", json!({})).await;
    assert_eq!(r["isError"], true);
    let l = settle(&w, 1).await;
    let c = &l["calls"][0];
    assert_eq!(c["status"], "denied");
    assert!(
        c["workspace"].is_null() && c["operationId"].is_null(),
        "no lease is forged: {c}"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn secrets_and_credential_files_never_reach_the_store() {
    let (g, dir, w) = setup("trace-secret", "allowOnce").await;
    let m = mcp(&dir);
    call(&m, "run_command", json!({"command": "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuv' https://x.invalid --password=hunter2hunter2"})).await;
    call(&m, "read_file", json!({"path": ".env"})).await;
    let l = settle(&w, 2).await;
    let cmd = l["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tool"] == "run_command")
        .unwrap();
    let text = payload(&w, cmd["spanId"].as_str().unwrap(), "input").await;
    assert!(
        text.contains("curl")
            && !text.contains("abcdefghijklmnopqrstuv")
            && !text.contains("hunter2hunter2"),
        "{text}"
    );
    assert_eq!(cmd["input"]["state"], "redacted");
    let read = l["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tool"] == "read_file")
        .unwrap();
    assert_eq!(read["input"]["state"], "omitted_sensitive");
    assert_eq!(read["output"]["state"], "omitted_sensitive");
    let r = w
        .request(
            "trace.payload",
            json!({"spanId": read["spanId"], "kind": "output"}),
        )
        .await;
    assert!(r.error.is_some());
    // The index itself (what search can see) holds no payload text either.
    let hit = list(&w, json!({"text": "abcdefghijklmnopqrstuv"})).await;
    assert_eq!(hit["total"], 0);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_subscribed_window_receives_each_call_live_and_resumes_from_its_cursor() {
    let (g, dir, w) = setup("trace-live", "allowOnce").await;
    let m = mcp(&dir);
    let sub = w.request("trace.subscribe", json!({"scope": "all"})).await;
    assert!(sub.error.is_none(), "{:?}", sub.error);
    let mut cursor = sub.payload["head"].as_u64().unwrap();
    let epoch = sub.payload["epoch"].as_u64().unwrap();
    call(&m, "workspace_info", json!({})).await;
    eventually(
        || {
            w.events.lock().unwrap().iter().any(|e| {
                e.method.as_deref() == Some("trace.events")
                    && e.payload["events"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|x| x["type"] == "call.finished"))
            })
        },
        "a finished call is pushed",
    )
    .await;
    let pushed: Vec<Value> = w
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.method.as_deref() == Some("trace.events"))
        .map(|e| e.payload.clone())
        .collect();
    for b in &pushed {
        assert_eq!(
            b["after"].as_u64().unwrap(),
            cursor,
            "contiguous batches: {b}"
        );
        cursor = b["upTo"].as_u64().unwrap();
        assert_eq!(b["epoch"].as_u64().unwrap(), epoch);
    }
    // Leave, miss a call, come back with the cursor: the replay holds exactly what was missed.
    w.request("trace.unsubscribe", json!({})).await;
    call(&m, "workspace_info", json!({})).await;
    settle(&w, 2).await;
    let back = w
        .request(
            "trace.subscribe",
            json!({"scope": "all", "afterSeq": cursor, "epoch": epoch}),
        )
        .await;
    assert!(
        back.error.is_none() && back.payload["gap"].is_null(),
        "{:?}",
        back.payload
    );
    let types: Vec<&str> = back.payload["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert!(
        types.contains(&"call.received") && types.contains(&"call.finished"),
        "{types:?}"
    );
    // After the history is cleared the old cursor is reported as a gap, never silently rewound.
    let cleared = w.request("trace.clear", json!({"target": "all"})).await;
    assert!(cleared.error.is_none());
    let again = w
        .request(
            "trace.subscribe",
            json!({"scope": "all", "afterSeq": cursor, "epoch": epoch}),
        )
        .await;
    assert_eq!(again.payload["gap"]["reason"], "cleared");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn history_survives_a_gateway_restart() {
    let dir = temp_state_dir("trace-restart");
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", responder("allowOnce")).await;
    w.register("/proj/a").await;
    w.activate().await;
    call(&mcp(&dir), "workspace_info", json!({})).await;
    let before = settle(&w, 1).await;
    w.close();
    g.shutdown().await;
    let g2 = start(cfg(&dir)).await.unwrap();
    let w2 = Client::connect(&dir, "wb", responder("allowOnce")).await;
    let after = list(&w2, json!({})).await;
    assert_eq!(after["calls"][0]["spanId"], before["calls"][0]["spanId"]);
    assert_eq!(after["calls"][0]["status"], "completed");
    g2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_mcp_surface_exposes_the_trace_even_in_full_control() {
    let (g, dir, w) = setup("trace-mcp", "allowOnce").await;
    let m = mcp(&dir);
    let ps = w
        .request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert!(ps.error.is_none(), "{:?}", ps.error);
    let tools = rpc(&m, "tools/list", "", json!({"_meta": META()})).await;
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    // `problem_trace` explains one editor problem; it reads nothing of the call history.
    assert!(
        !names
            .iter()
            .any(|n| (n.contains("trace") && *n != "problem_trace") || n.contains("audit")),
        "{names:?}"
    );
    for n in ["trace_list", "trace.list", "trace_clear", "trace_export"] {
        let r = call(&m, n, json!({})).await;
        let e = rpc(
            &m,
            "tools/call",
            n,
            json!({"name": n, "arguments": {}, "_meta": META()}),
        )
        .await;
        assert!(r.is_null() || r["isError"] == true, "{n}");
        assert!(
            e["error"].is_object() || e["result"]["isError"] == true,
            "{n}: {e}"
        );
    }
    let res = rpc(
        &m,
        "resources/read",
        "codemcp://trace",
        json!({"uri": "codemcp://trace/calls", "_meta": META()}),
    )
    .await;
    assert!(
        res["error"].is_object() || res["result"]["isError"] == true,
        "{res}"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn policy_retention_and_clear_are_window_actions_with_honest_results() {
    let (g, dir, w) = setup("trace-admin", "allowOnce").await;
    let m = mcp(&dir);
    let bad = w
        .request("trace.policy.set", json!({"patch": {"unknown": 1}}))
        .await;
    assert!(bad.error.is_some());
    let meta = w
        .request(
            "trace.policy.set",
            json!({"patch": {"mode": "metadata_only"}}),
        )
        .await;
    assert_eq!(meta.payload["mode"], "metadata_only");
    call(&m, "workspace_info", json!({})).await;
    let l = settle(&w, 1).await;
    assert_eq!(l["calls"][0]["input"]["state"], "disabled_by_policy");
    assert_eq!(l["calls"][0]["output"]["state"], "disabled_by_policy");
    let e = w
        .request("trace.export", json!({"scope": "all", "payloads": true}))
        .await;
    assert_eq!(e.payload["manifest"]["count"], 1);
    let c = w.request("trace.clear", json!({"target": "all"})).await;
    assert_eq!(c.payload["deletedCalls"], 1);
    assert_eq!(list(&w, json!({})).await["total"], 0);
    let h = w.request("trace.health", json!({})).await.payload;
    assert_eq!(h["state"], "ok");
    assert!(
        h["head"].as_u64().unwrap() > 0,
        "the sequence is never reset"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_export_larger_than_a_frame_arrives_in_pages() {
    let dir = temp_state_dir("trace-export");
    let g = start(cfg(&dir)).await.unwrap();
    let text = "a \"b\"\n".repeat(25_000);
    let answer: Responder = Arc::new(move |_| {
        Some(Ok(
            json!({"content": [{"type": "text", "text": text}], "structuredContent": {}}),
        ))
    });
    let w = Client::connect(&dir, "wa", answer).await;
    w.register("/proj/a").await;
    w.activate().await;
    let m = mcp(&dir);
    for _ in 0..8 {
        call(&m, "list_files", json!({})).await;
    }
    settle(&w, 8).await;
    let (mut bytes, mut spans, mut cursor) = (0, std::collections::BTreeSet::new(), Value::Null);
    let manifest = loop {
        let page = w
            .request(
                "trace.export",
                json!({"scope": "all", "payloads": true, "exportCursor": cursor}),
            )
            .await;
        assert!(page.error.is_none(), "{:?}", page.error);
        for c in page.payload["calls"].as_array().unwrap() {
            spans.insert(c["spanId"].as_str().unwrap().to_owned());
            for p in c["payloads"].as_array().unwrap() {
                bytes += p["text"].as_str().unwrap().len();
            }
        }
        cursor = page.payload["nextCursor"].clone();
        if cursor.is_null() {
            break page.payload["manifest"].clone();
        }
        assert!(page.payload.get("manifest").is_none());
    };
    assert!(bytes > 1024 * 1024, "{bytes}");
    assert_eq!((manifest["count"].as_u64(), spans.len()), (Some(8), 8));
    let bad = w
        .request("trace.export", json!({"exportCursor": {"epoch": 1}}))
        .await;
    assert!(bad.error.is_some());
    g.shutdown().await;
}

#[test]
fn every_advertised_tool_is_classified_for_capture() {
    use codemcp_gateway::trace::{COVERAGE, family};
    let tools = codemcp_gateway::tools::tools();
    let advertised: Vec<&str> = tools.iter().map(|t| &*t.name).collect();
    for n in &advertised {
        assert!(
            family(n).is_some(),
            "tool {n} has no trace family: classify it in trace.rs COVERAGE"
        );
    }
    for (n, _) in COVERAGE {
        assert!(
            advertised.contains(n),
            "COVERAGE lists {n}, which is not an advertised tool"
        );
    }
    assert_eq!(advertised.len(), COVERAGE.len());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_sees_its_own_workspace_and_unbound_rejections_but_not_another_workspaces_calls() {
    let dir = temp_state_dir("trace-two-windows");
    let g = start(cfg(&dir)).await.unwrap();
    let a = Client::connect(&dir, "wa", responder("allowOnce")).await;
    let b = Client::connect(&dir, "wb", responder("allowOnce")).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    let m = mcp(&dir);
    a.activate().await;
    call(&m, "workspace_info", json!({})).await;
    b.activate().await;
    call(&m, "list_files", json!({})).await;
    let b_sub = b
        .request("trace.subscribe", json!({"scope": "workspace"}))
        .await;
    assert!(b_sub.error.is_none());
    call(&m, "workspace_info", json!({})).await;
    let tools = |l: &Value| -> Vec<String> {
        l["calls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                format!(
                    "{}@{}",
                    c["tool"].as_str().unwrap(),
                    c["workspace"]
                        .as_str()
                        .map_or("-", |w| &w[..4.min(w.len())])
                )
            })
            .collect()
    };
    for _ in 0..60 {
        let l = b
            .request("trace.list", json!({"scope": "workspace"}))
            .await
            .payload;
        if l["total"].as_u64() == Some(2) && l["counts"]["running"] == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mine = b
        .request("trace.list", json!({"scope": "workspace"}))
        .await
        .payload;
    let all = b
        .request("trace.list", json!({"scope": "all"}))
        .await
        .payload;
    assert_eq!(mine["total"], 2, "{:?}", tools(&mine));
    assert_eq!(all["total"], 3);
    let ws_b: Vec<&str> = mine["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["workspace"].as_str().unwrap())
        .collect();
    assert!(
        ws_b.windows(2).all(|w| w[0] == w[1]),
        "only workspace B's calls"
    );
    let a_view = a
        .request("trace.list", json!({"scope": "workspace"}))
        .await
        .payload;
    assert_eq!(a_view["total"], 1, "workspace A sees only its own call");
    // B's live feed carries nothing of A's earlier history and does carry B's new call.
    let pushed: Vec<String> = b
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.method.as_deref() == Some("trace.events"))
        .flat_map(|e| e.payload["events"].as_array().cloned().unwrap_or_default())
        .filter_map(|ev| ev["call"]["workspace"].as_str().map(str::to_owned))
        .collect();
    assert!(
        !pushed.is_empty() && pushed.iter().all(|w| w == ws_b[0]),
        "{pushed:?}"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_started_process_is_linked_to_its_call_and_the_call_ending_does_not_end_it() {
    let dir = temp_state_dir("trace-resource");
    let g = start(cfg(&dir)).await.unwrap();
    let cancels = Arc::new(AtomicUsize::new(0));
    let seen = cancels.clone();
    let host: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(
            json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
        )),
        method => {
            if method == Some("host.cancel") {
                seen.fetch_add(1, Relaxed);
            }
            Some(Ok(
                json!({"content": [{"type": "text", "text": "started"}], "structuredContent": {"processId": "proc-1", "state": "running"}}),
            ))
        }
    });
    let w = Client::connect(&dir, "wa", host).await;
    w.register("/proj/a").await;
    w.activate().await;
    call(&mcp(&dir), "process_start", json!({"command": "sleep 100"})).await;
    let l = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let l = settle(&w, 1).await;
            if l["calls"][0]["status"] == "completed" {
                break l;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("process_start trace did not complete");
    let c = &l["calls"][0];
    assert_eq!(c["resourceId"], "proc-1");
    // The finished call asks the host to stop nothing: a stop would be a cancel or a second exec (`process_stop`).
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(cancels.load(Relaxed), 0, "the host was asked to cancel");
    assert_eq!(w.exec_seen.load(Relaxed), 1, "only process_start ran");
    g.shutdown().await;
}
