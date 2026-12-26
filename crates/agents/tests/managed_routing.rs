//! Ordered backends, failover, live capacity, per-attempt route and usage, and the per-agent
//! policy of managed agents.
#![allow(missing_docs)]

use codemcp_agents::managed::*;
use codemcp_path_policy::PolicySpec;
use codemcp_protocol::Category;
use serde_json::json;
use std::sync::Arc;

const CTRL: &str = "ctrl:owner";

fn backend(id: &str, capacity: u32) -> BackendInfo {
    BackendInfo {
        id: id.into(),
        kind: BackendKind::ManagedAutonomous,
        can_run_unattended: true,
        supports_tool_calls: true,
        supports_followup: false,
        requires_login: false,
        capacity,
        last_verified_ms: None,
        failure_reason: None,
    }
}

fn rig() -> (Manager, Arc<ManualClock>) {
    let clock = Arc::new(ManualClock::new(1_000_000));
    let m = Manager::new(
        Store::open_in_memory().unwrap(),
        clock.clone(),
        RecoveryPolicy::default(),
        Limits::default(),
    )
    .unwrap();
    (m, clock)
}

fn req(first: &BackendInfo, rest: &[BackendInfo], prompt: &str) -> SpawnRequest {
    SpawnRequest {
        controller: CTRL.into(),
        workspace_identity: "ws:A".into(),
        generation: 1,
        parent_id: None,
        parent_session: None,
        backend: first.clone(),
        fallbacks: rest.to_vec(),
        scopes: vec![Category::Read, Category::Write],
        policy: None,
        options: None,
        task_prompt: prompt.into(),
        idempotency_key: None,
    }
}

fn spawned(effects: &[Effect]) -> Option<(String, i64, String)> {
    effects.iter().find_map(|e| match e {
        Effect::SpawnAttempt {
            agent_id,
            attempt,
            backend,
            ..
        } => Some((agent_id.clone(), *attempt, backend.clone())),
        _ => None,
    })
}

