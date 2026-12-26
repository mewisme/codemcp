//! Policy to candidates.
#![allow(missing_docs)]

mod support;

use std::collections::BTreeMap;
use std::sync::Arc;

use codemcp_agent_runtime::*;
use codemcp_llm_api::{ApiError, Capabilities, ErrorClass, ModelInfo};
use support::*;

fn endpoint(clock: &Arc<ManualClock>, models: Vec<ModelInfo>) -> Endpoint {
    Endpoint {
        pool: KeyPool::new(
            vec![AccountSpec::new("k", ScriptedClient::new(vec![]), 2)],
            PoolConfig::default(),
            clock.clone(),
        ),
        models,
    }
}

fn model(id: &str, tools: Option<bool>, vision: Option<bool>) -> ModelInfo {
    let mut m = ModelInfo::manual(id);
    m.capabilities = Capabilities {
        tools,
        vision,
        ..Capabilities::default()
    };
    m
}

fn mref(ep: &str, m: &str) -> ModelRef {
    ModelRef {
        endpoint: ep.into(),
        model: m.into(),
        effort: None,
    }
}

fn req(workload: Workload) -> RouteRequest {
    RouteRequest {
        explicit: None,
        workload,
        needs_tools: true,
        needs_images: false,
        effort: None,
    }
}

fn with_levels(id: &str, levels: &[&str]) -> ModelInfo {
    let mut m = model(id, None, None);
    m.capabilities.effort_levels = Some(levels.iter().map(|l| (*l).to_owned()).collect());
    m
}

fn policy(list: Vec<ModelRef>) -> ModelPolicy {
    ModelPolicy {
        workloads: BTreeMap::from([(Workload::Coding, list)]),
        default_effort: Some("medium".into()),
    }
}

fn ids(c: &[Candidate]) -> Vec<String> {
    c.iter()
        .map(|c| format!("{}/{}", c.endpoint, c.model))
        .collect()
}

#[test]
fn explicit_beats_the_workload_mapping() {
    let clock = Arc::new(ManualClock::new());
    let r = Router::new(policy(vec![mref("a", "m1")]))
        .with_endpoint("a", endpoint(&clock, vec![]))
        .with_endpoint("b", endpoint(&clock, vec![with_levels("other", &["high"])]));
    let mut q = req(Workload::Coding);
    q.explicit = Some(ModelRef {
        effort: Some("high".into()),
        ..mref("b", "other")
    });
    let c = r.plan(&q).unwrap();
    assert_eq!(ids(&c), ["b/other"]);
    assert_eq!(c[0].effort.as_deref(), Some("high"));
}

#[test]
fn effort_is_sent_only_where_the_model_lists_it() {
    let clock = Arc::new(ManualClock::new());
    let mut no_effort = with_levels("off", &["medium"]);
    no_effort.capabilities.effort = Some(false);
    let r = Router::new(policy(vec![
        mref("a", "lists"),
        mref("a", "other-levels"),
        mref("a", "off"),
        mref("a", "unknown"),
    ]))
    .with_endpoint(
        "a",
        endpoint(
            &clock,
            vec![
                with_levels("lists", &["low", "medium"]),
                with_levels("other-levels", &["low"]),
                no_effort,
            ],
        ),
    );
    let effort = |q: &RouteRequest| -> Vec<Option<String>> {
        r.plan(q).unwrap().into_iter().map(|c| c.effort).collect()
    };
    let mut q = req(Workload::Coding);
    // The policy default ("medium") is not inherited by a model that does not list it.
    assert_eq!(effort(&q), [Some("medium".to_owned()), None, None, None]);
    q.effort = Some("low".into());
    assert_eq!(
        effort(&q),
        [Some("low".to_owned()), Some("low".to_owned()), None, None]
    );
}

