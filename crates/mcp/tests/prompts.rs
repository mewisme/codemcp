//! `prompts/list` and `prompts/get` in both protocol eras. The backend is a labelled test double that renders a fixed text
//! and counts calls, so the tests are about advertisement, validation, scope gating and wire shape.
#![allow(missing_docs)]

use codemcp_mcp::*;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Double {
    gets: AtomicUsize,
    fail: bool,
}

impl Backend for Double {
    fn call_tool<'a>(
        &'a self,
        _: &'a CallCtx,
        _: &'a ToolDef,
        _: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>> {
        Box::pin(async {
            Err(ToolFailure {
                code: "NotActive".into(),
                message: "none".into(),
            })
        })
    }
    fn read_resource<'a>(
        &'a self,
        _: &'a CallCtx,
        _: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>> {
        Box::pin(async {
            Err(ToolFailure {
                code: "InvalidRequest".into(),
                message: "none".into(),
            })
        })
    }
    fn get_prompt<'a>(
        &'a self,
        _: &'a CallCtx,
        p: &'a PromptDef,
        args: &'a serde_json::Map<String, Value>,
    ) -> BoxFuture<'a, Result<PromptOutput, ToolFailure>> {
        self.gets.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            if self.fail {
                return Err(ToolFailure {
                    code: "Internal".into(),
                    message: "boom".into(),
                });
            }
            Ok(PromptOutput {
                description: p.description.to_owned(),
                messages: vec![
                    json!({"role": "user", "content": {"type": "text", "text": format!("{} {}", p.name, args.get("focus").and_then(Value::as_str).unwrap_or("-"))}}),
                ],
            })
        })
    }
}

fn prompt_defs() -> Vec<PromptDef> {
    vec![
        PromptDef {
            name: "review",
            title: "Review",
            description: "Review things",
            arguments: vec![PromptArgDef {
                name: "focus",
                description: "Scope",
                required: false,
            }],
        },
        PromptDef {
            name: "need",
            title: "Need",
            description: "Needs an argument",
            arguments: vec![PromptArgDef {
                name: "focus",
                description: "Scope",
                required: true,
            }],
        },
        PromptDef {
            name: "plain",
            title: "Plain",
            description: "No arguments",
            arguments: vec![],
        },
    ]
}

fn tool() -> ToolDef {
    ToolDef {
        name: "echo".into(),
        title: "Echo".into(),
        description: "echo".into(),
        input_schema: json!({"type": "object"}),
        category: Category::Read,
    }
}

fn server(fail: bool, with_prompts: bool) -> (McpServer, Arc<Double>) {
    let backend = Arc::new(Double {
        gets: AtomicUsize::new(0),
        fail,
    });
    let mut reg = Registry::new(vec![tool()], vec![]).unwrap();
    if with_prompts {
        reg = reg.with_prompts(prompt_defs()).unwrap();
    }
    (McpServer::new(reg, backend.clone(), "t", "1", "i"), backend)
}

fn ing<'a>(session: Option<&'a str>, scopes: Option<&'a [Category]>) -> Ingress<'a> {
    Ingress {
        caller: "alice",
        transport: "test",
        session,
        headers: HeaderView::default(),
        require_mirrored_headers: false,
        scopes,
    }
}

fn modern(method: &str, extra: Value) -> Vec<u8> {
    let mut params = json!({"_meta": {META_VERSION: MODERN_VERSION, "io.modelcontextprotocol/clientInfo": {"name": "t", "version": "1"}, META_CAPABILITIES: {}}});
    params
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
        .unwrap()
}

fn legacy(method: &str, params: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}))
        .unwrap()
}

