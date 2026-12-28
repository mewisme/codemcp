//! Protocol behaviour of the dispatcher. The backend here is a labelled in-memory test double: these tests are about
//! negotiation, validation and error mapping, not about tool execution (that is covered end to end elsewhere).
#![allow(missing_docs)]

use codemcp_mcp::*;
use codemcp_protocol::{Category, ErrorCode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

struct TestBackend {
    calls: AtomicUsize,
    reads: AtomicUsize,
    refused: std::sync::Mutex<Vec<(String, ErrorCode)>>,
    tasks: bool,
}

impl Backend for TestBackend {
    fn refused_call(
        &self,
        _ctx: &CallCtx,
        tool: &ToolDef,
        code: ErrorCode,
    ) -> Result<(), ToolFailure> {
        let mut refused = self.refused.lock().unwrap();
        refused.push((tool.name.to_string(), code));
        if refused.iter().filter(|(name, _)| name == "fail").count() > 1 {
            return Err(ToolFailure {
                code: "RateLimited".into(),
                message: "too many".into(),
            });
        }
        Ok(())
    }

    fn call_tool<'a>(
        &'a self,
        ctx: &'a CallCtx,
        tool: &'a ToolDef,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            match &*tool.name {
                "echo" => Ok(ToolOutput {
                    content: vec![json!({"type": "text", "text": args["text"]})],
                    structured: Some(
                        json!({"caller": ctx.caller, "transport": ctx.transport, "era": format!("{:?}", ctx.era), "session": ctx.session}),
                    ),
                    task: None,
                    is_error: false,
                }),
                "spawn" => Ok(ToolOutput {
                    content: vec![json!({"type": "text", "text": "started agent-1"})],
                    structured: Some(json!({"agentId": "agent-1"})),
                    task: Some(
                        json!({"taskId": "agent-1", "status": "working", "createdAt": "2026-01-01T00:00:00Z", "lastUpdatedAt": "2026-01-01T00:00:00Z", "ttlMs": 1000, "pollIntervalMs": 100}),
                    ),
                    is_error: false,
                }),
                _ => Err(ToolFailure {
                    code: "NotActive".into(),
                    message: "no workspace is active".into(),
                }),
            }
        })
    }
    fn supports_tasks(&self) -> bool {
        self.tasks
    }
    fn task_op<'a>(
        &'a self,
        ctx: &'a CallCtx,
        op: TaskOp,
        task_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async move {
            if task_id != "agent-1" || ctx.caller != "alice" {
                return Err(ToolFailure {
                    code: "InvalidRequest".into(),
                    message: "no such agent".into(),
                });
            }
            Ok(match op {
                TaskOp::Get => {
                    json!({"taskId": "agent-1", "status": "working", "createdAt": "2026-01-01T00:00:00Z", "lastUpdatedAt": "2026-01-01T00:00:00Z", "ttlMs": 1000})
                }
                _ => json!({}),
            })
        })
    }
    fn read_resource<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        uri: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            if uri.ends_with("/missing") {
                return Err(ToolFailure {
                    code: "InvalidRequest".into(),
                    message: "no such object (maybe another caller's)".into(),
                });
            }
            if uri.ends_with("/boom") {
                return Err(ToolFailure {
                    code: "Internal".into(),
                    message: "backing store failed".into(),
                });
            }
            Ok(vec![
                json!({"uri": uri, "mimeType": "application/json", "text": "{}"}),
            ])
        })
    }
}

fn server() -> (McpServer, Arc<TestBackend>) {
    server_with(false)
}

fn server_with(tasks: bool) -> (McpServer, Arc<TestBackend>) {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
        reads: AtomicUsize::new(0),
        refused: std::sync::Mutex::default(),
        tasks,
    });
    let reg = Registry::new(
        vec![
            ToolDef {
                name: "echo".into(),
                title: "Echo".into(),
                description: "echo".into(),
                input_schema: json!({"type":"object","properties":{"text":{"type":"string","maxLength":10}},"required":["text"],"additionalProperties":false}),
                category: Category::Read,
            },
            ToolDef { name: "spawn".into(), title: "Spawn".into(), description: "starts background work".into(), input_schema: json!({"type":"object"}), category: Category::Control },
            ToolDef { name: "fail".into(), title: "Fail".into(), description: "fails".into(), input_schema: json!({"type":"object"}), category: Category::Write },
        ],
        vec![ResourceDef { uri: "codemcp://x", name: "x", description: "x", mime_type: "application/json" }],
    )
    .unwrap();
    (
        McpServer::new(reg, backend.clone(), "codemcp-test", "9.9.9", "hello"),
        backend,
    )
}

fn ing<'a>(session: Option<&'a str>) -> Ingress<'a> {
    Ingress {
        caller: "alice",
        transport: "test",
        session,
        headers: HeaderView::default(),
        require_mirrored_headers: false,
        scopes: None,
    }
}

fn modern(method: &str, extra: Value) -> Vec<u8> {
    let mut params = json!({"_meta": {META_VERSION: MODERN_VERSION, "io.modelcontextprotocol/clientInfo": {"name":"t","version":"1"}, META_CAPABILITIES: {}}});
    if let (Some(p), Some(e)) = (params.as_object_mut(), extra.as_object()) {
        p.extend(e.clone());
    }
    serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})).unwrap()
}

fn legacy(method: &str, params: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"jsonrpc":"2.0","id":7,"method":method,"params":params})).unwrap()
}

fn error_code(r: &Reply) -> i64 {
    r.body.as_ref().unwrap()["error"]["code"].as_i64().unwrap()
}

async fn legacy_session(s: &McpServer, version: &str) -> (String, Value) {
    let r = s.handle(&ing(None), &legacy("initialize", json!({"protocolVersion": version, "capabilities": {}, "clientInfo": {"name":"c","version":"1"}}))).await;
    let sid = r.session_id.clone().expect("session id");
    let note =
        serde_json::to_vec(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})).unwrap();
    assert_eq!(s.handle(&ing(Some(&sid)), &note).await.status, 202);
    (sid, r.body.unwrap()["result"].clone())
}

