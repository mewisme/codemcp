#![allow(missing_docs)]
//! Anthropic Messages adapter against the labelled local test double (tests/support).

mod support;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use codemcp_llm_api::{
    AnthropicMessages, CancellationToken, Config, ContentBlock, ErrorClass, Message, ModelClient,
    Request, StopReason, StreamEvent, ToolSpec, Usage,
};
use serde_json::json;
use std::time::Duration;
use support::{Part, Reply, Server, sse_events};

fn cfg(server: &Server) -> Config {
    let mut c = Config::new(server.base(), "sk-ant-TESTKEY-0123456789");
    c.use_system_proxy = false;
    c
}

fn req() -> Request {
    let mut r = Request::new("any-model");
    r.max_output_tokens = Some(1024);
    r.system = Some("be brief".into());
    r.messages = vec![Message::user_text("weather in Paris and the time?")];
    r.tools = vec![
        ToolSpec {
            name: "get_weather".into(),
            description: "weather".into(),
            input_schema: json!({"type":"object","properties":{"location":{"type":"string"}}}),
        },
        ToolSpec {
            name: "get_time".into(),
            description: "time".into(),
            input_schema: json!({"type":"object"}),
        },
    ];
    r
}

fn tool_stream() -> String {
    sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"msg_1","model":"served-model","role":"assistant","content":[],"usage":{"input_tokens":25,"cache_read_input_tokens":3,"output_tokens":1}}}"#,
        ),
        ("ping", r#"{"type":"ping"}"#),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there \u00e9\ud83d\ude00"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":0}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"loc"}}"#,
        ),
        ("future_event", r#"{"type":"future_event","x":1}"#),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"ation\":\"Par"}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"is\"}"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":1}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_2","name":"get_time","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"tz\":"}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"UTC\"}"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":2}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":40}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ])
}

