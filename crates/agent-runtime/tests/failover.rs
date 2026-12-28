//! What a run does when a provider limits, refuses or cuts off a request.
#![allow(missing_docs)]

mod support;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use codemcp_agent_runtime::*;
use codemcp_llm_api::{
    ApiError, CancellationToken, ContentBlock, ErrorClass, ModelInfo, Role, StopReason, StreamEvent,
};
use serde_json::json;
use support::*;

const COOLDOWN: Duration = Duration::from_millis(40);

/// Accounts of one endpoint, each with its scripted client.
fn accounts(list: &[(&str, &Arc<ScriptedClient>)]) -> KeyPool {
    KeyPool::new(
        list.iter()
            .map(|(label, c)| AccountSpec::new(*label, (*c).clone(), 2))
            .collect(),
        PoolConfig {
            base_cooldown: COOLDOWN,
            max_cooldown: Duration::from_millis(200),
        },
        Arc::new(SystemClock),
    )
}

/// Coding work goes to these `(endpoint, model)` pairs in order.
fn source(eps: Vec<(&str, KeyPool, Vec<ModelInfo>)>, refs: &[(&str, &str)]) -> CandidateSource {
    let mut r = Router::new(ModelPolicy {
        workloads: BTreeMap::from([(
            Workload::Coding,
            refs.iter()
                .map(|(e, m)| ModelRef {
                    endpoint: (*e).into(),
                    model: (*m).into(),
                    effort: None,
                })
                .collect(),
        )]),
        default_effort: None,
    });
    for (name, pool, models) in eps {
        r = r.with_endpoint(name, Endpoint { pool, models });
    }
    r.source(&RouteRequest {
        explicit: None,
        workload: Workload::Coding,
        needs_tools: true,
        needs_images: false,
        effort: None,
    })
    .unwrap()
}

fn done() -> Script {
    calls(&[("done", "complete", json!({"path": "x"}))])
}

fn port() -> ScriptedPort {
    ScriptedPort::new(vec![
        ToolDef::new("write", true),
        ToolDef {
            schema: json!({"type": "object"}),
            ..ToolDef::new("reset", true)
        },
        ToolDef::new("complete", true).result(complete_ok()),
    ])
}

fn limit(after: Option<Duration>) -> ApiError {
    ApiError::new(ErrorClass::RateLimited { retry_after: after }, "slow down")
}

fn quota() -> ApiError {
    ApiError {
        retryable: false,
        ..limit(None)
    }
}

async fn run(i: RunInput, port: &ScriptedPort, sink: &RecSink) -> RunOutcome {
    AgentLoop::with_config(Arc::new(SystemClock), fast_cfg())
        .run(i, port, sink, &CancellationToken::new())
        .await
}

fn routed(sink: &RecSink) -> Vec<String> {
    let seen = sink.routed.lock().unwrap();
    seen.iter()
        .map(|r| format!("{}/{}/{}", r.endpoint, r.account, r.model))
        .collect()
}

#[tokio::test]
async fn the_only_account_is_waited_for_and_no_tool_runs_twice() {
    // More limits in a row than a request has attempts.
    let mut script = vec![calls(&[("1", "write", json!({"path": "a"}))])];
    script.extend((0..5).map(|_| Script::Fail(limit(None))));
    script.push(done());
    let a = ScriptedClient::new(script);
    let src = source(vec![("e", accounts(&[("k", &a)]), vec![])], &[("e", "m")]);
    let (port, sink) = (port(), RecSink::default());
    let out = run(input(Arc::new(src)), &port, &sink).await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(a.request_count(), 7);
    assert_eq!(port.call_names(), ["write", "complete"]);
    let waits = sink.waits.lock().unwrap().clone();
    assert_eq!(
        waits.len(),
        10,
        "every wait is told when it starts and ends"
    );
    assert!(waits[0].is_some() && waits[1].is_none());
}

#[tokio::test]
async fn a_run_that_starts_while_every_account_cools_down_waits_too() {
    let a = ScriptedClient::new(vec![done()]);
    let pool = accounts(&[("k", &a)]);
    pool.acquire().await.unwrap().failure(&limit(None));
    let src = source(vec![("e", pool, vec![])], &[("e", "m")]);
    let begun = Instant::now();
    let out = run(input(Arc::new(src)), &port(), &RecSink::default()).await;
    assert_eq!(out.stop, Stop::Completed);
    assert!(begun.elapsed() >= COOLDOWN - Duration::from_millis(5));
}

