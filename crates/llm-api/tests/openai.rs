#![allow(missing_docs)]
//! OpenAI Chat Completions and Responses adapters against the labelled local test double.

mod support;

use codemcp_llm_api::{
    CancellationToken, ChatDialect, Config, ContentBlock, ErrorClass, ImageSource, Message,
    ModelClient, OpenAiChat, OpenAiResponses, Request, StopReason, StreamEvent, ToolChoice,
    ToolSpec, Usage,
};
use serde_json::json;
use support::{Reply, Server, sse_data, sse_events};

fn cfg(server: &Server) -> Config {
    let mut c = Config::new(format!("{}/v1", server.base()), "sk-oai-TESTKEY-0123456789");
    c.use_system_proxy = false;
    c
}

fn req() -> Request {
    let mut r = Request::new("any-model");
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

fn chat_tool_stream() -> String {
    sse_data(&[
        r#"{"id":"chatcmpl-1","object":"chat.completion.chunk","model":"served","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"Checking "},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"now \u00e9"},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"get_time","arguments":""}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"locat"}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\"tz\":\"U"}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ion\":\"Paris\"}"}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"TC\"}"}}]},"finish_reason":null}]}"#,
        r#"{"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#,
        r#"{"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":30,"total_tokens":130,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":12}}}"#,
        "[DONE]",
    ])
}

#[tokio::test]
async fn chat_parallel_tool_calls_and_tool_message_shape() {
    let server = Server::start(vec![
        Reply::sse_split(&chat_tool_stream(), 5),
        Reply::sse(&sse_data(&[
            r#"{"id":"c2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}"#,
            "[DONE]",
        ])),
    ])
    .await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let mut r = req();
    r.max_output_tokens = Some(500);
    r.effort = Some("vendor-defined".into());
    r.parallel_tool_calls = Some(false);
    r.tool_choice = Some(ToolChoice::Any);
    let done = client.complete(&r, &cancel).await.unwrap();
    assert_eq!(done.stop_reason, StopReason::ToolUse);
    assert_eq!(done.response_id.as_deref(), Some("chatcmpl-1"));
    assert_eq!(
        done.usage,
        Usage {
            input: 60,
            output: 30,
            cache_read: 40,
            cache_write: 0,
            reasoning: 12
        }
    );
    assert_eq!(
        done.message.content,
        vec![
            ContentBlock::text("Checking now \u{e9}"),
            ContentBlock::ToolUse {
                id: "call_a".into(),
                name: "get_weather".into(),
                input: json!({"location":"Paris"}),
                item_id: None
            },
            ContentBlock::ToolUse {
                id: "call_b".into(),
                name: "get_time".into(),
                input: json!({"tz":"UTC"}),
                item_id: None
            },
        ]
    );

    let r1 = &server.requests()[0];
    assert_eq!(r1.path, "/v1/chat/completions");
    assert_eq!(
        r1.header("authorization"),
        Some("Bearer sk-oai-TESTKEY-0123456789")
    );
    assert!(r1.header("x-api-key").is_none());
    let b = r1.json();
    assert_eq!(b["stream"], true);
    assert_eq!(b["stream_options"], json!({"include_usage":true}));
    assert_eq!(b["max_completion_tokens"], 500);
    assert_eq!(b["reasoning_effort"], "vendor-defined");
    assert_eq!(b["parallel_tool_calls"], false);
    assert_eq!(b["tool_choice"], "required");
    assert_eq!(
        b["messages"][0],
        json!({"role":"system","content":"be brief"})
    );
    assert_eq!(b["tools"][0]["type"], "function");
    assert_eq!(b["tools"][0]["function"]["name"], "get_weather");
    assert_eq!(b["tools"][0]["function"]["parameters"]["type"], "object");

    let mut next = req();
    next.messages.push(done.message.clone());
    next.messages.push(Message::tool_results(vec![
        ContentBlock::tool_result_text("call_a", "18C"),
        ContentBlock::ToolResult {
            tool_use_id: "call_b".into(),
            content: vec![
                ContentBlock::text("12:00"),
                ContentBlock::Image {
                    media_type: "image/png".into(),
                    source: ImageSource::Base64 {
                        data: "AAAA".into(),
                    },
                },
            ],
            is_error: false,
        },
        ContentBlock::Image {
            media_type: "image/png".into(),
            source: ImageSource::Base64 {
                data: "QUJD".into(),
            },
        },
        ContentBlock::text("and this picture"),
    ]));
    let second = client.complete(&next, &cancel).await.unwrap();
    assert_eq!(second.text(), "ok");
    assert_eq!(second.stop_reason, StopReason::EndTurn);
    let m = server.requests()[1].json()["messages"].clone();
    let m = m.as_array().unwrap();
    // system, user, assistant, tool, tool, user
    assert_eq!(m.len(), 6);
    assert_eq!(m[2]["role"], "assistant");
    assert_eq!(m[2]["content"], "Checking now \u{e9}");
    assert_eq!(
        m[2]["tool_calls"][0],
        json!({"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"location\":\"Paris\"}"}})
    );
    assert_eq!(
        m[3],
        json!({"role":"tool","tool_call_id":"call_a","content":"18C"})
    );
    assert_eq!(m[4]["role"], "tool");
    assert_eq!(m[4]["tool_call_id"], "call_b");
    assert!(
        m[4]["content"]
            .as_str()
            .unwrap()
            .starts_with("12:00\n[image/png image omitted")
    );
    assert_eq!(m[5]["role"], "user");
    assert_eq!(
        m[5]["content"][0]["image_url"]["url"],
        "data:image/png;base64,QUJD"
    );
    assert_eq!(
        m[5]["content"][1],
        json!({"type":"text","text":"and this picture"})
    );
}