fn attempts(m: &Manager, id: &str) -> Vec<String> {
    m.owner_get(id).unwrap()["attempts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["backend"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn a_failed_attempt_moves_to_the_next_backend_in_order_and_wraps_around() {
    let (m, clock) = rig();
    let (a, b) = (backend("a", 1), backend("b", 1));
    let out = m.spawn(req(&a, std::slice::from_ref(&b), "task")).unwrap();
    let (id, n, on) = spawned(&out.effects).unwrap();
    assert_eq!((n, on.as_str()), (1, "a"));

    m.attempt_exited(&id, 1, ExitInfo::default()).unwrap();
    clock.advance_secs(60);
    let (_, n, on) = spawned(&m.tick().unwrap()).unwrap();
    assert_eq!(
        (n, on.as_str()),
        (2, "b"),
        "failover goes to the second backend"
    );

    m.attempt_exited(&id, 2, ExitInfo::default()).unwrap();
    clock.advance_secs(60);
    let (_, n, on) = spawned(&m.tick().unwrap()).unwrap();
    assert_eq!((n, on.as_str()), (3, "a"), "and wraps around");
    assert_eq!(
        attempts(&m, &id),
        ["a", "b", "a"],
        "every attempt records its own backend"
    );
    assert_eq!(m.owner_get(&id).unwrap()["backend"], "a");
}

#[test]
fn one_backend_retries_on_itself_as_before() {
    let (m, clock) = rig();
    let a = backend("a", 1);
    let out = m.spawn(req(&a, &[], "task")).unwrap();
    let (id, ..) = spawned(&out.effects).unwrap();
    m.attempt_exited(&id, 1, ExitInfo::default()).unwrap();
    clock.advance_secs(60);
    let (_, n, on) = spawned(&m.tick().unwrap()).unwrap();
    assert_eq!((n, on.as_str()), (2, "a"));
}

#[test]
fn an_ambiguous_submission_never_fails_over() {
    let (m, clock) = rig();
    let (a, b) = (backend("a", 1), backend("b", 1));
    let out = m.spawn(req(&a, std::slice::from_ref(&b), "task")).unwrap();
    let (id, ..) = spawned(&out.effects).unwrap();
    m.attempt_exited(
        &id,
        1,
        ExitInfo {
            ambiguous_submission: true,
            ..ExitInfo::default()
        },
    )
    .unwrap();
    clock.advance_secs(60);
    assert!(spawned(&m.tick().unwrap()).is_none());
    assert_eq!(m.owner_get(&id).unwrap()["state"], "failed");
    assert_eq!(attempts(&m, &id), ["a"]);
}

#[test]
fn a_new_agent_starts_on_the_first_backend_with_room() {
    let (m, _) = rig();
    let (a, b) = (backend("a", 1), backend("b", 1));
    let first = m.spawn(req(&a, std::slice::from_ref(&b), "one")).unwrap();
    assert_eq!(spawned(&first.effects).unwrap().2, "a");
    let second = m.spawn(req(&a, std::slice::from_ref(&b), "two")).unwrap();
    assert_eq!(spawned(&second.effects).unwrap().2, "b", "a is full, so b");
    let third = m.spawn(req(&a, std::slice::from_ref(&b), "three")).unwrap();
    assert_eq!(third.state, AgentState::Queued);
}

#[test]
fn live_capacity_overrides_the_capacity_stored_at_spawn() {
    let (m, _) = rig();
    let a = backend("a", 4);
    m.set_capacity_resolver(Arc::new(|id| (id == "a").then_some(0)));
    let queued = m.spawn(req(&a, &[], "waits")).unwrap();
    assert_eq!(
        queued.state,
        AgentState::Queued,
        "the backend was switched off"
    );
    assert!(m.drain_queue().unwrap().is_empty());

    m.set_capacity_resolver(Arc::new(|_| Some(2)));
    let effects = m.drain_queue().unwrap();
    assert_eq!(spawned(&effects).unwrap().0, queued.agent_id);
}

#[test]
fn route_and_usage_are_recorded_per_attempt_and_usage_adds_up() {
    let (m, _) = rig();
    let a = backend("a", 1);
    let out = m.spawn(req(&a, &[], "task")).unwrap();
    let (id, n, _) = spawned(&out.effects).unwrap();
    m.attempt_routed(
        &id,
        n,
        &Route {
            endpoint: Some("work\u{7}-gateway".into()),
            account: Some("key-2".into()),
            model: Some("m-1".into()),
            effort: None,
        },
    )
    .unwrap();
    for _ in 0..2 {
        m.attempt_usage(
            &id,
            n,
            &AttemptUsage {
                requests: 1,
                input_tokens: 100,
                output_tokens: 7,
                ..AttemptUsage::default()
            },
        )
        .unwrap();
    }
    let view = m.owner_get(&id).unwrap();
    let att = &view["attempts"][0];
    assert_eq!(
        att["route"]["endpoint"], "work-gateway",
        "control characters are dropped"
    );
    assert_eq!(att["route"]["account"], "key-2");
    assert_eq!(att["usage"]["requests"], 2);
    assert_eq!(att["usage"]["inputTokens"], 200);
    assert_eq!(
        m.attempt_usage(&id, 99, &AttemptUsage::default()),
        Err(ManagedError::NotFound)
    );
}

fn layer(read: &[&str], write: &[&str]) -> PolicySpec {
    PolicySpec {
        read: Some(read.iter().map(ToString::to_string).collect()),
        write: Some(write.iter().map(ToString::to_string).collect()),
        deny: Vec::new(),
    }
}

#[test]
fn a_childs_policy_is_never_wider_than_its_parents() {
    let (m, _) = rig();
    let a = backend("a", 8);
    let mut parent_req = req(&a, &[], "parent");
    parent_req.policy = Some(AgentPolicy {
        tools_allow: Some(vec!["read_file".into(), "search_text".into()]),
        tools_deny: vec!["delete_path".into()],
        path_layers: vec![layer(&["src/**"], &["src/**/*.ts"])],
        capabilities: Vec::new(),
        profiles: Vec::new(),
    });
    let parent = m.spawn(parent_req).unwrap();

    let mut child_req = req(&a, &[], "child");
    child_req.parent_id = Some(parent.agent_id.clone());
    child_req.policy = Some(AgentPolicy {
        tools_allow: Some(vec!["read_file".into(), "write_file".into()]),
        tools_deny: vec!["rename_path".into()],
        path_layers: vec![layer(&["src/a/**"], &["src/a/**"])],
        capabilities: Vec::new(),
        profiles: Vec::new(),
    });
    let child = m.spawn(child_req).unwrap();
    let view = m.owner_get(&child.agent_id).unwrap();
    assert_eq!(view["policy"]["toolsAllow"], json!(["read_file"]));
    assert_eq!(
        view["policy"]["toolsDeny"],
        json!(["delete_path", "rename_path"])
    );
    assert_eq!(
        view["policy"]["pathLayers"].as_array().unwrap().len(),
        2,
        "layers stack"
    );

    let mut bare = req(&a, &[], "inherits");
    bare.parent_id = Some(parent.agent_id);
    let inherited = m.spawn(bare).unwrap();
    assert_eq!(
        m.owner_get(&inherited.agent_id).unwrap()["policy"]["toolsAllow"],
        json!(["read_file", "search_text"]),
        "a child without its own policy inherits the parent's"
    );
}

#[test]
fn an_invalid_policy_is_refused_at_admission() {
    let (m, _) = rig();
    let a = backend("a", 1);
    for bad in [
        AgentPolicy {
            tools_allow: Some(vec!["Read File".into()]),
            ..AgentPolicy::default()
        },
        AgentPolicy {
            path_layers: vec![layer(&["../etc/**"], &[])],
            ..AgentPolicy::default()
        },
        AgentPolicy {
            path_layers: vec![layer(&["!src"], &[])],
            ..AgentPolicy::default()
        },
    ] {
        let mut r = req(&a, &[], "task");
        r.policy = Some(bad);
        assert!(matches!(m.spawn(r), Err(ManagedError::Invalid(_))));
    }
}

#[test]
fn a_policy_reaches_the_childs_authority_after_the_claim() {
    let (m, _) = rig();
    let a = backend("a", 1);
    let mut r = req(&a, &[], "task");
    let policy = AgentPolicy {
        tools_allow: Some(vec!["read_file".into()]),
        path_layers: vec![layer(&["src/**/*.ts"], &[])],
        ..AgentPolicy::default()
    };
    r.policy = Some(policy.clone());
    let out = m.spawn(r).unwrap();
    let Some(Effect::SpawnAttempt {
        agent_id,
        attempt,
        claim_secret,
        ..
    }) = out.effects.into_iter().next()
    else {
        panic!("did not start");
    };
    let key = SessionKey::new("ingress:test", &format!("s-{agent_id}-{attempt}")).unwrap();
    m.claim(&key, &agent_id, &claim_secret).unwrap();
    assert_eq!(m.authority(&key).unwrap().policy, Some(policy));
}

#[test]
fn a_claim_is_pending_from_the_spawn_until_it_is_used_or_expires() {
    let (m, clock) = rig();
    let a = backend("a", 2);
    assert_eq!(m.claims_pending(), 0);
    let out = m.spawn(req(&a, &[], "task")).unwrap();
    assert_eq!(m.claims_pending(), 1);
    let Some(Effect::SpawnAttempt {
        agent_id,
        attempt,
        claim_secret,
        ..
    }) = out.effects.into_iter().next()
    else {
        panic!("did not start");
    };
    let key = SessionKey::new("ingress:test", &format!("s-{agent_id}-{attempt}")).unwrap();
    m.claim(&key, &agent_id, &claim_secret).unwrap();
    assert_eq!(m.claims_pending(), 0, "the claim was used");

    m.spawn(req(&a, &[], "second")).unwrap();
    assert_eq!(m.claims_pending(), 1);
    clock.advance_secs(3600);
    assert_eq!(m.claims_pending(), 0, "an unused claim expires");
}

#[test]
fn spawn_options_reach_every_attempt_and_an_oversized_object_is_refused() {
    let (m, clock) = rig();
    let a = backend("a", 1);
    let mut r = req(&a, &[], "task");
    r.options = Some(json!({"model": "m-1", "budget": {"maxTurns": 5}}));
    let out = m.spawn(r).unwrap();
    let options = |effects: &[Effect]| {
        effects.iter().find_map(|e| match e {
            Effect::SpawnAttempt { options, .. } => options.clone(),
            _ => None,
        })
    };
    assert_eq!(
        options(&out.effects),
        Some(json!({"model": "m-1", "budget": {"maxTurns": 5}}))
    );
    let (id, ..) = spawned(&out.effects).unwrap();
    m.attempt_exited(&id, 1, ExitInfo::default()).unwrap();
    clock.advance_secs(60);
    assert_eq!(
        options(&m.tick().unwrap()),
        Some(json!({"model": "m-1", "budget": {"maxTurns": 5}})),
        "a retry runs with the same options"
    );

    let mut big = req(&a, &[], "task");
    big.options = Some(json!({"note": "x".repeat(MAX_OPTIONS_BYTES + 1)}));
    assert!(matches!(m.spawn(big), Err(ManagedError::Invalid(_))));
    let mut not_object = req(&a, &[], "task");
    not_object.options = Some(json!("model"));
    assert!(matches!(m.spawn(not_object), Err(ManagedError::Invalid(_))));
}