#[tokio::test]
async fn modern_discover_lists_versions_capabilities_and_identity_but_no_unimplemented_features() {
    let (s, _) = server();
    let r = s
        .handle(&ing(None), &modern("server/discover", json!({})))
        .await;
    let res = &r.body.unwrap()["result"];
    assert_eq!(res["resultType"], "complete");
    assert_eq!(res["supportedVersions"][0], MODERN_VERSION);
    assert!(
        res["supportedVersions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "2025-11-25")
    );
    assert!(
        res["capabilities"]["tools"].is_object() && res["capabilities"]["resources"].is_object()
    );
    assert!(
        res["capabilities"].get("prompts").is_none(),
        "prompts are not implemented, so not advertised"
    );
    assert!(
        res["capabilities"].get("extensions").is_none(),
        "tasks are not implemented, so not advertised"
    );
    assert_eq!(res["_meta"][META_SERVER_INFO]["name"], "codemcp-test");
}

#[tokio::test]
async fn modern_requests_are_stateless_and_carry_the_authenticated_principal() {
    let (s, _) = server();
    let r = s
        .handle(
            &ing(None),
            &modern(
                "tools/call",
                json!({"name":"echo","arguments":{"text":"hi"}}),
            ),
        )
        .await;
    let res = &r.body.unwrap()["result"];
    assert_eq!(res["isError"], false);
    assert_eq!(res["resultType"], "complete");
    assert_eq!(res["content"][0]["text"], "hi");
    assert_eq!(res["structuredContent"]["caller"], "alice");
    assert_eq!(res["structuredContent"]["era"], "Modern");
}

#[tokio::test]
async fn unsupported_modern_version_gets_32022_with_the_supported_list() {
    let (s, _) = server();
    let body = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{META_VERSION:"2031-01-01"}}})).unwrap();
    let r = s.handle(&ing(None), &body).await;
    assert_eq!((r.status, error_code(&r)), (400, -32022));
    let data = &r.body.unwrap()["error"]["data"];
    assert_eq!(data["requested"], "2031-01-01");
    assert_eq!(data["supported"][0], MODERN_VERSION);
}

#[tokio::test]
async fn mirrored_headers_must_match_the_body() {
    let (s, _) = server();
    let call = modern(
        "tools/call",
        json!({"name":"echo","arguments":{"text":"x"}}),
    );
    let bad_version = Ingress {
        headers: HeaderView {
            protocol_version: Some("2025-11-25"),
            ..Default::default()
        },
        ..ing(None)
    };
    assert_eq!(error_code(&s.handle(&bad_version, &call).await), -32020);
    let bad_method = Ingress {
        headers: HeaderView {
            method: Some("tools/list"),
            ..Default::default()
        },
        ..ing(None)
    };
    assert_eq!(error_code(&s.handle(&bad_method, &call).await), -32020);
    let bad_name = Ingress {
        headers: HeaderView {
            method: Some("tools/call"),
            name: Some("fail"),
            ..Default::default()
        },
        ..ing(None)
    };
    assert_eq!(error_code(&s.handle(&bad_name, &call).await), -32020);
    let good = Ingress {
        headers: HeaderView {
            protocol_version: Some(MODERN_VERSION),
            method: Some("tools/call"),
            name: Some("echo"),
        },
        ..ing(None)
    };
    assert_eq!(s.handle(&good, &call).await.status, 200);
    let strict = Ingress {
        require_mirrored_headers: true,
        ..ing(None)
    };
    assert_eq!(
        error_code(&s.handle(&strict, &call).await),
        -32020,
        "HTTP must send Mcp-Method"
    );
}

#[tokio::test]
async fn http_requires_the_name_header_and_reads_its_encoded_form() {
    let (s, _) = server();
    let call = |name: &str| {
        modern(
            "tools/call",
            json!({"name": name, "arguments": {"text": "x"}}),
        )
    };
    let with = |method: &'static str, name: Option<&'static str>, strict: bool| Ingress {
        headers: HeaderView {
            protocol_version: Some(MODERN_VERSION),
            method: Some(method),
            name,
        },
        require_mirrored_headers: strict,
        ..ing(None)
    };
    for (name, accepted) in [
        (Some("echo"), true),
        (Some("=?base64?ZWNobw==?="), true),  // echo
        (Some("=?base64?ZmFpbA==?="), false), // fail
        (Some("=?base64?%%%?="), false),
        (Some("=?base64?/w==?="), false), // not UTF-8
        (None, false),
    ] {
        let r = s
            .handle(&with("tools/call", name, true), &call("echo"))
            .await;
        assert_eq!(r.status, if accepted { 200 } else { 400 }, "{name:?}");
        if !accepted {
            assert_eq!(error_code(&r), -32020, "{name:?}");
        }
    }
    let read = modern("resources/read", json!({"uri": "codemcp://x"}));
    let r = s.handle(&with("resources/read", None, true), &read).await;
    assert_eq!(error_code(&r), -32020);
    // Methods without a name, and a body that lacks it, are not refused for the header.
    let list = modern("tools/list", json!({}));
    let r = s.handle(&with("tools/list", None, true), &list).await;
    assert_eq!(r.status, 200);
    let nameless = modern("tools/call", json!({}));
    let r = s.handle(&with("tools/call", None, true), &nameless).await;
    assert_eq!(error_code(&r), -32602);
    // A tunnel that forwards no headers is not HTTP.
    let r = s
        .handle(&with("tools/call", None, false), &call("echo"))
        .await;
    assert_eq!(r.status, 200);
}

#[tokio::test]
async fn a_legacy_request_with_an_unsupported_version_header_is_refused() {
    let (s, _) = server();
    let (sid, _) = legacy_session(&s, "2025-06-18").await;
    for (version, status) in [
        (None, 200),
        (Some("2025-06-18"), 200),
        (Some("2024-11-05"), 200),
        (Some("2019-01-01"), 400),
        (Some("nonsense"), 400),
    ] {
        let i = Ingress {
            headers: HeaderView {
                protocol_version: version,
                ..Default::default()
            },
            require_mirrored_headers: true,
            ..ing(Some(&sid))
        };
        let r = s.handle(&i, &legacy("tools/list", json!({}))).await;
        assert_eq!(r.status, status, "{version:?}");
    }
}