#[tokio::test]
async fn chat_id_and_name_repeated_in_every_chunk_are_one_call_with_that_name() {
    let server = Server::start(vec![Reply::sse(&sse_data(&[
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"location\":"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"\"Paris\"}"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#,
        "[DONE]",
    ]))])
    .await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let done = client
        .complete(&req(), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(
        done.message.content,
        vec![ContentBlock::ToolUse {
            id: "call_a".into(),
            name: "get_weather".into(),
            input: json!({"location":"Paris"}),
            item_id: None
        }]
    );
}

#[tokio::test]
async fn chat_invalid_arguments_and_missing_ids() {
    let stream = sse_data(&[
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"get_time","arguments":"{\"tz\":"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#,
    ]); // no [DONE]: a clean close after finish_reason is accepted
    let server = Server::start(vec![Reply::sse(&stream)]).await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let done = client
        .complete(&req(), &CancellationToken::new())
        .await
        .unwrap();
    // `stop` with tool calls is reported as ToolUse.
    assert_eq!(done.stop_reason, StopReason::ToolUse);
    assert_eq!(done.invalid_tool_calls.len(), 1);
    assert_eq!(done.invalid_tool_calls[0].name, "get_time");
    assert_eq!(done.invalid_tool_calls[0].raw_arguments, "{\"tz\":");
    let calls: Vec<_> = done.tool_calls().collect();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "call_0");
    assert_eq!(calls[0].2, &json!({}));
    assert_eq!(calls[1].2, &json!({}), "empty arguments mean no arguments");
}

fn ok_stream() -> Reply {
    Reply::sse(&sse_data(&[
        r#"{"id":"z","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}"#,
        "[DONE]",
    ]))
}