async fn legacy_session(s: &McpServer) -> String {
    let r = s.handle(&ing(None, None), &legacy("initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}))).await;
    let id = r.session_id.clone().unwrap();
    s.handle(
        &ing(Some(&id), None),
        &serde_json::to_vec(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .unwrap(),
    )
    .await;
    id
}

fn code(r: &Reply) -> i64 {
    r.body.as_ref().unwrap()["error"]["code"].as_i64().unwrap()
}

fn result(r: &Reply) -> &Value {
    &r.body.as_ref().unwrap()["result"]
}

#[tokio::test]
async fn prompts_are_advertised_in_both_eras_only_when_registered() {
    for with in [true, false] {
        let (s, _) = server(false, with);
        let d = s
            .handle(&ing(None, None), &modern("server/discover", json!({})))
            .await;
        assert_eq!(result(&d)["capabilities"].get("prompts").is_some(), with);
        let i = s
            .handle(
                &ing(None, None),
                &legacy("initialize", json!({"protocolVersion": "2025-11-25"})),
            )
            .await;
        assert_eq!(result(&i)["capabilities"].get("prompts").is_some(), with);
        if with {
            assert_eq!(
                result(&d)["capabilities"]["prompts"],
                json!({"listChanged": false})
            );
            assert_eq!(
                result(&i)["capabilities"]["prompts"],
                json!({"listChanged": false})
            );
        } else {
            let r = s
                .handle(&ing(None, None), &modern("prompts/list", json!({})))
                .await;
            assert_eq!((r.status, code(&r)), (404, -32601));
        }
    }
}

#[tokio::test]
async fn list_has_the_spec_shape_per_era_and_is_deterministic() {
    let (s, _) = server(false, true);
    let m = s
        .handle(&ing(None, None), &modern("prompts/list", json!({})))
        .await;
    let res = result(&m);
    assert_eq!(res["resultType"], "complete");
    assert_eq!(res["cacheScope"], "private");
    assert!(res["ttlMs"].as_u64().is_some());
    let names: Vec<_> = res["prompts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["review", "need", "plain"]);
    assert_eq!(res["prompts"][0]["title"], "Review");
    assert_eq!(
        res["prompts"][0]["arguments"],
        json!([{"name": "focus", "description": "Scope", "required": false}])
    );
    assert!(
        res["prompts"][2].get("arguments").is_none(),
        "no arguments key when there are none"
    );
    assert!(res.get("nextCursor").is_none());

    let sid = legacy_session(&s).await;
    let l = s
        .handle(&ing(Some(&sid), None), &legacy("prompts/list", json!({})))
        .await;
    let res = result(&l);
    assert!(
        res.get("resultType").is_none() && res.get("ttlMs").is_none(),
        "legacy results carry no modern fields"
    );
    assert_eq!(res["prompts"], result(&m)["prompts"]);
    let again = s
        .handle(&ing(None, None), &modern("prompts/list", json!({})))
        .await;
    assert_eq!(again.body, m.body);
}

#[tokio::test]
async fn get_returns_user_messages_and_validates_arguments_precisely() {
    let (s, backend) = server(false, true);
    let ok = s
        .handle(
            &ing(None, None),
            &modern(
                "prompts/get",
                json!({"name": "review", "arguments": {"focus": "src/auth"}}),
            ),
        )
        .await;
    let res = result(&ok);
    assert_eq!(res["resultType"], "complete");
    assert_eq!(res["description"], "Review things");
    assert_eq!(res["messages"][0]["role"], "user");
    assert_eq!(
        res["messages"][0]["content"],
        json!({"type": "text", "text": "review src/auth"})
    );
    let no_args = s
        .handle(
            &ing(None, None),
            &modern("prompts/get", json!({"name": "plain"})),
        )
        .await;
    assert!(no_args.body.as_ref().unwrap().get("result").is_some());
    let before = backend.gets.load(Ordering::Relaxed);

    let bad = [
        json!({}),
        json!({"name": 5}),
        json!({"name": "nope"}),
        json!({"name": "need"}),
        json!({"name": "need", "arguments": {}}),
        json!({"name": "review", "arguments": {"other": "x"}}),
        json!({"name": "review", "arguments": {"focus": 1}}),
        json!({"name": "review", "arguments": ["x"]}),
        json!({"name": "review", "arguments": {"focus": "x".repeat(MAX_PROMPT_ARG_BYTES + 1)}}),
        json!({"name": "plain", "arguments": {"focus": "x"}}),
    ];
    for params in bad {
        let r = s
            .handle(&ing(None, None), &modern("prompts/get", params.clone()))
            .await;
        assert_eq!(code(&r), -32602, "{params}");
        assert!(r.body.as_ref().unwrap().get("result").is_none());
    }
    assert_eq!(
        backend.gets.load(Ordering::Relaxed),
        before,
        "invalid requests never reach the backend"
    );

    let sid = legacy_session(&s).await;
    let l = s
        .handle(
            &ing(Some(&sid), None),
            &legacy(
                "prompts/get",
                json!({"name": "review", "arguments": {"focus": "x"}}),
            ),
        )
        .await;
    assert_eq!(result(&l)["messages"][0]["content"]["text"], "review x");
    assert!(result(&l).get("resultType").is_none());
    let e = s
        .handle(
            &ing(Some(&sid), None),
            &legacy("prompts/get", json!({"name": "ghost"})),
        )
        .await;
    assert_eq!(code(&e), -32602);
}

#[tokio::test]
async fn a_credential_without_read_sees_nothing_and_reaches_nothing() {
    let (s, backend) = server(false, true);
    let write_only = [Category::Write];
    let l = s
        .handle(
            &ing(None, Some(&write_only)),
            &modern("prompts/list", json!({})),
        )
        .await;
    assert_eq!(result(&l)["prompts"], json!([]));
    let g = s
        .handle(
            &ing(None, Some(&write_only)),
            &modern("prompts/get", json!({"name": "plain"})),
        )
        .await;
    assert_eq!(code(&g), -32603);
    assert_eq!(backend.gets.load(Ordering::Relaxed), 0);
    let read = [Category::Read];
    let ok = s
        .handle(
            &ing(None, Some(&read)),
            &modern("prompts/get", json!({"name": "plain"})),
        )
        .await;
    assert!(ok.body.unwrap().get("result").is_some());
}

#[tokio::test]
async fn cursors_are_refused_because_none_is_ever_issued() {
    let (s, _) = server(false, true);
    let r = s
        .handle(
            &ing(None, None),
            &modern("prompts/list", json!({"cursor": "abc"})),
        )
        .await;
    assert_eq!(code(&r), -32602);
}

#[tokio::test]
async fn modern_mirrored_headers_are_checked_for_prompts_get() {
    let (s, _) = server(false, true);
    let body = modern("prompts/get", json!({"name": "plain"}));
    let mut i = ing(None, None);
    i.headers = HeaderView {
        protocol_version: Some(MODERN_VERSION),
        method: Some("prompts/get"),
        name: Some("plain"),
    };
    assert!(
        s.handle(&i, &body)
            .await
            .body
            .unwrap()
            .get("result")
            .is_some()
    );
    i.headers.name = Some("review");
    assert_eq!(code(&s.handle(&i, &body).await), -32020);
    i.headers.name = Some("plain");
    i.headers.method = Some("prompts/list");
    assert_eq!(code(&s.handle(&i, &body).await), -32020);
    let mut strict = ing(None, None);
    strict.require_mirrored_headers = true;
    assert_eq!(
        code(&s.handle(&strict, &body).await),
        -32020,
        "HTTP must mirror Mcp-Method"
    );
}

#[tokio::test]
async fn backend_failures_are_protocol_errors_not_empty_prompts() {
    let (s, _) = server(true, true);
    let r = s
        .handle(
            &ing(None, None),
            &modern("prompts/get", json!({"name": "plain"})),
        )
        .await;
    assert_eq!(code(&r), -32603);
    assert!(
        r.body.unwrap()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("boom")
    );
}

#[tokio::test]
async fn legacy_prompt_calls_need_an_initialized_session() {
    let (s, _) = server(false, true);
    let r = s
        .handle(&ing(None, None), &legacy("prompts/list", json!({})))
        .await;
    assert_eq!(code(&r), -32600);
}

#[test]
fn registry_rejects_malformed_prompt_definitions() {
    let base = || Registry::new(vec![tool()], vec![]).unwrap();
    let p = |name: &'static str, args: Vec<&'static str>| PromptDef {
        name,
        title: "t",
        description: "d",
        arguments: args
            .into_iter()
            .map(|a| PromptArgDef {
                name: a,
                description: "d",
                required: false,
            })
            .collect(),
    };
    assert!(
        base()
            .with_prompts(vec![p("a", vec![]), p("a", vec![])])
            .is_err(),
        "duplicate prompt"
    );
    assert!(
        base().with_prompts(vec![p("Bad", vec![])]).is_err(),
        "uppercase name"
    );
    assert!(base().with_prompts(vec![p("has-dash", vec![])]).is_err());
    assert!(base().with_prompts(vec![p("", vec![])]).is_err());
    assert!(
        base().with_prompts(vec![p("a", vec!["x", "x"])]).is_err(),
        "duplicate argument"
    );
    assert!(base().with_prompts(vec![p("a", vec!["X"])]).is_err());
    assert!(base().with_prompts(vec![p("a_1", vec!["x_y"])]).is_ok());
}

#[tokio::test]
async fn aggregate_argument_size_is_bounded() {
    let backend = Arc::new(Double {
        gets: AtomicUsize::new(0),
        fail: false,
    });
    let args: Vec<PromptArgDef> = ["a", "b", "c", "d", "e"]
        .into_iter()
        .map(|n| PromptArgDef {
            name: n,
            description: "d",
            required: false,
        })
        .collect();
    let reg = Registry::new(vec![tool()], vec![])
        .unwrap()
        .with_prompts(vec![PromptDef {
            name: "many",
            title: "m",
            description: "d",
            arguments: args,
        }])
        .unwrap();
    let s = McpServer::new(reg, backend, "t", "1", "i");
    let big = "x".repeat(MAX_PROMPT_ARG_BYTES);
    let r = s.handle(&ing(None, None), &modern("prompts/get", json!({"name": "many", "arguments": {"a": big, "b": big, "c": big, "d": big, "e": big}}))).await;
    assert_eq!(code(&r), -32602);
}