#[test]
fn a_session_in_use_outlives_a_flood_of_another_principal() {
    let s = SessionStore::default();
    let mine = s.create("alice", McpMode::Direct);
    s.mark_initialized(&mine, "alice").unwrap();
    let mut last = String::new();
    for _ in 0..256 {
        last = s.create("bob", McpMode::Direct);
        s.mark_initialized(&last, "bob").unwrap();
    }
    assert!(s.touch(&mine, "alice").is_ok());
    assert!(s.touch(&last, "bob").is_ok());

    // Many principals together still cannot grow the table.
    for n in 0..300 {
        s.create(&format!("p{n}"), McpMode::Direct);
    }
    assert_eq!(s.len(), 256);
}

#[test]
fn a_full_share_drops_the_session_unused_for_longest_and_no_handshake_under_way() {
    let s = SessionStore::default();
    let mut ids = Vec::new();
    for _ in 0..64 {
        let id = s.create("alice", McpMode::Direct);
        s.mark_initialized(&id, "alice").unwrap();
        ids.push(id);
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(s.touch(&ids[0], "alice").is_ok(), "the oldest is in use");
    let (one, two) = (
        s.create("alice", McpMode::Direct),
        s.create("alice", McpMode::Direct),
    );
    assert!(s.mark_initialized(&one, "alice").is_ok());
    assert!(s.mark_initialized(&two, "alice").is_ok());
    assert!(s.touch(&ids[0], "alice").is_ok());
    assert!(s.touch(&ids[1], "alice").is_err() && s.touch(&ids[2], "alice").is_err());
    assert!(s.touch(&ids[3], "alice").is_ok());
}

#[tokio::test]
async fn a_refused_argument_is_named_and_not_repeated() {
    let (s, _) = server();
    let long = "z".repeat(60_000);
    for bad in [json!({"a": &long}), json!([&long])] {
        let body = modern(
            "tools/call",
            json!({"name": "echo", "arguments": {"text": bad}}),
        );
        let r = s.handle(&ing(None), &body).await;
        let m = r.body.unwrap()["error"]["message"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(m.contains("/text") && m.contains("string"), "{m}");
        assert!(m.len() < 200 && !m.contains("zzz"), "{m}");
    }

    let edit = |op: Value, key: &str| json!({"type": "object", "properties": {"op": op, key: {"type": "string", "pattern": "^[0-9]+$"}}, "required": ["op", key], "additionalProperties": false});
    let pick = ToolDef {
        name: "pick".into(),
        title: "Pick".into(),
        description: "d".into(),
        input_schema: json!({"type": "object", "properties": {"edits": {"type": "array", "items": {"oneOf": [edit(json!({"const": "replace"}), "start"), edit(json!({"enum": ["before", "after"]}), "at")]}}}}),
        category: Category::Read,
    };
    let reg = Registry::new(vec![pick], vec![]).unwrap();
    let refused = |edit: Value| {
        let m = reg.validate("pick", &json!({"edits": [edit]})).unwrap_err();
        assert!(m.len() < 700 && !m.contains("zzz"), "{m}");
        m
    };
    // The alternative whose tag fits is the one that is explained.
    let m = refused(json!({"op": "replace", "start": &long}));
    assert!(m.starts_with("/edits/0/start"), "{m}");
    let m = refused(json!({"op": "after", "at": 5}));
    assert!(m.starts_with("/edits/0/at"), "{m}");
    let m = refused(json!({"op": &long, "start": "1"}));
    assert!(m.starts_with("/edits/0"), "{m}");
    // What is missing or unknown is still named, within the limit.
    let m = refused(json!({"op": "replace"}));
    assert!(m.contains("start"), "{m}");
    let names: serde_json::Map<String, Value> = (0..500)
        .map(|n| (format!("unknown{n}"), json!(1)))
        .chain([
            ("op".to_owned(), json!("replace")),
            ("start".to_owned(), json!("1")),
        ])
        .collect();
    let m = refused(Value::Object(names));
    assert!(m.contains("unknown0"), "{m}");
}

#[tokio::test]
async fn legacy_handshake_negotiates_the_requested_revision_and_requires_a_session() {
    let (s, _) = server();
    for v in ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] {
        let (_, res) = legacy_session(&s, v).await;
        assert_eq!(
            res["protocolVersion"], v,
            "server echoes a revision it serves"
        );
        assert!(res["capabilities"]["tools"].is_object());
        assert!(
            res.get("resultType").is_none(),
            "legacy results carry no resultType"
        );
    }
    // unknown / newer revision: server answers with its newest legacy revision, client decides
    let (_, res) = legacy_session(&s, "2099-01-01").await;
    assert_eq!(res["protocolVersion"], "2025-11-25");
    // a legacy request without a session id is refused, with a bogus one it is a 404
    let r = s.handle(&ing(None), &legacy("tools/list", json!({}))).await;
    assert_eq!((r.status, error_code(&r)), (400, -32600));
    let r = s
        .handle(&ing(Some("bogus")), &legacy("tools/list", json!({})))
        .await;
    assert_eq!((r.status, error_code(&r)), (404, -32001));
}

#[tokio::test]
async fn legacy_calls_work_after_initialized_and_not_before() {
    let (s, _) = server();
    let r = s
        .handle(
            &ing(None),
            &legacy("initialize", json!({"protocolVersion":"2025-06-18"})),
        )
        .await;
    let sid = r.session_id.unwrap();
    let early = s
        .handle(&ing(Some(&sid)), &legacy("tools/list", json!({})))
        .await;
    assert_eq!(
        early.status, 400,
        "initialized notification is required first"
    );
    let note =
        serde_json::to_vec(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})).unwrap();
    s.handle(&ing(Some(&sid)), &note).await;
    let list = s
        .handle(&ing(Some(&sid)), &legacy("tools/list", json!({})))
        .await;
    let tools = &list.body.unwrap()["result"]["tools"];
    assert_eq!(tools.as_array().unwrap().len(), 3);
    assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[2]["annotations"]["destructiveHint"], true);
    let call = s
        .handle(
            &ing(Some(&sid)),
            &legacy(
                "tools/call",
                json!({"name":"echo","arguments":{"text":"ok"}}),
            ),
        )
        .await;
    assert_eq!(
        call.body.unwrap()["result"]["structuredContent"]["era"],
        "Legacy"
    );
}