#[tokio::test]
async fn an_account_without_access_to_a_model_is_never_leased_for_it() {
    let clock = Arc::new(ManualClock::new());
    let ep = Endpoint {
        pool: KeyPool::new(
            vec![
                AccountSpec::new("basic", ScriptedClient::new(vec![]), 4),
                AccountSpec::new("pro", ScriptedClient::new(vec![]), 4),
            ],
            PoolConfig::default(),
            clock.clone(),
        ),
        models: vec![],
    };
    let r = Router::new(policy(vec![mref("a", "nobody"), mref("a", "big")]))
        .with_endpoint("a", ep)
        .with_access(
            "a",
            Arc::new(|m: &str| match m {
                "big" => Some(vec!["pro".to_owned()]),
                "nobody" => Some(Vec::new()),
                _ => None,
            }),
        );
    let q = req(Workload::Coding);
    assert_eq!(ids(&r.plan(&q).unwrap()), ["a/big"]);
    let source = r.source(&q).unwrap();
    let first = source.first().await.unwrap();
    assert_eq!(first.label.account, "pro");
    let again = source.next(&api_err(ErrorClass::Server)).await.unwrap();
    assert_eq!(again.label.account, "pro");
}

#[test]
fn known_false_excludes_unknown_keeps() {
    let clock = Arc::new(ManualClock::new());
    let models = vec![
        model("notools", Some(false), None),
        model("unknown", None, None),
        model("novision", Some(true), Some(false)),
        model("vision", Some(true), Some(true)),
    ];
    let r = Router::new(policy(vec![
        mref("a", "notools"),
        mref("a", "unknown"),
        mref("a", "novision"),
        mref("a", "vision"),
        mref("a", "undiscovered"),
    ]))
    .with_endpoint("a", endpoint(&clock, models));
    let c = r.plan(&req(Workload::Coding)).unwrap();
    assert_eq!(
        ids(&c),
        ["a/unknown", "a/novision", "a/vision", "a/undiscovered"]
    );
    assert_eq!(c[0].effort, None, "unknown levels: the provider decides");
    let mut q = req(Workload::Coding);
    q.needs_images = true;
    assert_eq!(
        ids(&r.plan(&q).unwrap()),
        ["a/unknown", "a/vision", "a/undiscovered"]
    );
}

#[test]
fn no_match_is_an_error_with_a_reason() {
    let clock = Arc::new(ManualClock::new());
    let r = Router::new(policy(vec![mref("a", "notools"), mref("ghost", "x")])).with_endpoint(
        "a",
        endpoint(&clock, vec![model("notools", Some(false), None)]),
    );
    let RouteError::NoRoute { reason } = r.plan(&req(Workload::Coding)).unwrap_err();
    assert!(reason.contains("does not support tools"), "{reason}");
    assert!(reason.contains("ghost/x"), "{reason}");
    let RouteError::NoRoute { reason } = r.plan(&req(Workload::Light)).unwrap_err();
    assert!(reason.contains("light"), "{reason}");
}

#[tokio::test]
async fn fully_disabled_endpoint_is_skipped() {
    let clock = Arc::new(ManualClock::new());
    let a = endpoint(&clock, vec![]);
    a.pool
        .acquire()
        .await
        .unwrap()
        .failure(&api_err(ErrorClass::Auth));
    let r = Router::new(policy(vec![mref("a", "m"), mref("b", "m")]))
        .with_endpoint("a", a)
        .with_endpoint("b", endpoint(&clock, vec![]));
    assert_eq!(ids(&r.plan(&req(Workload::Coding)).unwrap()), ["b/m"]);
}

#[tokio::test]
async fn candidate_source_walks_the_list_and_skips_cooling_pools() {
    let clock = Arc::new(ManualClock::new());
    let a = endpoint(&clock, vec![]);
    let b = endpoint(&clock, vec![]);
    let r = Router::new(policy(vec![mref("a", "m"), mref("b", "m")]))
        .with_endpoint("a", a.clone())
        .with_endpoint("b", b);
    let src = r.source(&req(Workload::Coding)).unwrap();
    let err = ApiError::new(ErrorClass::Overloaded, "x");
    let first = src.first().await.unwrap();
    assert_eq!(first.label.endpoint, "a");
    drop(first);
    let second = src.next(&err).await.unwrap();
    assert_eq!(second.label.endpoint, "b");
    // Wraps around to the first candidate.
    drop(second);
    assert_eq!(src.next(&err).await.unwrap().label.endpoint, "a");
    // With `a` cooling, first() falls through to b.
    a.pool.acquire().await.unwrap().failure(&ApiError::new(
        ErrorClass::RateLimited { retry_after: None },
        "x",
    ));
    assert_eq!(src.first().await.unwrap().label.endpoint, "b");
}