#[tokio::test]
async fn google_signatures_come_back_on_the_call_that_carried_them() {
    // Two parallel calls that share index 0; only the first carries a signature.
    let server = Server::start(vec![
        Reply::sse(&sse_data(&[
            r#"{"id":"g","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"function-call-1","type":"function","extra_content":{"google":{"thought_signature":"SIG_A"}},"function":{"name":"get_weather","arguments":"{\"location\":\"Paris\"}"}}]}}]}"#,
            r#"{"id":"g","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"function-call-2","type":"function","function":{"name":"get_time","arguments":"{}"}}]},"finish_reason":"stop"}]}"#,
            "[DONE]",
        ])),
        ok_stream(),
        ok_stream(),
    ])
    .await;
    let cancel = CancellationToken::new();
    let google = OpenAiChat::new(cfg(&server))
        .unwrap()
        .with_dialect(ChatDialect::Google);
    let done = google.complete(&req(), &cancel).await.unwrap();
    assert_eq!(done.stop_reason, StopReason::ToolUse);
    let calls: Vec<_> = done.tool_calls().map(|c| (c.0, c.1, c.2.clone())).collect();
    assert_eq!(
        calls,
        vec![
            (
                "function-call-1",
                "get_weather",
                json!({"location":"Paris"})
            ),
            ("function-call-2", "get_time", json!({})),
        ]
    );
    let mut next = req();
    next.messages.push(done.message.clone());
    next.messages.push(Message::tool_results(vec![
        ContentBlock::tool_result_text("function-call-1", "18C"),
        ContentBlock::tool_result_text("function-call-2", "12:00"),
    ]));
    google.complete(&next, &cancel).await.unwrap();
    // The same history sent to another provider carries nothing of Gemini's.
    let other = OpenAiChat::new(cfg(&server)).unwrap();
    other.complete(&next, &cancel).await.unwrap();
    let sent = server.requests();
    let sent_calls = sent[1].json()["messages"][2]["tool_calls"].clone();
    assert_eq!(
        sent_calls[0]["extra_content"],
        json!({"google":{"thought_signature":"SIG_A"}})
    );
    assert!(sent_calls[1].get("extra_content").is_none());
    assert!(!sent[2].json().to_string().contains("extra_content"));
    assert!(!sent[2].json().to_string().contains("SIG_A"));
}

#[tokio::test]
async fn google_marks_only_calls_of_another_provider_as_unsigned() {
    let server = Server::start(vec![
        Reply::sse(&sse_data(&[
            r#"{"id":"g","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"own","function":{"name":"get_time","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
            "[DONE]",
        ])),
        ok_stream(),
    ])
    .await;
    let cancel = CancellationToken::new();
    let google = OpenAiChat::new(cfg(&server))
        .unwrap()
        .with_dialect(ChatDialect::Google);
    let own = google.complete(&req(), &cancel).await.unwrap().message;
    let call = |id: &str| ContentBlock::ToolUse {
        id: id.into(),
        name: "get_time".into(),
        input: json!({}),
        item_id: None,
    };
    let mut next = req();
    next.messages
        .push(Message::assistant(vec![call("a"), call("b")]));
    next.messages.push(Message::tool_results(vec![
        ContentBlock::tool_result_text("a", "1"),
        ContentBlock::tool_result_text("b", "2"),
    ]));
    next.messages.push(own);
    next.messages
        .push(Message::tool_results(vec![ContentBlock::tool_result_text(
            "own", "3",
        )]));
    google.complete(&next, &cancel).await.unwrap();
    let m = server.requests()[1].json()["messages"].clone();
    assert_eq!(
        m[2]["tool_calls"][0]["extra_content"]["google"]["thought_signature"],
        "skip_thought_signature_validator"
    );
    assert!(m[2]["tool_calls"][1].get("extra_content").is_none());
    assert_eq!(m[5]["tool_calls"][0]["id"], "own");
    assert!(m[5]["tool_calls"][0].get("extra_content").is_none());
}