#[tokio::test]
async fn ending_every_session_of_a_principal_leaves_other_principals_alone() {
    let (s, _) = server();
    let (alice, _) = legacy_session(&s, "2025-11-25").await;
    let (alice2, _) = legacy_session(&s, "2025-11-25").await;
    assert_eq!(s.end_sessions_for("alice"), 2);
    for sid in [&alice, &alice2] {
        assert_eq!(
            s.handle(&ing(Some(sid)), &legacy("tools/list", json!({})))
                .await
                .status,
            404,
            "the revoked principal's sessions are gone"
        );
    }
    assert_eq!(s.end_sessions_for("alice"), 0);
    assert_eq!(s.end_sessions_for("nobody"), 0);
}

#[tokio::test]
async fn sessions_are_bound_to_their_principal_and_can_be_ended() {
    let (s, _) = server();
    let (sid, _) = legacy_session(&s, "2025-11-25").await;
    let mallory = Ingress {
        caller: "mallory",
        session: Some(&sid),
        ..ing(None)
    };
    let r = s.handle(&mallory, &legacy("tools/list", json!({}))).await;
    assert_eq!(r.status, 404, "another principal cannot use the session");
    assert!(!s.end_session(&sid, "mallory"));
    assert!(s.end_session(&sid, "alice"));
    assert_eq!(
        s.handle(&ing(Some(&sid)), &legacy("tools/list", json!({})))
            .await
            .status,
        404
    );
}

#[tokio::test]
async fn invalid_inputs_get_precise_json_rpc_errors() {
    let (s, backend) = server();
    let ctx = |t: &str, a: Value| modern("tools/call", json!({"name": t, "arguments": a}));
    assert_eq!(
        error_code(&s.handle(&ing(None), &ctx("nope", json!({}))).await),
        -32602
    );
    assert_eq!(
        error_code(&s.handle(&ing(None), &ctx("echo", json!({}))).await),
        -32602,
        "missing required"
    );
    assert_eq!(
        error_code(
            &s.handle(&ing(None), &ctx("echo", json!({"text":"x","extra":1})))
                .await
        ),
        -32602,
        "additionalProperties"
    );
    assert_eq!(
        error_code(
            &s.handle(
                &ing(None),
                &ctx("echo", json!({"text":"far too long for the limit"}))
            )
            .await
        ),
        -32602
    );
    assert_eq!(
        error_code(&s.handle(&ing(None), &ctx("echo", json!({"text": 5}))).await),
        -32602,
        "wrong type"
    );
    assert_eq!(
        backend.calls.load(Ordering::Relaxed),
        0,
        "invalid calls never reach the backend"
    );
    assert_eq!(
        error_code(&s.handle(&ing(None), b"{not json").await),
        -32700
    );
    assert_eq!(
        error_code(&s.handle(&ing(None), b"[{}]").await),
        -32600,
        "batches are not supported"
    );
    assert_eq!(
        error_code(
            &s.handle(&ing(None), br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#)
                .await
        ),
        -32600
    );
    assert_eq!(
        error_code(
            &s.handle(
                &ing(None),
                br#"{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}"#
            )
            .await
        ),
        -32600
    );
    let big = vec![b' '; MAX_REQUEST_BYTES + 1];
    assert_eq!(s.handle(&ing(None), &big).await.status, 413);
    let r = s
        .handle(&ing(None), &modern("tools/list", json!({"cursor":"abc"})))
        .await;
    assert_eq!(error_code(&r), -32602, "this server never issues cursors");
}

#[tokio::test]
async fn tool_failures_are_results_with_is_error_not_protocol_errors() {
    let (s, _) = server();
    let r = s
        .handle(
            &ing(None),
            &modern("tools/call", json!({"name":"fail","arguments":{}})),
        )
        .await;
    let res = &r.body.unwrap()["result"];
    assert_eq!(res["isError"], true);
    assert_eq!(res["structuredContent"]["error"]["code"], "NotActive");
    assert!(
        res["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("NotActive")
    );
}

#[tokio::test]
async fn unknown_methods_and_unimplemented_extensions_do_not_exist() {
    let (s, _) = server();
    for m in [
        "tasks/get",
        "tasks/update",
        "tasks/cancel",
        "prompts/list",
        "prompts/get",
        "subscriptions/listen",
        "completion/complete",
        "nope",
    ] {
        let r = s
            .handle(&ing(None), &modern(m, json!({"taskId":"t1"})))
            .await;
        assert_eq!((r.status, error_code(&r)), (404, -32601), "{m}");
    }
    // a client declaring the Tasks extension still never receives a task handle
    let body = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"text":"x"},
        "_meta":{META_VERSION:MODERN_VERSION, META_CAPABILITIES:{"extensions":{"io.modelcontextprotocol/tasks":{}}}}}})).unwrap();
    let r = s.handle(&ing(None), &body).await;
    assert_eq!(r.body.unwrap()["result"]["resultType"], "complete");
}

#[tokio::test]
async fn resources_use_era_specific_not_found_codes() {
    let (s, _) = server();
    let r = s
        .handle(
            &ing(None),
            &modern("resources/read", json!({"uri":"codemcp://x"})),
        )
        .await;
    assert_eq!(
        r.body.unwrap()["result"]["contents"][0]["uri"],
        "codemcp://x"
    );
    assert_eq!(
        error_code(
            &s.handle(
                &ing(None),
                &modern("resources/read", json!({"uri":"file:///etc/passwd"}))
            )
            .await
        ),
        -32602
    );
    let (sid, _) = legacy_session(&s, "2025-06-18").await;
    let r = s
        .handle(
            &ing(Some(&sid)),
            &legacy("resources/read", json!({"uri":"file:///etc/passwd"})),
        )
        .await;
    assert_eq!(error_code(&r), -32002);
    let r = s
        .handle(&ing(Some(&sid)), &legacy("resources/list", json!({})))
        .await;
    assert_eq!(
        r.body.unwrap()["result"]["resources"][0]["uri"],
        "codemcp://x"
    );
}

