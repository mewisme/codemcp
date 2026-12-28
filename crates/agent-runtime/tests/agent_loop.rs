//! Agent loop behavior against scripted doubles.
#![allow(missing_docs)]

mod support;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use codemcp_agent_runtime::*;
use codemcp_llm_api::{
    CancellationToken, ContentBlock, ErrorClass, Message, Role, StopReason, StreamEvent,
};
use serde_json::json;
use support::*;

fn lp() -> AgentLoop {
    AgentLoop::with_config(Arc::new(SystemClock), fast_cfg())
}

fn p(path: &str) -> serde_json::Value {
    json!({ "path": path })
}

fn complete_port() -> ScriptedPort {
    ScriptedPort::new(vec![
        ToolDef::new("read", false),
        ToolDef::new("write", true),
        ToolDef::new("complete", true).result(complete_ok()),
    ])
}

fn tool_result_ids(m: &Message) -> Vec<String> {
    m.content
        .iter()
        .filter_map(|b| match b {
            ContentBlock::ToolResult { tool_use_id, .. } => Some(tool_use_id.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn completes_on_ends_run() {
    let client = ScriptedClient::new(vec![
        calls(&[("1", "read", p("a"))]),
        calls(&[("2", "complete", p("done"))]),
    ]);
    let port = complete_port();
    let sink = RecSink::default();
    let out = lp()
        .run(
            input(static_route(client.clone(), None)),
            &port,
            &sink,
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(out.turns, 2);
    assert_eq!(out.tool_calls, 2);
    assert_eq!(out.usage_total.input, 20);
    assert_eq!(sink.routed.lock().unwrap().len(), 1);
    assert_eq!(client.request_count(), 2);
}

#[tokio::test]
async fn checkpoint_is_appended_to_first_message() {
    let client = ScriptedClient::new(vec![calls(&[("1", "complete", p("x"))])]);
    let mut i = input(static_route(client.clone(), None));
    i.checkpoint = Some("resume here".into());
    lp().run(
        i,
        &complete_port(),
        &RecSink::default(),
        &CancellationToken::new(),
    )
    .await;
    let req = client.request(0);
    assert_eq!(
        req.messages[0].content,
        vec![ContentBlock::text("do it\n\nresume here")]
    );
}

#[tokio::test]
async fn parallel_results_keep_model_order_and_overlap_up_to_four() {
    // Delays make the later calls finish first.
    let port = ScriptedPort::new(vec![
        ToolDef::new("read", false).delay(60),
        ToolDef::new("quick", false).delay(5),
        ToolDef::new("complete", true).result(complete_ok()),
    ]);
    let client = ScriptedClient::new(vec![
        calls(&[
            ("c1", "read", p("1")),
            ("c2", "quick", p("2")),
            ("c3", "read", p("3")),
            ("c4", "quick", p("4")),
            ("c5", "read", p("5")),
            ("c6", "quick", p("6")),
        ]),
        calls(&[("z", "complete", p("x"))]),
    ]);
    let out = lp()
        .run(
            input(static_route(client.clone(), None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.max_in_flight.load(Ordering::SeqCst), 4);
    let second = client.request(1);
    let results = second.messages.last().unwrap();
    assert_eq!(results.role, Role::User);
    assert_eq!(
        tool_result_ids(results),
        ["c1", "c2", "c3", "c4", "c5", "c6"]
    );
}

#[tokio::test]
async fn effectful_calls_never_overlap_and_keep_order() {
    let port = ScriptedPort::new(vec![
        ToolDef::new("write", true).delay(15),
        ToolDef::new("read", false).delay(15),
        ToolDef::new("complete", true).result(complete_ok()),
    ]);
    let client = ScriptedClient::new(vec![
        calls(&[
            ("1", "write", p("a")),
            ("2", "write", p("b")),
            ("3", "read", p("c")),
            ("4", "write", p("d")),
            ("5", "read", p("e")),
        ]),
        calls(&[("z", "complete", p("x"))]),
    ]);
    let out = lp()
        .run(
            input(static_route(client, None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.effectful_overlap.load(Ordering::SeqCst), 0);
    let names = port.call_names();
    assert_eq!(&names[..5], ["write", "write", "read", "write", "read"]);
}

#[tokio::test]
async fn invalid_arguments_never_reach_the_port() {
    let client = ScriptedClient::new(vec![
        calls(&[("1", "read", json!({"path": 5})), ("2", "nope", p("x"))]),
        calls(&[("3", "complete", p("x"))]),
    ]);
    let port = complete_port();
    let out = lp()
        .run(
            input(static_route(client.clone(), None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.call_names(), ["complete"]);
    assert_eq!(out.tool_calls, 1);
    let msgs = client.request(1).messages;
    let results = msgs.last().unwrap();
    assert_eq!(tool_result_ids(results), ["1", "2"]);
    assert!(
        results
            .content
            .iter()
            .all(|b| matches!(b, ContentBlock::ToolResult { is_error: true, .. }))
    );
}

#[tokio::test]
async fn unparsable_arguments_are_answered_with_an_error() {
    let mut ev = vec![StreamEvent::ToolUseError {
        index: 0,
        id: "1".into(),
        name: "read".into(),
        raw_arguments: "{".into(),
        message: "eof".into(),
    }];
    ev.push(StreamEvent::BlockDone {
        index: 0,
        block: ContentBlock::ToolUse {
            id: "1".into(),
            name: "read".into(),
            input: json!({}),
            item_id: None,
        },
    });
    ev.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    let client = ScriptedClient::new(vec![
        Script::Events(ev),
        calls(&[("2", "complete", p("x"))]),
    ]);
    let port = complete_port();
    let out = lp()
        .run(
            input(static_route(client, None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.call_names(), ["complete"]);
}

#[tokio::test]
async fn unknown_outcome_stops_without_another_request() {
    let port = ScriptedPort::new(vec![
        ToolDef::new("write", true).result(ToolResult::Unknown {
            message: "timed out".into(),
        }),
        ToolDef::new("read", false),
    ]);
    let client = ScriptedClient::new(vec![calls(&[
        ("1", "write", p("a")),
        ("2", "read", p("b")),
    ])]);
    let out = lp()
        .run(
            input(static_route(client.clone(), None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(
        out.stop,
        Stop::ToolFateUnknown {
            tool: "write".into(),
            message: "timed out".into()
        }
    );
    assert_eq!(client.request_count(), 1);
    assert_eq!(port.call_names(), ["write"]);
}

#[tokio::test]
async fn nudges_exactly_once_then_no_completion() {
    let client = ScriptedClient::new(vec![text_turn("hmm"), text_turn("still nothing")]);
    let sink = RecSink::default();
    let out = lp()
        .run(
            input(static_route(client.clone(), None)),
            &complete_port(),
            &sink,
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::NoCompletion);
    assert_eq!(client.request_count(), 2);
    assert_eq!(sink.event_kinds("nudge"), 1);
    let second = client.request(1);
    let last = second.messages.last().unwrap();
    assert_eq!(last.role, Role::User);
    assert_eq!(last.content, vec![ContentBlock::text(NUDGE_MESSAGE)]);
    assert!(!sink.progress.lock().unwrap().is_empty());
}

#[tokio::test]
async fn nudge_can_be_answered_by_completing() {
    let client = ScriptedClient::new(vec![
        text_turn("done?"),
        calls(&[("1", "complete", p("x"))]),
    ]);
    let out = lp()
        .run(
            input(static_route(client, None)),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
}

#[tokio::test]
async fn zero_budget_is_rejected() {
    let client = ScriptedClient::new(vec![]);
    let mut i = input(static_route(client.clone(), None));
    i.budget.max_turns = 0;
    let out = lp()
        .run(
            i,
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert!(matches!(out.stop, Stop::InvalidBudget(_)));
    assert_eq!(client.request_count(), 0);
}

fn endless(n: usize) -> Vec<Script> {
    (0..n)
        .map(|i| calls(&[(&format!("id{i}"), "read", p("x"))]))
        .collect()
}

#[tokio::test]
async fn turn_budget_trips() {
    let client = ScriptedClient::new(endless(5));
    let mut i = input(static_route(client.clone(), None));
    i.budget.max_turns = 2;
    let out = lp()
        .run(
            i,
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::BudgetExhausted(BudgetKind::Turns));
    assert_eq!(client.request_count(), 2);
}

#[tokio::test]
async fn tool_call_budget_trips_before_the_call() {
    let client = ScriptedClient::new(endless(5));
    let mut i = input(static_route(client, None));
    i.budget.max_tool_calls = 2;
    let port = complete_port();
    let out = lp()
        .run(i, &port, &RecSink::default(), &CancellationToken::new())
        .await;
    assert_eq!(out.stop, Stop::BudgetExhausted(BudgetKind::ToolCalls));
    assert_eq!(port.call_names().len(), 2);
}

#[tokio::test]
async fn token_budget_trips() {
    let client = ScriptedClient::new(endless(5));
    let mut i = input(static_route(client.clone(), None));
    i.budget.max_tokens = 20; // each turn uses 15
    let out = lp()
        .run(
            i,
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::BudgetExhausted(BudgetKind::Tokens));
    assert_eq!(client.request_count(), 2);
}

#[tokio::test]
async fn wall_time_budget_trips_on_the_injected_clock() {
    let clock = Arc::new(ManualClock::new());
    let client = ScriptedClient::new(endless(5));
    let mut i = input(static_route(client.clone(), None));
    i.budget.max_wall = Duration::from_secs(60);
    let port = complete_port();
    let c = clock.clone();
    *port.on_call.lock().unwrap() = Some(Box::new(move || c.advance(Duration::from_secs(61))));
    let out = AgentLoop::with_config(clock, fast_cfg())
        .run(i, &port, &RecSink::default(), &CancellationToken::new())
        .await;
    assert_eq!(out.stop, Stop::BudgetExhausted(BudgetKind::WallTime));
    assert_eq!(client.request_count(), 1);
}

#[tokio::test]
async fn cancel_mid_stream() {
    let client = ScriptedClient::new(vec![Script::Hang(vec![StreamEvent::TextDelta {
        index: 0,
        text: "thinking".into(),
    }])]);
    let cancel = CancellationToken::new();
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        c.cancel();
    });
    let out = lp()
        .run(
            input(static_route(client, None)),
            &complete_port(),
            &RecSink::default(),
            &cancel,
        )
        .await;
    assert_eq!(out.stop, Stop::Cancelled);
}

#[tokio::test]
async fn progress_shows_what_the_model_writes_and_never_what_it_thinks() {
    let think = |text: &str| StreamEvent::ThinkingDelta {
        index: 0,
        text: text.into(),
    };
    let write = |text: &str| StreamEvent::TextDelta {
        index: 1,
        text: text.into(),
    };
    let mut ev = vec![
        think("secret plan "),
        write("Reading"),
        think("secret doubt"),
        write(" a"),
    ];
    ev.extend(tool_use(2, "1", "read", p("a")));
    ev.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    // A turn of nothing but thinking says nothing.
    let mut silent = vec![think("secret end")];
    silent.extend(tool_use(1, "2", "complete", p("x")));
    silent.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    // Once at the end of a turn only, and once at every delta.
    for interval in [Duration::from_secs(3600), Duration::ZERO] {
        let client = ScriptedClient::new(vec![
            Script::Events(ev.clone()),
            Script::Events(silent.clone()),
        ]);
        let sink = RecSink::default();
        let mut cfg = fast_cfg();
        cfg.progress_interval = interval;
        AgentLoop::with_config(Arc::new(SystemClock), cfg)
            .run(
                input(static_route(client, None)),
                &complete_port(),
                &sink,
                &CancellationToken::new(),
            )
            .await;
        let said = sink.progress.lock().unwrap().join(" ");
        assert_eq!(said, "Reading a", "{interval:?}");
    }
}

#[tokio::test]
async fn thinking_blocks_are_replayed_verbatim() {
    let thinking = ContentBlock::Thinking {
        text: "plan".into(),
        signature: Some("sig-123".into()),
        redacted: false,
    };
    let opaque = ContentBlock::Opaque {
        family: "anthropic".into(),
        json: json!({"type":"x","blob":[1,2,3]}),
    };
    let mut ev = vec![
        StreamEvent::BlockDone {
            index: 0,
            block: thinking.clone(),
        },
        StreamEvent::BlockDone {
            index: 1,
            block: opaque.clone(),
        },
    ];
    ev.extend(tool_use(2, "1", "read", p("a")));
    ev.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    let client = ScriptedClient::new(vec![
        Script::Events(ev),
        calls(&[("2", "complete", p("x"))]),
    ]);
    lp().run(
        input(static_route(client.clone(), None)),
        &complete_port(),
        &RecSink::default(),
        &CancellationToken::new(),
    )
    .await;
    let req = client.request(1);
    let assistant = &req.messages[1];
    assert_eq!(assistant.role, Role::Assistant);
    assert_eq!(assistant.content[0], thinking);
    assert_eq!(assistant.content[1], opaque);
    assert!(matches!(assistant.content[2], ContentBlock::ToolUse { .. }));
}

#[tokio::test]
async fn elision_keeps_pairs_and_never_edits_the_last_turn() {
    // A big result in turn 1; the window is small so the second request must elide it.
    let big = "x".repeat(4000);
    let port = ScriptedPort::new(vec![
        ToolDef::new("read", false).result(ToolResult::Ok {
            content: big.clone(),
            ends_run: false,
        }),
        ToolDef::new("complete", true).result(complete_ok()),
    ]);
    let client = ScriptedClient::new(vec![
        calls(&[("1", "read", p("a"))]),
        calls(&[("2", "read", p("b"))]),
        calls(&[("3", "complete", p("x"))]),
    ]);
    let sink = RecSink::default();
    let out = lp()
        .run(
            input(static_route(client.clone(), Some(2300))),
            &port,
            &sink,
            &CancellationToken::new(),
        )
        .await;
    // Turn 3: [task, a1(1), r1, a2(2), r2]. r1 is old, r2 is the latest turn.
    assert_eq!(out.stop, Stop::Completed);
    let req = client.request(2);
    let r1 = &req.messages[2];
    let r2 = &req.messages[4];
    let body = |m: &Message| match &m.content[0] {
        ContentBlock::ToolResult { content, .. } => content.clone(),
        _ => panic!("not a result"),
    };
    assert_eq!(
        body(r1),
        vec![ContentBlock::text(
            codemcp_agent_runtime::context::ELIDED_PLACEHOLDER
        )]
    );
    assert_eq!(body(r2), vec![ContentBlock::text(big)]);
    assert_eq!(tool_result_ids(r1), ["1"]);
    assert_eq!(tool_result_ids(r2), ["2"]);
    assert_eq!(sink.event_kinds("elided"), 1);
}

#[tokio::test]
async fn context_exceeded_when_nothing_left_to_elide() {
    let client = ScriptedClient::new(vec![]);
    let mut i = input(static_route(client.clone(), Some(100)));
    i.task = "y".repeat(2000);
    let out = lp()
        .run(
            i,
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::ContextExceeded);
    assert_eq!(client.request_count(), 0);
}

struct TwoRoutes {
    a: Arc<ScriptedClient>,
    b: Arc<ScriptedClient>,
    served: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl RouteSource for TwoRoutes {
    async fn first(&self) -> Result<Route, NoRoute> {
        Ok(Route {
            label: label("A"),
            client: self.a.clone(),
            context_window: None,
            max_output: None,
            lease: None,
        })
    }
    async fn next(&self, _f: &codemcp_llm_api::ApiError) -> Result<Route, NoRoute> {
        self.served.fetch_add(1, Ordering::SeqCst);
        Ok(Route {
            label: label("B"),
            client: self.b.clone(),
            context_window: None,
            max_output: None,
            lease: None,
        })
    }
}

/// Every request goes to the next account of the list.
struct Turns {
    accounts: Vec<(&'static str, Arc<ScriptedClient>)>,
    served: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl RouteSource for Turns {
    async fn first(&self) -> Result<Route, NoRoute> {
        let (account, client) = &self.accounts[self.served.fetch_add(1, Ordering::SeqCst)];
        let mut label = label("ep");
        label.account = (*account).into();
        Ok(Route {
            label,
            client: client.clone(),
            context_window: None,
            max_output: None,
            lease: None,
        })
    }
    async fn next(&self, _f: &codemcp_llm_api::ApiError) -> Result<Route, NoRoute> {
        self.first().await
    }
}

#[tokio::test]
async fn what_only_the_account_that_made_it_can_read_is_not_sent_to_another() {
    let opaque = ContentBlock::Opaque {
        family: "openai-responses".into(),
        json: json!({"type":"reasoning","id":"rs_1","encrypted_content":"x"}),
    };
    let call = ContentBlock::ToolUse {
        id: "1".into(),
        name: "read".into(),
        input: p("a"),
        item_id: Some("fc_1".into()),
    };
    let first = Script::Events(vec![
        StreamEvent::BlockDone {
            index: 0,
            block: opaque.clone(),
        },
        StreamEvent::BlockDone {
            index: 1,
            block: call.clone(),
        },
        StreamEvent::Done {
            stop_reason: StopReason::ToolUse,
        },
    ]);
    let a = ScriptedClient::new(vec![first, calls(&[("3", "complete", p("x"))])]);
    let b = ScriptedClient::new(vec![calls(&[("2", "read", p("b"))])]);
    let src = Arc::new(Turns {
        accounts: vec![("a", a.clone()), ("b", b.clone()), ("a", a.clone())],
        served: Default::default(),
    });
    let out = lp()
        .run(
            input(src),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    let sent = b.request(0).messages;
    assert_eq!(
        sent[1].content,
        [ContentBlock::ToolUse {
            id: "1".into(),
            name: "read".into(),
            input: p("a"),
            item_id: None,
        }]
    );
    assert_eq!(tool_result_ids(&sent[2]), ["1"]);
    // The account that made them gets them back, and the transcript keeps them.
    assert_eq!(a.request(1).messages[1].content, [opaque, call]);
    assert_eq!(out.messages[1], a.request(1).messages[1]);
}

#[tokio::test]
async fn retryable_error_moves_to_the_next_route_and_reports_it() {
    let a = ScriptedClient::new(vec![Script::Fail(api_err(ErrorClass::Overloaded))]);
    let b = ScriptedClient::new(vec![calls(&[("1", "complete", p("x"))])]);
    let src = Arc::new(TwoRoutes {
        a: a.clone(),
        b: b.clone(),
        served: Default::default(),
    });
    let sink = RecSink::default();
    let out = lp()
        .run(
            input(src),
            &complete_port(),
            &sink,
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    let routed: Vec<String> = sink
        .routed
        .lock()
        .unwrap()
        .iter()
        .map(|r| r.endpoint.clone())
        .collect();
    assert_eq!(routed, ["A", "B"]);
    assert_eq!(sink.event_kinds("retry"), 1);
}

#[tokio::test]
async fn mid_stream_failure_is_retried_as_a_whole() {
    let a = ScriptedClient::new(vec![
        Script::Events(vec![
            StreamEvent::BlockDone {
                index: 0,
                block: ContentBlock::text("partial"),
            },
            StreamEvent::Error(api_err(ErrorClass::Network)),
        ]),
        calls(&[("1", "complete", p("x"))]),
    ]);
    let out = lp()
        .run(
            input(static_route(a.clone(), None)),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    // The partial assistant block was discarded: the retried request has the same history.
    assert_eq!(a.request(0).messages, a.request(1).messages);
}

#[tokio::test]
async fn rate_limit_on_a_single_route_backs_off_and_retries() {
    let rl = api_err(ErrorClass::RateLimited {
        retry_after: Some(Duration::from_millis(2)),
    });
    let a = ScriptedClient::new(vec![Script::Fail(rl), calls(&[("1", "complete", p("x"))])]);
    let out = lp()
        .run(
            input(static_route(a.clone(), None)),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(a.request_count(), 2);
}

#[tokio::test]
async fn attempts_are_bounded() {
    let a = ScriptedClient::new(
        (0..10)
            .map(|_| Script::Fail(api_err(ErrorClass::Server)))
            .collect(),
    );
    let out = lp()
        .run(
            input(static_route(a.clone(), None)),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert!(matches!(out.stop, Stop::Provider(_)));
    assert_eq!(a.request_count(), 4);
}

#[tokio::test]
async fn auth_error_is_not_retried() {
    let a = ScriptedClient::new(vec![
        Script::Fail(api_err(ErrorClass::Auth)),
        Script::Fail(api_err(ErrorClass::Auth)),
    ]);
    let out = lp()
        .run(
            input(static_route(a.clone(), None)),
            &complete_port(),
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert!(matches!(out.stop, Stop::Provider(ref e) if e.class == ErrorClass::Auth));
    assert_eq!(a.request_count(), 1);
}

#[tokio::test]
async fn error_after_a_tool_ran_continues_with_the_next_request() {
    // Turn 1 executes a tool; the next request fails once and is retried with the result kept.
    let a = ScriptedClient::new(vec![
        calls(&[("1", "write", p("a"))]),
        Script::Fail(api_err(ErrorClass::Overloaded)),
        calls(&[("2", "complete", p("x"))]),
    ]);
    let port = complete_port();
    let out = lp()
        .run(
            input(static_route(a.clone(), None)),
            &port,
            &RecSink::default(),
            &CancellationToken::new(),
        )
        .await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.call_names(), ["write", "complete"]);
    assert_eq!(a.request(1).messages, a.request(2).messages);
}

#[tokio::test]
async fn follow_up_run_continues_the_transcript_with_fresh_budgets() {
    let thinking = ContentBlock::Thinking {
        text: "plan".into(),
        signature: Some("sig-9".into()),
        redacted: false,
    };
    let mut first_turn = vec![StreamEvent::BlockDone {
        index: 0,
        block: thinking.clone(),
    }];
    first_turn.extend(tool_use(1, "t1", "read", p("a")));
    first_turn.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    let client = ScriptedClient::new(vec![
        Script::Events(first_turn),
        calls(&[("t2", "complete", p("x"))]),
        calls(&[("t3", "read", p("b"))]),
        calls(&[("t4", "complete", p("y"))]),
    ]);
    let port = complete_port();
    let route = static_route(client.clone(), None);
    let mut i1 = input(route.clone());
    i1.budget.max_turns = 2;
    i1.budget.max_tool_calls = 2;
    let first = lp()
        .run(i1, &port, &RecSink::default(), &CancellationToken::new())
        .await;
    assert_eq!(first.stop, Stop::Completed);
    // user task, assistant(thinking+call), results, assistant(complete call), its result
    assert_eq!(first.messages.len(), 5);
    assert_eq!(tool_result_ids(&first.messages[4]), ["t2"]);

    let mut i2 = input(route);
    i2.task = "now do more".into();
    i2.checkpoint = Some("ignored".into());
    i2.budget.max_turns = 2;
    i2.budget.max_tool_calls = 2;
    i2.history = first.messages.clone();
    let second = lp()
        .run(i2, &port, &RecSink::default(), &CancellationToken::new())
        .await;
    assert_eq!(second.stop, Stop::Completed);
    assert_eq!(second.turns, 2);
    assert_eq!(second.tool_calls, 2);

    let req = client.request(2);
    assert_eq!(
        req.messages[..5],
        first.messages[..4]
            .iter()
            .cloned()
            .chain([{
                // the last user message of the first run also carries the follow-up text
                let mut m = first.messages[4].clone();
                m.content.push(ContentBlock::text("now do more"));
                m
            }])
            .collect::<Vec<_>>()[..]
    );
    assert_eq!(req.messages[1].content[0], thinking);
    assert_eq!(req.messages[0].content, vec![ContentBlock::text("do it")]);
    // The follow-up run's transcript extends the seeded one.
    assert_eq!(second.messages[..5], req.messages[..5]);
}