#[tokio::test]
async fn mistral_request_fields_ids_and_chunked_content() {
    let server = Server::start(vec![Reply::sse(&sse_data(&[
        r#"{"id":"m","model":"s","choices":[{"index":0,"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"let me "}]}]},"finish_reason":null}]}"#,
        r#"{"id":"m","choices":[{"index":0,"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"see"}],"closed":true},{"type":"text","text":"Do"}]},"finish_reason":null}]}"#,
        r#"{"id":"m","choices":[{"index":0,"delta":{"content":"ne"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}"#,
        "[DONE]",
    ]))])
    .await;
    let client = OpenAiChat::new(cfg(&server))
        .unwrap()
        .with_dialect(ChatDialect::Mistral);
    let mut r = req();
    r.max_output_tokens = Some(77);
    let call = |id: &str| ContentBlock::ToolUse {
        id: id.into(),
        name: "get_time".into(),
        input: json!({}),
        item_id: None,
    };
    r.messages.push(Message::assistant(vec![
        call("D681PevKs"),
        call("call_from_elsewhere"),
    ]));
    r.messages.push(Message::tool_results(vec![
        ContentBlock::tool_result_text("D681PevKs", "1"),
        ContentBlock::tool_result_text("call_from_elsewhere", "2"),
    ]));
    let done = client
        .complete(&r, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(
        done.message.content,
        vec![
            ContentBlock::Thinking {
                text: "let me see".into(),
                signature: None,
                redacted: false
            },
            ContentBlock::text("Done"),
        ]
    );
    assert_eq!((done.usage.input, done.usage.output), (9, 4));
    let b = server.requests()[0].json();
    assert_eq!(b["max_tokens"], 77);
    assert!(b.get("max_completion_tokens").is_none());
    assert!(b.get("stream_options").is_none());
    let m = &b["messages"];
    assert_eq!(m[2]["tool_calls"][0]["id"], "D681PevKs");
    assert_eq!(m[3]["tool_call_id"], "D681PevKs");
    let id = m[2]["tool_calls"][1]["id"].as_str().unwrap();
    assert!(
        id.len() == 9 && id.bytes().all(|c| c.is_ascii_alphanumeric()),
        "{id}"
    );
    assert_eq!(m[4]["tool_call_id"], id);
}

#[tokio::test]
async fn google_and_mistral_errors_and_model_facts() {
    let server = Server::start(vec![
        Reply::json(400, r#"[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]"#),
        Reply::json(400, r#"[{"error":{"code":400,"message":"Function call is missing a thought_signature","status":"INVALID_ARGUMENT"}}]"#),
        Reply::json(401, r#"{"detail":"Invalid API Key"}"#),
        Reply::json(422, r#"{"detail":[{"type":"extra_forbidden","msg":"Extra inputs are not permitted"}]}"#),
        Reply::json(200, r#"{"data":[{"id":"x","max_context_length":131072,"capabilities":{"function_calling":true,"vision":false}}]}"#),
    ])
    .await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    for (class, message) in [
        (ErrorClass::Auth, "Please pass a valid API key"),
        (
            ErrorClass::InvalidRequest,
            "Function call is missing a thought_signature",
        ),
        (ErrorClass::Auth, "Invalid API Key"),
        (ErrorClass::InvalidRequest, "Extra inputs are not permitted"),
    ] {
        let e = client.complete(&req(), &cancel).await.unwrap_err();
        assert_eq!((e.class, e.message.as_str()), (class, message));
    }
    let m = &client.list_models(&cancel).await.unwrap()[0];
    assert_eq!(m.context_window, Some(131_072));
    assert_eq!(m.capabilities.tools, Some(true));
    assert_eq!(m.capabilities.vision, Some(false));
    assert_eq!(m.capabilities.thinking, None);
}

#[tokio::test]
async fn chat_stream_without_finish_is_a_protocol_error_and_errors_map() {
    let server = Server::start(vec![
        Reply::sse(&sse_data(&[r#"{"id":"c","choices":[{"index":0,"delta":{"content":"x"}}]}"#])),
        Reply::sse(&sse_data(&[r#"{"error":{"message":"The server is overloaded","type":"server_error","code":null}}"#])),
        Reply::json(429, r#"{"error":{"message":"Rate limit reached","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#)
            .header("x-ratelimit-reset-requests", "1s")
            .header("x-ratelimit-remaining-requests", "0")
            .header("x-ratelimit-reset-tokens", "6m0s")
            .header("x-ratelimit-remaining-tokens", "100")
            .header("x-request-id", "req_oai"),
        Reply::json(400, r#"{"error":{"message":"This model's maximum context length is 8192 tokens.","type":"invalid_request_error","param":"messages","code":"context_length_exceeded"}}"#),
        Reply::json(429, r#"{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}"#),
        Reply::json(401, r#"{"error":{"message":"Incorrect API key provided: sk-oai-TESTKEY-0123456789.","type":"invalid_request_error","code":"invalid_api_key"}}"#),
    ])
    .await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let e0 = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(e0.class, ErrorClass::Protocol);
    let e1 = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(e1.class, ErrorClass::Server);
    let e2 = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(
        e2.class,
        ErrorClass::RateLimited {
            retry_after: Some(std::time::Duration::from_secs(1))
        }
    );
    assert_eq!(e2.request_id.as_deref(), Some("req_oai"));
    let e3 = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(e3.class, ErrorClass::ContextLength);
    let e4 = client.complete(&req(), &cancel).await.unwrap_err();
    assert!(matches!(e4.class, ErrorClass::RateLimited { .. }) && !e4.retryable);
    let e5 = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(e5.class, ErrorClass::Auth);
    assert!(!e5.message.contains("TESTKEY"), "{}", e5.message);
}

#[tokio::test]
async fn chat_model_list_tolerates_unknown_fields() {
    let body = r#"{"object":"list","data":[
        {"id":"m-one","object":"model","created":1,"owned_by":"someone","permission":[],"extra":{"a":1}},
        {"id":"m-two","object":"model","context_length":32768,"name":"Model Two"},
        {"object":"model"}
    ],"unexpected":true}"#;
    let server = Server::start(vec![Reply::json(200, body)]).await;
    let client = OpenAiChat::new(cfg(&server)).unwrap();
    let models = client.list_models(&CancellationToken::new()).await.unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "m-one");
    assert_eq!(models[0].display_name, "m-one");
    assert_eq!(models[0].context_window, None);
    assert_eq!(models[0].max_output, None);
    assert_eq!(models[0].capabilities, Default::default());
    assert_eq!(models[1].context_window, Some(32768));
    assert_eq!(models[1].display_name, "Model Two");
    assert_eq!(server.requests()[0].path, "/v1/models");
    assert_eq!(server.requests()[0].method, "GET");
}

#[tokio::test]
async fn chat_split_at_every_byte_offset() {
    let stream = sse_data(&[
        r#"{"id":"c","choices":[{"index":0,"delta":{"content":"h\u00e9llo \ud83d\ude00"}}]}"#,
        r#"{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t","function":{"name":"get_time","arguments":"{\"a\":1}"}}]},"finish_reason":"tool_calls"}]}"#,
        "[DONE]",
    ]);
    let bytes = stream.as_bytes();
    for cut in 1..bytes.len() {
        let server = Server::start(vec![Reply::parts(vec![
            support::Part::Data(bytes[..cut].to_vec()),
            support::Part::Pause(std::time::Duration::from_millis(1)),
            support::Part::Data(bytes[cut..].to_vec()),
        ])])
        .await;
        let client = OpenAiChat::new(cfg(&server)).unwrap();
        let done = client
            .complete(&req(), &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(done.text(), "h\u{e9}llo \u{1f600}", "cut at {cut}");
        assert_eq!(done.tool_calls().next().unwrap().2, &json!({"a":1}));
    }
}

fn responses_stream() -> String {
    sse_events(&[
        (
            "response.created",
            r#"{"type":"response.created","response":{"id":"resp_1","model":"served","status":"in_progress","output":[]},"sequence_number":0}"#,
        ),
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]},"sequence_number":1}"#,
        ),
        (
            "response.reasoning_summary_text.delta",
            r#"{"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"Thinking...","sequence_number":2}"#,
        ),
        (
            "response.output_item.done",
            r#"{"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Thinking..."}],"encrypted_content":"gAAAA-ENC"},"sequence_number":3}"#,
        ),
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","status":"in_progress","role":"assistant","content":[]},"sequence_number":4}"#,
        ),
        (
            "response.output_text.delta",
            r#"{"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"Let me ","sequence_number":5}"#,
        ),
        (
            "response.output_text.delta",
            r#"{"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"check.","sequence_number":6}"#,
        ),
        (
            "response.output_item.done",
            r#"{"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Let me check.","annotations":[]}]},"sequence_number":7}"#,
        ),
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_weather","arguments":""},"sequence_number":8}"#,
        ),
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":3,"item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"get_time","arguments":""},"sequence_number":9}"#,
        ),
        (
            "response.function_call_arguments.delta",
            r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":2,"delta":"{\"location\":","sequence_number":10}"#,
        ),
        (
            "response.function_call_arguments.delta",
            r#"{"type":"response.function_call_arguments.delta","item_id":"fc_2","output_index":3,"delta":"{\"tz\":\"UTC\"}","sequence_number":11}"#,
        ),
        (
            "response.function_call_arguments.delta",
            r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":2,"delta":"\"Paris\"}","sequence_number":12}"#,
        ),
        (
            "response.function_call_arguments.done",
            r#"{"type":"response.function_call_arguments.done","item_id":"fc_1","output_index":2,"arguments":"{\"location\":\"Paris\"}","sequence_number":13}"#,
        ),
        (
            "response.output_item.done",
            r#"{"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_weather","arguments":"{\"location\":\"Paris\"}","status":"completed"},"sequence_number":14}"#,
        ),
        (
            "response.output_item.done",
            r#"{"type":"response.output_item.done","output_index":3,"item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"get_time","arguments":"{\"tz\":\"UTC\"}","status":"completed"},"sequence_number":15}"#,
        ),
        (
            "response.completed",
            r#"{"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":200,"input_tokens_details":{"cached_tokens":50},"output_tokens":80,"output_tokens_details":{"reasoning_tokens":60},"total_tokens":280}},"sequence_number":16}"#,
        ),
    ])
}

#[tokio::test]
async fn responses_opaque_items_replay_verbatim_and_outputs_are_shaped() {
    let server = Server::start(vec![
        Reply::sse_split(&responses_stream(), 11),
        Reply::sse(&sse_events(&[(
            "response.completed",
            r#"{"type":"response.completed","response":{"id":"r2","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}"#,
        )])),
    ])
    .await;
    let client = OpenAiResponses::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let mut r = req();
    r.max_output_tokens = Some(900);
    r.effort = Some("whatever-the-vendor-calls-it".into());
    r.thinking = Some(codemcp_llm_api::ThinkingConfig {
        mode: "adaptive".into(),
        budget_tokens: None,
        display: Some("auto".into()),
    });
    let done = client.complete(&r, &cancel).await.unwrap();
    assert_eq!(done.stop_reason, StopReason::ToolUse);
    assert_eq!(done.response_id.as_deref(), Some("resp_1"));
    assert_eq!(
        done.usage,
        Usage {
            input: 150,
            output: 80,
            cache_read: 50,
            cache_write: 0,
            reasoning: 60
        }
    );
    let reasoning = json!({"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Thinking..."}],"encrypted_content":"gAAAA-ENC"});
    assert_eq!(
        done.message.content,
        vec![
            ContentBlock::Opaque {
                family: "openai_responses".into(),
                json: reasoning.clone()
            },
            ContentBlock::text("Let me check."),
            ContentBlock::ToolUse {
                id: "call_1".into(),
                name: "get_weather".into(),
                input: json!({"location":"Paris"}),
                item_id: Some("fc_1".into())
            },
            ContentBlock::ToolUse {
                id: "call_2".into(),
                name: "get_time".into(),
                input: json!({"tz":"UTC"}),
                item_id: Some("fc_2".into())
            },
        ]
    );

    let r1 = &server.requests()[0];
    assert_eq!(r1.path, "/v1/responses");
    assert_eq!(
        r1.header("authorization"),
        Some("Bearer sk-oai-TESTKEY-0123456789")
    );
    let b = r1.json();
    assert_eq!(b["store"], false);
    assert_eq!(b["stream"], true);
    assert_eq!(b["instructions"], "be brief");
    assert_eq!(b["max_output_tokens"], 900);
    assert_eq!(
        b["reasoning"],
        json!({"effort":"whatever-the-vendor-calls-it","summary":"auto"})
    );
    assert_eq!(b["tools"][0]["type"], "function");
    assert_eq!(b["tools"][0]["name"], "get_weather");
    assert_eq!(b["tools"][0]["strict"], false);
    assert_eq!(b["input"][0]["role"], "user");
    assert_eq!(b["input"][0]["content"][0]["type"], "input_text");

    let mut next = req();
    next.messages.push(done.message.clone());
    next.messages.push(Message::tool_results(vec![
        ContentBlock::tool_result_text("call_1", "18C"),
        ContentBlock::tool_result_text("call_2", "12:00"),
    ]));
    client.complete(&next, &cancel).await.unwrap();
    let input = server.requests()[1].json()["input"].clone();
    let input = input.as_array().unwrap();
    assert_eq!(input.len(), 7, "{input:?}");
    assert_eq!(
        input[1], reasoning,
        "reasoning item is replayed byte for byte"
    );
    assert_eq!(
        input[2],
        json!({"role":"assistant","content":"Let me check."})
    );
    assert_eq!(
        input[3],
        json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_weather","arguments":"{\"location\":\"Paris\"}"})
    );
    assert_eq!(input[4]["id"], "fc_2");
    assert_eq!(
        input[5],
        json!({"type":"function_call_output","call_id":"call_1","output":"18C"})
    );
}

#[tokio::test]
async fn responses_failure_incomplete_and_invalid_arguments() {
    let bad_args = sse_events(&[
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_x","call_id":"call_x","name":"get_time","arguments":""}}"#,
        ),
        (
            "response.output_item.done",
            r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_x","call_id":"call_x","name":"get_time","arguments":"{\"tz\":"}}"#,
        ),
        (
            "response.incomplete",
            r#"{"type":"response.incomplete","response":{"id":"r","output":[],"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3,"output_tokens":4}}}"#,
        ),
    ]);
    let truncated = sse_events(&[
        (
            "response.output_item.added",
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg","role":"assistant","content":[]}}"#,
        ),
        (
            "response.output_text.delta",
            r#"{"type":"response.output_text.delta","output_index":0,"delta":"partial"}"#,
        ),
        (
            "response.incomplete",
            r#"{"type":"response.incomplete","response":{"id":"r","output":[{"type":"message","id":"msg","role":"assistant","content":[{"type":"output_text","text":"partial"}]}],"incomplete_details":{"reason":"max_output_tokens"}}}"#,
        ),
    ]);
    let failed = sse_events(&[(
        "response.failed",
        r#"{"type":"response.failed","response":{"id":"r","error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}}"#,
    )]);
    let errored = sse_events(&[(
        "error",
        r#"{"type":"error","code":"context_length_exceeded","message":"too long","param":null}"#,
    )]);
    let server = Server::start(vec![
        Reply::sse(&bad_args),
        Reply::sse(&truncated),
        Reply::sse(&failed),
        Reply::sse(&errored),
    ])
    .await;
    let client = OpenAiResponses::new(cfg(&server)).unwrap();
    let cancel = CancellationToken::new();
    let a = client.complete(&req(), &cancel).await.unwrap();
    assert_eq!(a.stop_reason, StopReason::MaxTokens);
    assert_eq!(a.invalid_tool_calls.len(), 1);
    assert_eq!(a.invalid_tool_calls[0].id, "call_x");
    let b = client.complete(&req(), &cancel).await.unwrap();
    assert_eq!(
        b.text(),
        "partial",
        "unfinished items are completed from the final response"
    );
    let c = client.complete(&req(), &cancel).await.unwrap_err();
    assert!(matches!(c.class, ErrorClass::RateLimited { .. }));
    let d = client.complete(&req(), &cancel).await.unwrap_err();
    assert_eq!(d.class, ErrorClass::ContextLength);
}

#[tokio::test]
async fn responses_stream_event_order() {
    let server = Server::start(vec![Reply::sse(&responses_stream())]).await;
    let client = OpenAiResponses::new(cfg(&server)).unwrap();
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
    assert!(evs.iter().any(
        |e| matches!(e, StreamEvent::ThinkingDelta { index: 0, text } if text == "Thinking...")
    ));
    let text: String = evs
        .iter()
        .filter_map(|e| match e {
            StreamEvent::TextDelta { index: 1, text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(text, "Let me check.");
    let args: String = evs
        .iter()
        .filter_map(|e| match e {
            StreamEvent::ToolUseArgsDelta { index: 2, json } => Some(json.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(args, r#"{"location":"Paris"}"#);
}