#[tokio::test]
async fn notifications_and_client_responses_are_accepted_without_a_body() {
    let (s, _) = server();
    let n = serde_json::to_vec(
        &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}),
    )
    .unwrap();
    assert_eq!(
        s.handle(&ing(None), &n).await,
        Reply {
            status: 202,
            body: None,
            session_id: None
        }
    );
    let resp = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":3,"result":{}})).unwrap();
    assert_eq!(s.handle(&ing(None), &resp).await.status, 202);
}

#[test]
fn registry_rejects_duplicates_and_non_object_schemas() {
    let t = |name: &'static str| ToolDef {
        name: name.into(),
        title: "t".into(),
        description: "d".into(),
        input_schema: json!({"type":"object"}),
        category: Category::Read,
    };
    assert!(Registry::new(vec![t("a"), t("a")], vec![]).is_err());
    let bad = ToolDef {
        input_schema: json!({"type":"string"}),
        ..t("b")
    };
    assert!(Registry::new(vec![bad], vec![]).is_err());
    let invalid = ToolDef {
        input_schema: json!({"type":"object","properties":{"x":{"type":"nonsense"}}}),
        ..t("c")
    };
    assert!(Registry::new(vec![invalid], vec![]).is_err());
}

#[tokio::test]
async fn scopes_hide_and_refuse_tools_and_resources_outside_the_credential() {
    let (s, backend) = server();
    let read_only = [Category::Read];
    let scoped = Ingress {
        scopes: Some(&read_only),
        ..ing(None)
    };
    let list = s.handle(&scoped, &modern("tools/list", json!({}))).await;
    let names: Vec<_> = list.body.unwrap()["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, ["echo"], "write tools are not even listed");

    let before = backend.calls.load(Ordering::Relaxed);
    let call = s
        .handle(
            &scoped,
            &modern("tools/call", json!({"name": "fail", "arguments": {}})),
        )
        .await;
    let result = call.body.unwrap()["result"].clone();
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"]["code"], "Forbidden");
    assert_eq!(
        backend.calls.load(Ordering::Relaxed),
        before,
        "an out-of-scope call never reaches the backend"
    );
    assert_eq!(
        *backend.refused.lock().unwrap(),
        [("fail".to_owned(), ErrorCode::ApprovalDenied)],
        "the owner can see that it was tried"
    );
    // A backend that limits the rate of refusals answers instead.
    let again = s
        .handle(
            &scoped,
            &modern("tools/call", json!({"name": "fail", "arguments": {}})),
        )
        .await;
    assert_eq!(
        again.body.unwrap()["result"]["structuredContent"]["error"]["code"],
        "RateLimited"
    );

    let none: [Category; 0] = [];
    let nothing = Ingress {
        scopes: Some(&none),
        ..ing(None)
    };
    let res = s
        .handle(
            &nothing,
            &modern("resources/read", json!({"uri": "codemcp://x"})),
        )
        .await;
    assert!(
        res.body.unwrap()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Forbidden")
    );
}

fn modern_with_tasks(method: &str, extra: Value, declare: bool) -> Vec<u8> {
    let mut caps = json!({});
    if declare {
        caps = json!({"extensions": {"io.modelcontextprotocol/tasks": {}}});
    }
    let mut params = json!({"_meta": {META_VERSION: MODERN_VERSION, META_CAPABILITIES: caps}});
    if let (Some(p), Some(e)) = (params.as_object_mut(), extra.as_object()) {
        p.extend(e.clone());
    }
    serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})).unwrap()
}

async fn call(s: &McpServer, who: &str, body: Vec<u8>) -> Value {
    let i = Ingress {
        caller: who,
        ..ing(None)
    };
    s.handle(&i, &body).await.body.unwrap()
}

#[tokio::test]
async fn task_handles_reach_only_clients_that_declared_the_extension() {
    let (s, _) = server_with(true);
    let with = call(
        &s,
        "alice",
        modern_with_tasks(
            "tools/call",
            json!({"name": "spawn", "arguments": {}}),
            true,
        ),
    )
    .await;
    assert_eq!(with["result"]["resultType"], "task");
    assert_eq!(
        (
            with["result"]["taskId"].as_str(),
            with["result"]["status"].as_str()
        ),
        (Some("agent-1"), Some("working"))
    );
    assert!(
        with["result"].get("content").is_none(),
        "a CreateTaskResult replaces the standard result"
    );
    // the same tool call without the extension is an ordinary result: never a task handle
    let without = call(
        &s,
        "alice",
        modern_with_tasks(
            "tools/call",
            json!({"name": "spawn", "arguments": {}}),
            false,
        ),
    )
    .await;
    assert_eq!(without["result"]["resultType"], "complete");
    assert_eq!(without["result"]["structuredContent"]["agentId"], "agent-1");
    assert!(without["result"].get("taskId").is_none());
    // legacy clients never see tasks either
    let init = s.handle(&ing(None), &serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}},"clientInfo":{"name":"t","version":"1"}}})).unwrap()).await;
    let sid = init.session_id.unwrap();
    s.handle(
        &ing(Some(&sid)),
        &serde_json::to_vec(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .unwrap(),
    )
    .await;
    let legacy = s.handle(&ing(Some(&sid)), &serde_json::to_vec(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"spawn","arguments":{}}})).unwrap()).await.body.unwrap();
    assert!(
        legacy["result"].get("taskId").is_none() && legacy["result"].get("resultType").is_none()
    );
    let legacy_tasks = s
        .handle(
            &ing(Some(&sid)),
            &serde_json::to_vec(
                &json!({"jsonrpc":"2.0","id":3,"method":"tasks/get","params":{"taskId":"agent-1"}}),
            )
            .unwrap(),
        )
        .await
        .body
        .unwrap();
    assert_eq!(legacy_tasks["error"]["code"], -32601);
}