#[tokio::test]
async fn parallel_tool_calls_assemble_and_tool_results_are_shaped() {
    let server = Server::start(vec![
        Reply::sse_split(&tool_stream(), 7).header("request-id", "req_abc"),
        Reply::sse(&sse_events(&[
            ("message_start", r#"{"type":"message_start","message":{"id":"msg_2","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#),
            ("content_block_start", r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"done"}}"#),
            ("content_block_stop", r#"{"type":"content_block_stop","index":0}"#),
            ("message_delta", r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}"#),
            ("message_stop", r#"{"type":"message_stop"}"#),
        ])),
    ])
    .await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let mut request = req();
    request.parallel_tool_calls = Some(false);
    request.effort = Some("some-vendor-level".into());
    request.thinking = Some(codemcp_llm_api::ThinkingConfig {
        mode: "adaptive".into(),
        budget_tokens: None,
        display: Some("summarized".into()),
    });
    let done = client.complete(&request, &cancel).await.unwrap();

    assert_eq!(done.stop_reason, StopReason::ToolUse);
    assert_eq!(done.response_id.as_deref(), Some("msg_1"));
    assert_eq!(done.model.as_deref(), Some("served-model"));
    assert_eq!(
        done.usage,
        Usage {
            input: 25,
            output: 40,
            cache_read: 3,
            cache_write: 0,
            reasoning: 0
        }
    );
    assert!(done.invalid_tool_calls.is_empty());
    assert_eq!(
        done.message.content,
        vec![
            ContentBlock::text("Hello there \u{e9}\u{1f600}"),
            ContentBlock::ToolUse {
                id: "toolu_1".into(),
                name: "get_weather".into(),
                input: json!({"location": "Paris"}),
                item_id: None
            },
            ContentBlock::ToolUse {
                id: "toolu_2".into(),
                name: "get_time".into(),
                input: json!({"tz": "UTC"}),
                item_id: None
            },
        ]
    );

    // Request 1 shape.
    let r1 = &server.requests()[0];
    assert_eq!(r1.method, "POST");
    assert_eq!(r1.path, "/v1/messages");
    assert_eq!(r1.header("x-api-key"), Some("sk-ant-TESTKEY-0123456789"));
    assert_eq!(r1.header("anthropic-version"), Some("2023-06-01"));
    assert_eq!(r1.header("content-type"), Some("application/json"));
    assert!(r1.header("authorization").is_none());
    let b1 = r1.json();
    assert_eq!(b1["model"], "any-model");
    assert_eq!(b1["max_tokens"], 1024);
    assert_eq!(b1["stream"], true);
    assert_eq!(b1["system"], "be brief");
    assert_eq!(b1["tools"][0]["name"], "get_weather");
    assert_eq!(b1["tools"][0]["input_schema"]["type"], "object");
    assert_eq!(
        b1["tool_choice"],
        json!({"type":"auto","disable_parallel_tool_use":true})
    );
    assert_eq!(b1["output_config"], json!({"effort":"some-vendor-level"}));
    assert_eq!(
        b1["thinking"],
        json!({"type":"adaptive","display":"summarized"})
    );
    assert!(b1.get("temperature").is_none());

    // Turn 2: tool results go in one user message, results first.
    let mut next = req();
    next.messages.push(done.message.clone());
    next.messages.push(Message::tool_results(vec![
        ContentBlock::text("thanks"),
        ContentBlock::tool_result_text("toolu_1", "18C"),
        ContentBlock::ToolResult {
            tool_use_id: "toolu_2".into(),
            content: vec![ContentBlock::text("clock broke")],
            is_error: true,
        },
    ]));
    let second = client.complete(&next, &cancel).await.unwrap();
    assert_eq!(second.text(), "done");
    let b2 = server.requests()[1].json();
    let msgs = b2["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[1]["role"], "assistant");
    assert_eq!(
        msgs[1]["content"][1],
        json!({"type":"tool_use","id":"toolu_1","name":"get_weather","input":{"location":"Paris"}})
    );
    assert_eq!(msgs[2]["role"], "user");
    assert_eq!(
        msgs[2]["content"][0],
        json!({"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"18C"}]})
    );
    assert_eq!(
        msgs[2]["content"][1],
        json!({"type":"tool_result","tool_use_id":"toolu_2","content":[{"type":"text","text":"clock broke"}],"is_error":true})
    );
    assert_eq!(
        msgs[2]["content"][2],
        json!({"type":"text","text":"thanks"})
    );
}

#[tokio::test]
async fn events_are_emitted_in_order_with_deltas() {
    let server = Server::start(vec![Reply::sse(&tool_stream())]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let mut s = client
        .stream(&req(), &CancellationToken::new())
        .await
        .unwrap();
    let mut evs = Vec::new();
    while let Some(e) = s.next().await {
        evs.push(e);
    }
    assert!(matches!(evs.first(), Some(StreamEvent::Start { .. })));
    assert!(matches!(
        evs.last(),
        Some(StreamEvent::Done {
            stop_reason: StopReason::ToolUse
        })
    ));
    let args: String = evs
        .iter()
        .filter_map(|e| match e {
            StreamEvent::ToolUseArgsDelta { index: 1, json } => Some(json.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(args, r#"{"location":"Paris"}"#);
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::ToolUseStart { index: 2, id, name } if id == "toolu_2" && name == "get_time")));
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::ToolUseDone { index: 1, input, .. } if input == &json!({"location":"Paris"}))));
}

#[tokio::test]
async fn thinking_signature_and_opaque_blocks_replay_verbatim() {
    let stream = sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m","model":"m","usage":{"input_tokens":5,"output_tokens":1}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me "}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"think"}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"EqQBCg=="}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":0}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"ENCRYPTED"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":1}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"x\"}"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":2}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_9","name":"get_time","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{}"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":3}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ]);
    let done_stream = sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m2","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ]);
    let server = Server::start(vec![Reply::sse(&stream), Reply::sse(&done_stream)]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let first = client.complete(&req(), &cancel).await.unwrap();
    assert_eq!(
        first.message.content[0],
        ContentBlock::Thinking {
            text: "Let me think".into(),
            signature: Some("EqQBCg==".into()),
            redacted: false
        }
    );
    assert_eq!(
        first.message.content[1],
        ContentBlock::Thinking {
            text: "ENCRYPTED".into(),
            signature: None,
            redacted: true
        }
    );

    let mut next = req();
    next.messages.push(first.message.clone());
    // A thinking block from another family (no signature) and a foreign opaque item are dropped.
    next.messages.push(Message::assistant(vec![
        ContentBlock::Thinking {
            text: "summary".into(),
            signature: None,
            redacted: false,
        },
        ContentBlock::Opaque {
            family: "openai_responses".into(),
            json: json!({"type":"reasoning"}),
        },
        ContentBlock::text("x"),
    ]));
    next.messages
        .push(Message::tool_results(vec![ContentBlock::tool_result_text(
            "toolu_9", "ok",
        )]));
    client.complete(&next, &cancel).await.unwrap();
    let body = server.requests()[1].json();
    let content = &body["messages"][1]["content"];
    assert_eq!(
        content[0],
        json!({"type":"thinking","thinking":"Let me think","signature":"EqQBCg=="})
    );
    assert_eq!(
        content[1],
        json!({"type":"redacted_thinking","data":"ENCRYPTED"})
    );
    assert_eq!(
        content[2],
        json!({"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{"query":"x"}})
    );
    assert_eq!(content[3]["type"], "tool_use");
    // Adjacent assistant messages: only the text survived from the foreign-family one.
    assert_eq!(
        body["messages"][2]["content"],
        json!([{"type":"text","text":"x"}])
    );
}

#[tokio::test]
async fn invalid_tool_arguments_are_an_event_not_a_panic() {
    let stream = sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad","name":"get_time","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"tz\":"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":0}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":3}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ]);
    let server = Server::start(vec![Reply::sse(&stream)]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let done = client
        .complete(&req(), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(done.stop_reason, StopReason::MaxTokens);
    assert_eq!(done.invalid_tool_calls.len(), 1);
    assert_eq!(done.invalid_tool_calls[0].id, "toolu_bad");
    assert_eq!(done.invalid_tool_calls[0].raw_arguments, "{\"tz\":");
    assert_eq!(done.tool_calls().next().unwrap().2, &json!({}));
}

#[tokio::test]
async fn http_errors_map_to_classes() {
    let server = Server::start(vec![
        Reply::json(429, r#"{"type":"error","error":{"type":"rate_limit_error","message":"slow down"},"request_id":"req_rl"}"#)
            .header("retry-after", "7"),
        Reply::json(401, r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-TESTKEY-0123456789"}}"#),
        Reply::json(400, r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}"#),
        Reply::json(529, r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#),
        Reply::json(429, r#"{"type":"error","error":{"type":"rate_limit_error","message":"cap","details":{"error_code":"enforced_spend_limit_reached"}}}"#),
        Reply::json(500, "<html>boom sk-ant-TESTKEY-0123456789</html>").header("x-should-retry", "false"),
        Reply::json(404, r#"{"type":"error","error":{"type":"not_found_error","message":"model: nope"}}"#),
    ])
    .await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let mut errs = Vec::new();
    for _ in 0..7 {
        errs.push(client.stream(&req(), &cancel).await.unwrap_err());
    }
    assert_eq!(
        errs[0].class,
        ErrorClass::RateLimited {
            retry_after: Some(Duration::from_secs(7))
        }
    );
    assert!(errs[0].retryable);
    assert_eq!(errs[0].status, Some(429));
    assert_eq!(errs[0].request_id.as_deref(), Some("req_rl"));
    assert_eq!(errs[1].class, ErrorClass::Auth);
    assert!(!errs[1].retryable);
    assert!(!errs[1].message.contains("TESTKEY"), "{}", errs[1].message);
    assert_eq!(errs[2].class, ErrorClass::ContextLength);
    assert_eq!(errs[3].class, ErrorClass::Overloaded);
    assert!(errs[3].retryable);
    assert!(matches!(
        errs[4].class,
        ErrorClass::RateLimited { retry_after: None }
    ));
    assert!(!errs[4].retryable, "a spend cap keeps failing");
    assert_eq!(errs[5].class, ErrorClass::Server);
    assert!(!errs[5].retryable, "x-should-retry: false wins");
    assert!(!errs[5].message.contains("TESTKEY"));
    assert_eq!(errs[6].class, ErrorClass::NotFound);
    for e in &errs {
        assert!(!format!("{e:?} {e}").contains("TESTKEY"));
    }
}

#[tokio::test]
async fn error_event_inside_a_200_stream_fails_the_stream() {
    let stream = sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
        ),
        (
            "error",
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        ),
    ]);
    let server = Server::start(vec![Reply::sse(&stream)]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let err = client
        .complete(&req(), &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.class, ErrorClass::Overloaded);
}

#[tokio::test]
async fn max_output_tokens_is_required() {
    let server = Server::start(vec![]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let mut r = req();
    r.max_output_tokens = None;
    let err = client
        .stream(&r, &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.class, ErrorClass::InvalidRequest);
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn model_list_paginates_and_keeps_unknowns_unknown() {
    let page1 = r#"{"data":[
        {"type":"model","id":"alpha","display_name":"Alpha","created_at":"2025-01-01T00:00:00Z",
         "max_input_tokens":123456,"max_tokens":4096,"future_field":{"x":1},
         "capabilities":{"image_input":{"supported":true},"pdf_input":{"supported":false},
           "thinking":{"supported":true,"types":{"adaptive":{"supported":true}}},
           "effort":{"supported":true,"low":{"supported":true},"high":{"supported":true},"max":{"supported":false},"xhigh":null},
           "structured_outputs":{"supported":true},"brand_new":{"supported":true}}},
        {"type":"model","id":"beta","display_name":"Beta","capabilities":null}
      ],"has_more":true,"first_id":"alpha","last_id":"beta"}"#;
    let page2 = r#"{"data":[{"type":"model","id":"gamma"}],"has_more":false,"first_id":"gamma","last_id":"gamma"}"#;
    let server = Server::start(vec![Reply::json(200, page1), Reply::json(200, page2)]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let models = client.list_models(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["alpha", "beta", "gamma"]
    );
    let a = &models[0];
    assert_eq!(a.display_name, "Alpha");
    assert_eq!(a.context_window, Some(123_456));
    assert_eq!(a.max_output, Some(4096));
    assert_eq!(a.capabilities.vision, Some(true));
    assert_eq!(a.capabilities.pdf_input, Some(false));
    assert_eq!(a.capabilities.thinking, Some(true));
    assert_eq!(a.capabilities.effort, Some(true));
    let mut levels = a.capabilities.effort_levels.clone().unwrap();
    levels.sort();
    assert_eq!(levels, ["high", "low"]);
    assert_eq!(a.capabilities.structured_output, Some(true));
    assert_eq!(a.capabilities.tools, None);
    // Absent information stays unknown.
    assert_eq!(models[1].capabilities, Default::default());
    assert_eq!(models[1].context_window, None);
    assert_eq!(models[2].display_name, "gamma");
    assert_eq!(models[2].capabilities, Default::default());
    assert_eq!(models[2].source, codemcp_llm_api::ModelSource::Discovered);
    let reqs = server.requests();
    assert_eq!(reqs[0].path, "/v1/models?limit=1000");
    assert_eq!(reqs[1].path, "/v1/models?limit=1000&after_id=beta");
}

#[tokio::test]
async fn count_tokens_posts_without_generation_fields() {
    let server = Server::start(vec![Reply::json(200, r#"{"input_tokens":2095}"#)]).await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let mut r = req();
    r.temperature = Some(0.2);
    let n = client
        .count_tokens(&r, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(n, Some(2095));
    let sent = &server.requests()[0];
    assert_eq!(sent.path, "/v1/messages/count_tokens");
    let b = sent.json();
    assert!(
        b.get("max_tokens").is_none()
            && b.get("stream").is_none()
            && b.get("temperature").is_none()
    );
    assert_eq!(b["tools"][0]["name"], "get_weather");
}

#[tokio::test]
async fn oauth_sends_bearer_and_prefixes_the_outgoing_system_prompt() {
    let server = Server::start(vec![
        Reply::sse(&tool_stream()),
        Reply::json(200, r#"{"input_tokens":42}"#),
        Reply::json(200, r#"{"input_tokens":42}"#),
        Reply::json(200, r#"{"input_tokens":42}"#),
    ])
    .await;
    let mut c = cfg(&server);
    c.api_key = "sk-ant-oat01-local-test-only".into();
    let client = AnthropicMessages::new(c).unwrap();
    let cancel = CancellationToken::new();
    let mut request = req();
    let expected_prefix = String::from_utf8(
        STANDARD
            .decode("WW91IGFyZSBDbGF1ZGUgQ29kZSwgQW50aHJvcGljJ3Mgb2ZmaWNpYWwgQ0xJIGZvciBDbGF1ZGUu")
            .unwrap(),
    )
    .unwrap();

    client.complete(&request, &cancel).await.unwrap();
    request.system = None;
    client.count_tokens(&request, &cancel).await.unwrap();
    request.system = Some(format!("{expected_prefix}\nalready marked"));
    client.count_tokens(&request, &cancel).await.unwrap();
    let override_block =
        json!({"type": "text", "text": "override", "cache_control": {"type": "ephemeral"}});
    request
        .extra
        .insert("system".into(), json!([override_block]));
    client.count_tokens(&request, &cancel).await.unwrap();

    let sent = server.requests();
    for wire in &sent {
        assert_eq!(
            wire.header("authorization"),
            Some("Bearer sk-ant-oat01-local-test-only")
        );
        assert_eq!(wire.header("anthropic-version"), Some("2023-06-01"));
        assert!(wire.header("x-api-key").is_none());
    }
    assert_eq!(
        sent[0].json()["system"],
        format!("{expected_prefix}\nbe brief")
    );
    assert_eq!(
        sent[0].json()["messages"][0]["content"][0]["text"],
        "weather in Paris and the time?"
    );
    assert_eq!(sent[1].json()["system"], expected_prefix);
    assert_eq!(
        sent[2].json()["system"],
        format!("{expected_prefix}\nalready marked")
    );
    assert_eq!(
        sent[3].json()["system"],
        json!([{"type": "text", "text": expected_prefix}, override_block])
    );

    request.extra.insert("system".into(), json!(42));
    let error = client.count_tokens(&request, &cancel).await.unwrap_err();
    assert_eq!(error.class, ErrorClass::InvalidRequest);
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn version_header_is_configurable_and_base_may_end_in_v1() {
    let server = Server::start(vec![Reply::json(200, r#"{"data":[]}"#)]).await;
    let mut c = cfg(&server);
    c.base_url = format!("{}/v1/", server.base());
    c.api_version = Some("2099-01-01".into());
    let client = AnthropicMessages::new(c).unwrap();
    client.list_models(&CancellationToken::new()).await.unwrap();
    let r = &server.requests()[0];
    assert_eq!(r.path, "/v1/models?limit=1000");
    assert_eq!(r.header("anthropic-version"), Some("2099-01-01"));
}

#[tokio::test]
async fn mid_stream_disconnect_is_an_error_event() {
    let partial = sse_events(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
    )]);
    let server = Server::start(vec![Reply::parts(vec![
        Part::Data(partial.into_bytes()),
        Part::Data(b"event: content_block_start\ndata: {\"type\":\"content".to_vec()),
        Part::Abort,
    ])])
    .await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let mut s = client
        .stream(&req(), &CancellationToken::new())
        .await
        .unwrap();
    let mut last = None;
    while let Some(e) = s.next().await {
        last = Some(e);
    }
    match last {
        Some(StreamEvent::Error(e)) => {
            assert!(
                matches!(e.class, ErrorClass::Network | ErrorClass::Protocol),
                "{e:?}"
            );
            assert!(e.retryable || e.class == ErrorClass::Protocol);
        }
        other => panic!("expected a final error, got {other:?}"),
    }
}

#[tokio::test]
async fn cancellation_stops_a_slow_stream_and_closes_the_connection() {
    let first = sse_events(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
    )]);
    let server = Server::start(vec![Reply::parts(vec![
        Part::Data(first.into_bytes()),
        Part::Pause(Duration::from_secs(30)),
    ])])
    .await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let mut s = client.stream(&req(), &cancel).await.unwrap();
    assert!(matches!(s.next().await, Some(StreamEvent::Start { .. })));
    cancel.cancel();
    let last = tokio::time::timeout(Duration::from_secs(3), async {
        let mut last = None;
        while let Some(e) = s.next().await {
            last = Some(e);
        }
        last
    })
    .await
    .expect("prompt");
    match last {
        Some(StreamEvent::Error(e)) => assert_eq!(e.class, ErrorClass::Cancelled),
        other => panic!("expected Cancelled, got {other:?}"),
    }
    assert!(s.next().await.is_none());
    assert!(
        server.wait_client_gone().await,
        "the HTTP connection must be dropped"
    );
}

#[tokio::test]
async fn dropping_the_stream_closes_the_connection() {
    let first = sse_events(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
    )]);
    let server = Server::start(vec![Reply::parts(vec![
        Part::Data(first.into_bytes()),
        Part::Pause(Duration::from_secs(30)),
    ])])
    .await;
    let client = AnthropicMessages::new(cfg(&server)).unwrap();
    let mut s = client
        .stream(&req(), &CancellationToken::new())
        .await
        .unwrap();
    assert!(matches!(s.next().await, Some(StreamEvent::Start { .. })));
    drop(s);
    assert!(server.wait_client_gone().await);
}

#[tokio::test]
async fn idle_stream_times_out() {
    let first = sse_events(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":1}}}"#,
    )]);
    let server = Server::start(vec![Reply::parts(vec![
        Part::Data(first.into_bytes()),
        Part::Pause(Duration::from_secs(30)),
    ])])
    .await;
    let mut c = cfg(&server);
    c.idle_timeout = Duration::from_millis(200);
    let client = AnthropicMessages::new(c).unwrap();
    let err = client
        .complete(&req(), &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.class, ErrorClass::Timeout);
    assert!(err.retryable);
}

#[tokio::test]
async fn stream_split_at_every_byte_offset_gives_the_same_result() {
    let stream = sse_events(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m","usage":{"input_tokens":2,"output_tokens":1}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"h\u00e9llo \ud83d\ude00 \u65e5\u672c"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":0}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ]);
    let bytes = stream.as_bytes();
    for cut in 1..bytes.len() {
        let server = Server::start(vec![Reply::parts(vec![
            Part::Data(bytes[..cut].to_vec()),
            Part::Pause(Duration::from_millis(1)),
            Part::Data(bytes[cut..].to_vec()),
        ])])
        .await;
        let client = AnthropicMessages::new(cfg(&server)).unwrap();
        let done = client
            .complete(&req(), &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            done.text(),
            "h\u{e9}llo \u{1f600} \u{65e5}\u{672c}",
            "cut at {cut}"
        );
        assert_eq!(done.usage.output, 4);
    }
}