#[tokio::test]
async fn a_wait_beyond_the_time_of_the_run_ends_it_at_once_and_says_when_to_retry() {
    let hour = Duration::from_secs(3600);
    // The pool cools an account for an hour at most; the provider's own time is what is said.
    for asked in [hour / 2, hour * 5] {
        let a = ScriptedClient::new(vec![Script::Fail(limit(Some(asked)))]);
        let src = source(vec![("e", accounts(&[("k", &a)]), vec![])], &[("e", "m")]);
        let mut i = input(Arc::new(src));
        i.budget.max_wall = Duration::from_secs(60);
        let begun = Instant::now();
        let out = run(i, &port(), &RecSink::default()).await;
        assert!(begun.elapsed() < Duration::from_secs(5));
        let Stop::Provider(e) = out.stop else {
            panic!("{:?}", out.stop)
        };
        assert_eq!(e.message, "slow down");
        let ErrorClass::RateLimited {
            retry_after: Some(after),
        } = e.class
        else {
            panic!("{:?}", e.class)
        };
        assert!(after <= asked && after + Duration::from_secs(5) > asked);
    }
}

#[tokio::test]
async fn a_wait_ends_when_the_run_is_cancelled() {
    let a = ScriptedClient::new(vec![Script::Fail(limit(Some(Duration::from_secs(600))))]);
    let src = source(vec![("e", accounts(&[("k", &a)]), vec![])], &[("e", "m")]);
    let cancel = CancellationToken::new();
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        c.cancel();
    });
    let begun = Instant::now();
    let sink = RecSink::default();
    let out = AgentLoop::with_config(Arc::new(SystemClock), fast_cfg())
        .run(input(Arc::new(src)), &port(), &sink, &cancel)
        .await;
    assert_eq!(out.stop, Stop::Cancelled);
    assert!(begun.elapsed() < Duration::from_secs(5));
    assert_eq!(sink.waits.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_refused_account_is_left_for_another_and_not_asked_again() {
    for refusal in [
        ApiError::new(ErrorClass::Auth, "revoked"),
        ApiError::new(ErrorClass::PermissionDenied, "no credit"),
        quota(),
    ] {
        let a = ScriptedClient::new(vec![Script::Fail(refusal.clone())]);
        let b = ScriptedClient::new(vec![calls(&[("1", "write", json!({"path": "a"}))]), done()]);
        let src = source(
            vec![("e", accounts(&[("a", &a), ("b", &b)]), vec![])],
            &[("e", "m1"), ("e", "m2")],
        );
        let sink = RecSink::default();
        let out = run(input(Arc::new(src)), &port(), &sink).await;
        assert_eq!(out.stop, Stop::Completed, "{refusal}");
        assert_eq!((a.request_count(), b.request_count()), (1, 2), "{refusal}");
        assert_eq!(routed(&sink), ["e/a/m1", "e/b/m1"], "{refusal}");
    }
}

#[tokio::test]
async fn a_model_the_endpoint_does_not_have_is_left_for_the_next_model() {
    let a = ScriptedClient::new(vec![
        Script::Fail(ApiError::new(ErrorClass::NotFound, "no such model")),
        calls(&[("1", "write", json!({"path": "a"}))]),
        done(),
    ]);
    let b = ScriptedClient::new(vec![]);
    let src = source(
        vec![("e", accounts(&[("a", &a), ("b", &b)]), vec![])],
        &[("e", "gone"), ("e", "m2")],
    );
    let sink = RecSink::default();
    let out = run(input(Arc::new(src)), &port(), &sink).await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(routed(&sink), ["e/a/gone", "e/a/m2"]);
}

#[tokio::test]
async fn a_refusal_with_nothing_else_to_use_is_final_after_one_request() {
    for refusal in [
        ApiError::new(ErrorClass::Auth, "revoked"),
        ApiError::new(ErrorClass::PermissionDenied, "no credit"),
        quota(),
    ] {
        let a = ScriptedClient::new(vec![Script::Fail(refusal.clone())]);
        let src = source(
            vec![("e", accounts(&[("a", &a)]), vec![])],
            &[("e", "m1"), ("e", "m2")],
        );
        let out = run(input(Arc::new(src)), &port(), &RecSink::default()).await;
        assert_eq!(out.stop, Stop::Provider(refusal));
        assert_eq!(a.request_count(), 1);
    }
}

#[tokio::test]
async fn an_account_disabled_by_an_earlier_run_is_named_as_the_reason() {
    let a = ScriptedClient::new(vec![]);
    let pool = accounts(&[("a", &a)]);
    let src = source(vec![("e", pool.clone(), vec![])], &[("e", "m")]);
    let revoked = ApiError::new(ErrorClass::Auth, "revoked");
    pool.acquire().await.unwrap().failure(&revoked);
    let out = run(input(Arc::new(src)), &port(), &RecSink::default()).await;
    assert_eq!(out.stop, Stop::Provider(revoked));
}

// ---- answers that are cut off ------------------------------------------------------------------

fn cut(blocks: Vec<ContentBlock>) -> Script {
    let mut ev: Vec<StreamEvent> = blocks
        .into_iter()
        .enumerate()
        .map(|(index, block)| StreamEvent::BlockDone { index, block })
        .collect();
    ev.push(StreamEvent::Done {
        stop_reason: StopReason::MaxTokens,
    });
    Script::Events(ev)
}

fn thinking() -> ContentBlock {
    ContentBlock::Thinking {
        text: "long".into(),
        signature: None,
        redacted: false,
    }
}

fn with_output(client: &Arc<ScriptedClient>, max: Option<u64>, window: Option<u64>) -> RunInput {
    let mut m = ModelInfo::manual("m");
    m.max_output = max;
    m.context_window = window;
    let src = source(
        vec![("e", accounts(&[("k", client)]), vec![m])],
        &[("e", "m")],
    );
    input(Arc::new(src))
}

#[tokio::test]
async fn an_answer_cut_off_once_goes_on_with_a_higher_limit_when_the_model_has_one() {
    let caps = |max, window| async move {
        let a = ScriptedClient::new(vec![
            cut(vec![thinking()]),
            calls(&[("1", "write", json!({"path": "a"}))]),
            done(),
        ]);
        let sink = RecSink::default();
        let out = run(with_output(&a, max, window), &port(), &sink).await;
        assert_eq!(out.stop, Stop::Completed);
        assert_eq!(sink.event_kinds("nudge"), 0);
        let told = a.request(1);
        // Reasoning that nothing follows is not sent back.
        assert!(told.messages.iter().all(|m| m.role == Role::User));
        let said = format!("{:?}", told.messages.last().unwrap().content.last());
        let first = a.request(0).max_output_tokens.unwrap();
        assert!(said.contains(&format!("limit of {first} tokens")), "{said}");
        [0, 1, 2].map(|n| a.request(n).max_output_tokens.unwrap())
    };
    assert_eq!(caps(Some(32_000), None).await, [16_384, 32_000, 16_384]);
    assert_eq!(caps(Some(200_000), None).await, [16_384, 65_536, 16_384]);
    assert_eq!(caps(Some(4_000), None).await, [4_000; 3]);
    assert_eq!(caps(None, None).await, [1024; 3], "nothing is guessed");
    // What does not fit the window beside the input is not asked for.
    let small = caps(Some(64_000), Some(40_000)).await[1];
    assert!((39_000..40_000).contains(&small), "{small}");
}

#[tokio::test]
async fn two_answers_cut_off_in_a_row_end_the_run_with_that_reason() {
    let a = ScriptedClient::new(vec![
        cut(vec![ContentBlock::text("partial")]),
        cut(vec![ContentBlock::text("partial again")]),
    ]);
    let out = run(with_output(&a, None, None), &port(), &RecSink::default()).await;
    assert_eq!(out.stop, Stop::OutputLimit { limit: 1024 });
    assert_eq!(a.request_count(), 2);
}

#[tokio::test]
async fn a_tool_call_that_may_have_lost_its_arguments_does_not_run() {
    let lost = ContentBlock::ToolUse {
        id: "1".into(),
        name: "reset".into(),
        input: json!({}),
        item_id: None,
    };
    let whole = |id: &str| ContentBlock::ToolUse {
        id: id.into(),
        name: "write".into(),
        input: json!({"path": "a"}),
        item_id: None,
    };
    let a = ScriptedClient::new(vec![
        cut(vec![lost]),
        // A complete call is progress, also when the answer was cut off after it.
        cut(vec![whole("2")]),
        cut(vec![whole("3")]),
        done(),
    ]);
    let port = port();
    let out = run(with_output(&a, None, None), &port, &RecSink::default()).await;
    assert_eq!(out.stop, Stop::Completed);
    assert_eq!(port.call_names(), ["write", "write", "complete"]);
}