#[tokio::test]
async fn task_methods_negotiate_authorize_and_hide_unknown_tasks() {
    let (s, _) = server_with(true);
    let get = |declare| modern_with_tasks("tasks/get", json!({"taskId": "agent-1"}), declare);
    let r = call(&s, "alice", get(true)).await;
    assert_eq!(
        (
            r["result"]["resultType"].as_str(),
            r["result"]["status"].as_str()
        ),
        (Some("complete"), Some("working"))
    );
    // missing capability: -32021 naming the extension
    let m = call(&s, "alice", get(false)).await;
    assert_eq!(m["error"]["code"], -32021);
    assert!(
        m["error"]["data"]["requiredCapabilities"]["extensions"]["io.modelcontextprotocol/tasks"]
            .is_object()
    );
    // another principal and an unknown id look identical
    let other = call(&s, "mallory", get(true)).await;
    let unknown = call(
        &s,
        "alice",
        modern_with_tasks("tasks/get", json!({"taskId": "nope"}), true),
    )
    .await;
    assert_eq!(other["error"]["code"], -32602);
    assert_eq!(other["error"], unknown["error"]);
    for method in ["tasks/update", "tasks/cancel"] {
        let ack = call(
            &s,
            "alice",
            modern_with_tasks(
                method,
                json!({"taskId": "agent-1", "inputResponses": {}}),
                true,
            ),
        )
        .await;
        assert_eq!(ack["result"], json!({"resultType": "complete"}), "{method}");
        assert_eq!(
            call(
                &s,
                "mallory",
                modern_with_tasks(method, json!({"taskId": "agent-1"}), true)
            )
            .await["error"]["code"],
            -32602
        );
    }
    assert_eq!(
        call(&s, "alice", modern_with_tasks("tasks/get", json!({}), true)).await["error"]["code"],
        -32602
    );
    // Mcp-Name must carry the task id on HTTP
    let body = get(true);
    let bad_name = Ingress {
        caller: "alice",
        headers: HeaderView {
            method: Some("tasks/get"),
            name: Some("other-task"),
            ..Default::default()
        },
        ..ing(None)
    };
    assert_eq!(
        s.handle(&bad_name, &body).await.body.unwrap()["error"]["code"],
        -32020
    );
    let good_name = Ingress {
        caller: "alice",
        headers: HeaderView {
            method: Some("tasks/get"),
            name: Some("agent-1"),
            ..Default::default()
        },
        ..ing(None)
    };
    assert!(s.handle(&good_name, &body).await.body.unwrap()["result"].is_object());
}

#[tokio::test]
async fn the_extension_is_advertised_only_when_tasks_really_exist() {
    for (tasks, expect) in [(true, true), (false, false)] {
        let (s, _) = server_with(tasks);
        let r = call(
            &s,
            "alice",
            modern_with_tasks("server/discover", json!({}), false),
        )
        .await;
        assert_eq!(
            r["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/tasks"].is_object(),
            expect
        );
    }
    let (s, _) = server_with(false);
    assert_eq!(
        call(
            &s,
            "alice",
            modern_with_tasks("tasks/get", json!({"taskId": "x"}), true)
        )
        .await["error"]["code"],
        -32601,
        "no backend support: the method does not exist"
    );
}

#[tokio::test]
async fn only_remote_ingresses_may_stand_a_chatgpt_conversation_id_in_for_the_session() {
    let (server, _) = server();
    let call = |transport: &'static str| {
        let ing = Ingress {
            transport,
            ..ing(None)
        };
        let body = modern(
            "tools/call",
            json!({"name": "echo", "arguments": {"text": "x"}}),
        );
        // the conversation id sits in the request metadata, where ChatGPT (not the model) puts it
        let mut v: Value = serde_json::from_slice(&body).unwrap();
        v["params"]["_meta"]["openai/session"] = json!("conv-123");
        let raw = serde_json::to_vec(&v).unwrap();
        let server = &server;
        async move { server.handle(&ing, &raw).await }
    };
    for transport in [
        "openai-tunnel",
        "oauth",
        "cloudflare-named",
        "cloudflare-quick",
    ] {
        let via = call(transport).await;
        assert_eq!(
            via.body.unwrap()["result"]["structuredContent"]["session"],
            json!("openai:conv-123"),
            "{transport}"
        );
    }
    // the local endpoint ignores the metadata: a local process cannot choose its own session binding
    let via_local = call("local-http").await;
    assert_eq!(
        via_local.body.unwrap()["result"]["structuredContent"]["session"],
        Value::Null
    );
}

fn complete_topics(argument: &str, typed: &str) -> Vec<String> {
    if argument != "topic" {
        return Vec::new();
    }
    (0..150)
        .map(|i| format!("guide-{i:03}"))
        .chain(["other".to_owned()])
        .filter(|g| g.starts_with(typed))
        .collect()
}

fn templated(complete: bool) -> (McpServer, Arc<TestBackend>) {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
        reads: AtomicUsize::new(0),
        refused: std::sync::Mutex::default(),
        tasks: false,
    });
    let reg = Registry::new(
        vec![ToolDef {
            name: "echo".into(),
            title: "Echo".into(),
            description: "echo".into(),
            input_schema: json!({"type":"object"}),
            category: Category::Read,
        }],
        vec![
            ResourceDef {
                uri: "codemcp://",
                name: "index",
                description: "index",
                mime_type: "text/markdown",
            },
            ResourceDef {
                uri: "codemcp://git/diff",
                name: "diff",
                description: "diff",
                mime_type: "text/x-diff",
            },
            ResourceDef {
                uri: "codemcp://help/index",
                name: "help",
                description: "help",
                mime_type: "text/markdown",
            },
        ],
    )
    .unwrap()
    .with_resource_templates(vec![
        ResourceTemplateDef {
            uri_template: "codemcp://processes/{processId}",
            name: "process",
            description: "p",
            mime_type: "application/json",
            completer: None,
        },
        ResourceTemplateDef {
            uri_template: "codemcp://processes/{processId}/output",
            name: "output",
            description: "o",
            mime_type: "text/plain",
            completer: None,
        },
        ResourceTemplateDef {
            uri_template: "codemcp://skills/{name}/{+path}",
            name: "skill file",
            description: "f",
            mime_type: "text/plain",
            completer: None,
        },
        ResourceTemplateDef {
            uri_template: "codemcp://help/{+topic}",
            name: "help",
            description: "h",
            mime_type: "text/markdown",
            completer: complete.then_some(complete_topics as Completer),
        },
    ])
    .unwrap();
    (
        McpServer::new(reg, backend.clone(), "codemcp-test", "9.9.9", "hello"),
        backend,
    )
}

#[tokio::test]
async fn fixed_resources_and_templates_are_listed_apart_in_both_eras() {
    let (s, _) = templated(false);
    let m = s
        .handle(&ing(None), &modern("resources/list", json!({})))
        .await
        .body
        .unwrap();
    let uris: Vec<_> = m["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        ["codemcp://", "codemcp://git/diff", "codemcp://help/index"]
    );
    assert_eq!(m["result"]["ttlMs"], 60_000);
    let t = s
        .handle(&ing(None), &modern("resources/templates/list", json!({})))
        .await
        .body
        .unwrap();
    let tpl: Vec<_> = t["result"]["resourceTemplates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uriTemplate"].as_str().unwrap())
        .collect();
    assert_eq!(
        tpl,
        [
            "codemcp://processes/{processId}",
            "codemcp://processes/{processId}/output",
            "codemcp://skills/{name}/{+path}",
            "codemcp://help/{+topic}"
        ]
    );
    assert_eq!(
        t["result"]["resourceTemplates"][1]["mimeType"],
        "text/plain"
    );
    let (sid, _) = legacy_session(&s, "2025-06-18").await;
    let l = s
        .handle(
            &ing(Some(&sid)),
            &legacy("resources/templates/list", json!({})),
        )
        .await
        .body
        .unwrap();
    assert_eq!(
        l["result"]["resourceTemplates"].as_array().unwrap().len(),
        4
    );
    assert!(
        l["result"].get("ttlMs").is_none(),
        "the legacy era carries no caching hints"
    );
}

#[tokio::test]
async fn a_read_needs_a_registered_fixed_resource_or_an_anchored_template_instance() {
    let (s, backend) = templated(false);
    for ok_uri in [
        "codemcp://",
        "codemcp://git/diff",
        "codemcp://processes/p1",
        "codemcp://processes/p1/output",
        "codemcp://skills/release/a/b/c.md",
        "codemcp://help/agents/managed",
    ] {
        let r = s
            .handle(
                &ing(None),
                &modern("resources/read", json!({"uri": ok_uri})),
            )
            .await
            .body
            .unwrap();
        assert_eq!(r["result"]["contents"][0]["uri"], ok_uri, "{ok_uri}");
    }
    let before = backend.reads.load(Ordering::Relaxed);
    for bad_uri in [
        "codemcp://processes",
        "codemcp://processes/p1/stdin",
        "codemcp://processes/p1/output/x",
        "codemcp://processes/p%31",
        "codemcp://processes/%2e%2e/output",
        "codemcp://processes/../output",
        "codemcp://processes//output",
        "codemcp://processes/p1?x=1",
        "codemcp://processes/p1#x",
        "codemcp://processes/p\\1",
        "codemcp://processes/p1/",
        "codemcp://skills/release",
        "codemcp://git/diff/extra",
        "codemcp://git/{x}",
        "codemcp:///",
        "codemcp://Git/diff",
        "CODEMCP://git/diff",
        "codemcp://user@host/x",
        "codemcp://processes/p\u{0}1",
        "codemcp://processes/p\u{202e}1",
        "file:///etc/passwd",
        "http://127.0.0.1/",
        "",
    ] {
        let r = s
            .handle(
                &ing(None),
                &modern("resources/read", json!({"uri": bad_uri})),
            )
            .await;
        assert_eq!(error_code(&r), -32602, "{bad_uri:?}");
    }
    let long = format!("codemcp://processes/{}", "a".repeat(300));
    assert_eq!(
        error_code(
            &s.handle(&ing(None), &modern("resources/read", json!({"uri": long})))
                .await
        ),
        -32602
    );
    assert_eq!(
        backend.reads.load(Ordering::Relaxed),
        before,
        "a refused URI never reaches the backend"
    );
}

#[tokio::test]
async fn unknown_foreign_and_expired_objects_fail_alike_and_other_failures_stay_visible() {
    let (s, _) = templated(false);
    let missing = s
        .handle(
            &ing(None),
            &modern(
                "resources/read",
                json!({"uri": "codemcp://processes/missing"}),
            ),
        )
        .await;
    let unmatched = s
        .handle(
            &ing(None),
            &modern("resources/read", json!({"uri": "codemcp://nothing/x"})),
        )
        .await;
    let mut a = missing.body.unwrap()["error"].clone();
    let mut b = unmatched.body.unwrap()["error"].clone();
    assert_eq!(a["message"], "resource not found");
    assert!(a["data"]["uri"].is_string());
    a["data"] = Value::Null;
    b["data"] = Value::Null;
    assert_eq!(a, b, "the backing store's wording never reaches the client");
    let (sid, _) = legacy_session(&s, "2025-06-18").await;
    let r = s
        .handle(
            &ing(Some(&sid)),
            &legacy(
                "resources/read",
                json!({"uri": "codemcp://processes/missing"}),
            ),
        )
        .await;
    assert_eq!(error_code(&r), -32002);
    let boom = s
        .handle(
            &ing(None),
            &modern("resources/read", json!({"uri": "codemcp://processes/boom"})),
        )
        .await;
    let msg = boom.body.unwrap()["error"]["message"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(msg.contains("Internal"), "{msg}");
}

#[tokio::test]
async fn a_credential_without_the_read_scope_sees_and_reads_no_resources() {
    let (s, backend) = templated(true);
    let write_only = [Category::Write];
    let scoped = Ingress {
        scopes: Some(&write_only),
        ..ing(None)
    };
    let list = s
        .handle(&scoped, &modern("resources/list", json!({})))
        .await
        .body
        .unwrap();
    assert_eq!(list["result"]["resources"].as_array().unwrap().len(), 0);
    let tpl = s
        .handle(&scoped, &modern("resources/templates/list", json!({})))
        .await
        .body
        .unwrap();
    assert_eq!(
        tpl["result"]["resourceTemplates"].as_array().unwrap().len(),
        0
    );
    let r = s
        .handle(
            &scoped,
            &modern("resources/read", json!({"uri": "codemcp://processes/p1"})),
        )
        .await
        .body
        .unwrap();
    assert!(
        r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Forbidden")
    );
    let c = s
        .handle(&scoped, &modern("completion/complete", json!({"ref": {"type": "ref/resource", "uri": "codemcp://help/{+topic}"}, "argument": {"name": "topic", "value": ""}})))
        .await
        .body
        .unwrap();
    assert!(
        c["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Forbidden")
    );
    assert_eq!(backend.reads.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn completion_is_offered_only_when_a_template_can_answer_and_stays_bounded() {
    let (none, _) = templated(false);
    let d = none
        .handle(&ing(None), &modern("server/discover", json!({})))
        .await
        .body
        .unwrap();
    assert!(d["result"]["capabilities"].get("completions").is_none());
    assert_eq!(
        error_code(
            &none
                .handle(&ing(None), &modern("completion/complete", json!({})))
                .await
        ),
        -32601
    );

    let (s, _) = templated(true);
    let d = s
        .handle(&ing(None), &modern("server/discover", json!({})))
        .await
        .body
        .unwrap();
    assert!(d["result"]["capabilities"]["completions"].is_object());
    let ask = |typed: &str, name: &str, uri: &str| {
        modern(
            "completion/complete",
            json!({"ref": {"type": "ref/resource", "uri": uri}, "argument": {"name": name, "value": typed}}),
        )
    };
    let r = s
        .handle(&ing(None), &ask("", "topic", "codemcp://help/{+topic}"))
        .await
        .body
        .unwrap();
    let c = &r["result"]["completion"];
    assert_eq!(
        c["values"].as_array().unwrap().len(),
        100,
        "at most 100 candidates"
    );
    assert_eq!(c["total"], 151);
    assert_eq!(c["hasMore"], true);
    let r = s
        .handle(&ing(None), &ask("oth", "topic", "codemcp://help/{+topic}"))
        .await
        .body
        .unwrap();
    assert_eq!(r["result"]["completion"]["values"], json!(["other"]));
    let r = s
        .handle(
            &ing(None),
            &ask("x", "processId", "codemcp://processes/{processId}"),
        )
        .await
        .body
        .unwrap();
    assert_eq!(
        r["result"]["completion"]["values"],
        json!([]),
        "a template without a completer reveals nothing"
    );
    let r = s
        .handle(&ing(None), &ask("x", "topic", "codemcp://help/index"))
        .await
        .body
        .unwrap();
    assert_eq!(r["result"]["completion"]["values"], json!([]));
    let long = "a".repeat(300);
    assert_eq!(
        error_code(
            &s.handle(&ing(None), &ask(&long, "topic", "codemcp://help/{+topic}"))
                .await
        ),
        -32602
    );
    let prompt = modern(
        "completion/complete",
        json!({"ref": {"type": "ref/prompt", "name": "x"}, "argument": {"name": "a", "value": ""}}),
    );
    assert_eq!(error_code(&s.handle(&ing(None), &prompt).await), -32602);
}

#[tokio::test]
async fn subscriptions_and_list_changes_are_not_advertised_or_accepted() {
    let (s, _) = templated(true);
    let d = s
        .handle(&ing(None), &modern("server/discover", json!({})))
        .await
        .body
        .unwrap();
    assert_eq!(
        d["result"]["capabilities"]["resources"],
        json!({"subscribe": false, "listChanged": false})
    );
    for m in ["subscriptions/listen", "resources/subscribe"] {
        assert_eq!(
            error_code(
                &s.handle(&ing(None), &modern(m, json!({"uri": "codemcp://git/diff"})))
                    .await
            ),
            -32601,
            "{m}"
        );
    }
    let (sid, _) = legacy_session(&s, "2025-06-18").await;
    for m in ["resources/subscribe", "resources/unsubscribe"] {
        assert_eq!(
            error_code(
                &s.handle(
                    &ing(Some(&sid)),
                    &legacy(m, json!({"uri": "codemcp://git/diff"}))
                )
                .await
            ),
            -32601,
            "{m}"
        );
    }
}

#[test]
fn the_registry_rejects_malformed_duplicate_and_ambiguous_resource_definitions() {
    let tools = || {
        vec![ToolDef {
            name: "echo".into(),
            title: "Echo".into(),
            description: "echo".into(),
            input_schema: json!({"type":"object"}),
            category: Category::Read,
        }]
    };
    let fixed = |uri| {
        vec![ResourceDef {
            uri,
            name: "x",
            description: "x",
            mime_type: "text/plain",
        }]
    };
    let tpl = |t| ResourceTemplateDef {
        uri_template: t,
        name: "t",
        description: "t",
        mime_type: "text/plain",
        completer: None,
    };
    for malformed in [
        "codemcp://a/%2e",
        "http://x/y",
        "codemcp://a//b",
        "codemcp://a/b?c",
        "codemcp://A/b",
    ] {
        assert!(
            Registry::new(tools(), fixed(malformed))
                .unwrap()
                .with_resource_templates(vec![])
                .is_err(),
            "{malformed}"
        );
    }
    let dup = vec![
        ResourceDef {
            uri: "codemcp://a/b",
            name: "x",
            description: "x",
            mime_type: "text/plain",
        },
        ResourceDef {
            uri: "codemcp://a/b",
            name: "y",
            description: "y",
            mime_type: "text/plain",
        },
    ];
    assert!(
        Registry::new(tools(), dup)
            .unwrap()
            .with_resource_templates(vec![])
            .is_err()
    );
    let r = || Registry::new(tools(), vec![]).unwrap();
    assert!(
        r().with_resource_templates(vec![tpl("codemcp://a/{x}"), tpl("codemcp://a/{y}")])
            .is_err()
    );
    assert!(
        r().with_resource_templates(vec![tpl("codemcp://a/{x}"), tpl("codemcp://a/b")])
            .is_err()
    );
    assert!(
        r().with_resource_templates(vec![tpl("codemcp://a/{+x}"), tpl("codemcp://a/b/c")])
            .is_err()
    );
    assert!(
        r().with_resource_templates(vec![tpl("codemcp://a/{+x}/b")])
            .is_err()
    );
    assert!(
        r().with_resource_templates(vec![tpl("codemcp://a/{x y}")])
            .is_err()
    );
    assert!(
        r().with_resource_templates(vec![
            tpl("codemcp://a/{x}"),
            tpl("codemcp://a/{x}/b"),
            tpl("codemcp://b/{x}")
        ])
        .is_ok()
    );
    assert_eq!(parse_resource_uri("codemcp://a/b").unwrap().0, "a");
    assert!(parse_resource_uri(&format!("codemcp://a/{}", "b".repeat(300))).is_none());
}
