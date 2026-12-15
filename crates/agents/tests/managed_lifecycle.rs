//! Managed agents: admission, claims, authority, completion, retry and cancellation, all on a
//! manual clock against an in-memory store.
#![allow(missing_docs)]

use codemcp_agents::managed::*;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const CTRL: &str = "ctrl:owner";

struct Rig {
    clock: Arc<ManualClock>,
    m: Arc<Manager>,
}

fn rig_with(policy: RecoveryPolicy, limits: Limits) -> Rig {
    let clock = Arc::new(ManualClock::new(1_000_000));
    let m = Manager::new(
        Store::open_in_memory().unwrap(),
        clock.clone(),
        policy,
        limits,
    )
    .unwrap();
    Rig {
        clock,
        m: Arc::new(m),
    }
}

fn rig() -> Rig {
    rig_with(RecoveryPolicy::default(), Limits::default())
}

fn backend(id: &str, capacity: u32, followup: bool) -> BackendInfo {
    BackendInfo {
        id: id.into(),
        kind: BackendKind::ManagedAutonomous,
        can_run_unattended: true,
        supports_tool_calls: true,
        supports_followup: followup,
        requires_login: false,
        capacity,
        last_verified_ms: None,
        failure_reason: None,
    }
}

fn req(controller: &str, b: &BackendInfo, prompt: &str) -> SpawnRequest {
    SpawnRequest {
        controller: controller.into(),
        workspace_identity: "ws:A".into(),
        generation: 1,
        parent_id: None,
        parent_session: None,
        backend: b.clone(),
        fallbacks: Vec::new(),
        policy: None,
        options: None,
        scopes: vec![Category::Read, Category::Write],
        task_prompt: prompt.into(),
        idempotency_key: None,
    }
}

/// The MCP session of the (browser-driven) child of one attempt, as the gateway would vouch for it.
fn key_of(agent: &str, attempt: i64) -> SessionKey {
    SessionKey::new("ingress:chatgpt", &format!("sess-{agent}-{attempt}")).unwrap()
}

#[derive(Clone, Debug)]
struct Sp {
    agent: String,
    attempt: i64,
    turn: i64,
    key: SessionKey,
    claim: String,
    prompt: String,
    hint: Option<Value>,
}

fn spawns(effects: &[Effect]) -> Vec<Sp> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::SpawnAttempt {
                agent_id,
                attempt,
                turn,
                task_prompt,
                claim_secret,
                session_hint,
                ..
            } => Some(Sp {
                agent: agent_id.clone(),
                attempt: *attempt,
                turn: *turn,
                key: key_of(agent_id, *attempt),
                claim: claim_secret.clone(),
                prompt: task_prompt.clone(),
                hint: session_hint.clone(),
            }),
            _ => None,
        })
        .collect()
}

fn kills(effects: &[Effect]) -> Vec<(String, i64, String)> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::KillAttempt {
                agent_id,
                attempt,
                reason,
                ..
            } => Some((agent_id.clone(), *attempt, reason.clone())),
            _ => None,
        })
        .collect()
}

fn state(m: &Manager, id: &str) -> String {
    m.get(CTRL, id).unwrap()["state"]
        .as_str()
        .unwrap()
        .to_string()
}

fn reason(m: &Manager, id: &str) -> Option<String> {
    m.get(CTRL, id).unwrap()["statusReason"]
        .as_str()
        .map(str::to_string)
}

struct Child {
    id: String,
    t: SessionKey,
    sp: Sp,
}

/// Admit an agent that starts at once, then act as its child: claim from its own session.
fn launch(m: &Manager, r: SpawnRequest) -> Child {
    let out = m.spawn(r).unwrap();
    assert_eq!(out.state, AgentState::Starting);
    let sp = spawns(&out.effects)
        .into_iter()
        .find(|s| s.agent == out.agent_id)
        .expect("a SpawnAttempt effect");
    let t = sp.key.clone();
    m.claim(&t, &sp.agent, &sp.claim).expect("claim");
    Child {
        id: out.agent_id,
        t,
        sp,
    }
}

fn spawn_only(m: &Manager, r: SpawnRequest) -> Sp {
    let out = m.spawn(r).unwrap();
    spawns(&out.effects)
        .into_iter()
        .find(|s| s.agent == out.agent_id)
        .unwrap()
}

fn done(status: &str) -> CompleteInput {
    CompleteInput {
        status: status.into(),
        summary: "all done".into(),
        result_markdown: "# result".into(),
    }
}

fn exit(code: i32) -> ExitInfo {
    ExitInfo {
        code: Some(code),
        ..ExitInfo::default()
    }
}

#[test]
fn state_table_is_exactly_the_documented_one() {
    use AgentState::*;
    let expected: Vec<(AgentState, Vec<AgentState>)> = vec![
        (Queued, vec![Starting, Cancelled, Interrupted]),
        (Starting, vec![Working, Fencing, Interrupted]),
        (
            Working,
            vec![CompletionPending, Fencing, Interrupted, Failed],
        ),
        (
            CompletionPending,
            vec![
                Idle,
                Completed,
                Partial,
                Blocked,
                Cancelled,
                Fencing,
                Interrupted,
            ],
        ),
        (
            Idle,
            vec![
                Starting,
                Working,
                Completed,
                Partial,
                Blocked,
                Cancelled,
                Fencing,
                Interrupted,
            ],
        ),
        (
            Fencing,
            vec![Backoff, Failed, Cancelled, Interrupted, Unknown],
        ),
        (Backoff, vec![Starting, Cancelled, Interrupted]),
    ];
    for from in AgentState::ALL {
        let want: Vec<AgentState> = expected
            .iter()
            .find(|(f, _)| *f == from)
            .map(|(_, t)| t.clone())
            .unwrap_or_default();
        for to in AgentState::ALL {
            assert_eq!(
                allowed_transition(from, to),
                want.contains(&to),
                "{} -> {}",
                from.as_str(),
                to.as_str()
            );
        }
        if from.is_terminal() {
            assert!(want.is_empty());
        }
        assert_eq!(AgentState::parse(from.as_str()), Some(from));
    }
    assert_eq!(
        serde_json::to_string(&AgentState::CompletionPending).unwrap(),
        "\"completion_pending\""
    );
    let terminal: Vec<_> = AgentState::ALL
        .into_iter()
        .filter(|s| s.is_terminal())
        .collect();
    assert_eq!(terminal.len(), 7);
}

#[test]
fn policy_is_validated_and_backoff_is_exponential_and_capped() {
    let p = RecoveryPolicy::default();
    assert!(p.validate().is_ok());
    let secs = |n| p.backoff_delay(n).as_secs();
    assert_eq!(
        (secs(0), secs(1), secs(2), secs(3), secs(4)),
        (2, 2, 4, 8, 16)
    );
    assert_eq!((secs(5), secs(6), secs(100)), (30, 30, 30));
    let bad = |f: &dyn Fn(&mut RecoveryPolicy)| {
        let mut q = RecoveryPolicy::default();
        f(&mut q);
        assert!(q.validate().is_err());
    };
    bad(&|q| q.claim_deadline = Duration::ZERO);
    bad(&|q| q.max_attempts = 0);
    bad(&|q| q.max_attempts = 11);
    bad(&|q| q.backoff_base = Duration::from_secs(60));
    bad(&|q| q.inactivity = Duration::from_secs(4000));
    bad(&|q| q.idle_ttl = Duration::from_secs(10 * 24 * 3600));
    let limits = Limits {
        max_total: 0,
        ..Limits::default()
    };
    assert!(
        Manager::new(
            Store::open_in_memory().unwrap(),
            Arc::new(ManualClock::new(0)),
            RecoveryPolicy::default(),
            limits
        )
        .is_err()
    );
}

#[test]
fn spawn_validates_and_is_idempotent() {
    let r = rig();
    let b = backend("b1", 4, false);
    let mut bad = req(CTRL, &b, "task");
    bad.controller = " ".into();
    assert!(matches!(r.m.spawn(bad), Err(ManagedError::Invalid(_))));
    let mut bad = req(CTRL, &b, "task");
    bad.workspace_identity = String::new();
    assert!(matches!(r.m.spawn(bad), Err(ManagedError::Invalid(_))));
    assert!(matches!(
        r.m.spawn(req(CTRL, &b, &"x".repeat(16 * 1024 + 1))),
        Err(ManagedError::Invalid(_))
    ));
    let mut manual = backend("b2", 4, false);
    manual.can_run_unattended = false;
    assert!(matches!(
        r.m.spawn(req(CTRL, &manual, "task")),
        Err(ManagedError::Unsupported(_))
    ));

    let mut a = req(CTRL, &b, "Do the thing\nsecond line");
    a.idempotency_key = Some("k1".into());
    let first = r.m.spawn(a.clone()).unwrap();
    assert!(first.created);
    assert_eq!(first.effects.len(), 1);
    let again = r.m.spawn(a.clone()).unwrap();
    assert!(!again.created);
    assert_eq!(again.agent_id, first.agent_id);
    assert!(again.effects.is_empty(), "no second attempt");
    assert_eq!(r.m.get(CTRL, &first.agent_id).unwrap()["attempt"], 1);
    // the key is per controller
    let mut other = a.clone();
    other.controller = "ctrl:other".into();
    assert_ne!(r.m.spawn(other).unwrap().agent_id, first.agent_id);
    // the id has the documented shape and the summary is the first line
    let v = r.m.get(CTRL, &first.agent_id).unwrap();
    let id = v["id"].as_str().unwrap();
    assert!(id.starts_with("magent-") && id.len() == 7 + 16);
    assert_eq!(v["summary"], "Do the thing");
}

#[test]
fn capacity_and_queue_are_fifo() {
    let limits = Limits {
        max_total: 2,
        max_queue: 3,
        ..Limits::default()
    };
    let r = rig_with(RecoveryPolicy::default(), limits);
    let b = backend("b1", 8, false);
    let mut ids = Vec::new();
    let mut effects_for = Vec::new();
    for i in 0..5 {
        let out = r.m.spawn(req(CTRL, &b, &format!("task {i}"))).unwrap();
        effects_for.push(out.effects.len());
        ids.push(out.agent_id);
    }
    assert_eq!(effects_for, vec![1, 1, 0, 0, 0]);
    assert_eq!(state(&r.m, &ids[2]), "queued");
    assert!(matches!(
        r.m.spawn(req(CTRL, &b, "overflow")),
        Err(ManagedError::Limit(_))
    ));

    // finishing the first running agent starts the OLDEST queued one, and only it
    let cancel = r.m.cancel(CTRL, &ids[0]).unwrap();
    assert_eq!(cancel.state, AgentState::Fencing);
    let after = r.m.attempt_exited(&ids[0], 1, exit(0)).unwrap();
    let started = spawns(&after);
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].agent, ids[2]);
    let after = {
        r.m.cancel(CTRL, &ids[1]).unwrap();
        r.m.attempt_exited(&ids[1], 1, exit(0)).unwrap()
    };
    assert_eq!(spawns(&after)[0].agent, ids[3]);
    assert_eq!(state(&r.m, &ids[4]), "queued");
}

#[test]
fn per_backend_capacity_queues_only_that_backend() {
    let r = rig();
    let slow = backend("slow", 1, false);
    let fast = backend("fast", 4, false);
    r.m.spawn(req(CTRL, &slow, "a")).unwrap();
    let queued = r.m.spawn(req(CTRL, &slow, "b")).unwrap();
    assert_eq!(queued.state, AgentState::Queued);
    let other = r.m.spawn(req(CTRL, &fast, "c")).unwrap();
    assert_eq!(other.state, AgentState::Starting);
}

#[test]
fn per_controller_and_children_limits() {
    let limits = Limits {
        max_agents_per_controller: 2,
        ..Limits::default()
    };
    let r = rig_with(RecoveryPolicy::default(), limits);
    let b = backend("b", 8, false);
    r.m.spawn(req(CTRL, &b, "1")).unwrap();
    r.m.spawn(req(CTRL, &b, "2")).unwrap();
    assert!(matches!(
        r.m.spawn(req(CTRL, &b, "3")),
        Err(ManagedError::Limit(_))
    ));
    r.m.spawn(req("ctrl:other", &b, "1")).unwrap();

    let limits = Limits {
        max_children_per_parent: 2,
        ..Limits::default()
    };
    let r = rig_with(RecoveryPolicy::default(), limits);
    let parent = r.m.spawn(req(CTRL, &b, "parent")).unwrap().agent_id;
    for i in 0..2 {
        let mut c = req(CTRL, &b, &format!("child {i}"));
        c.parent_id = Some(parent.clone());
        r.m.spawn(c).unwrap();
    }
    let mut c = req(CTRL, &b, "child 3");
    c.parent_id = Some(parent);
    assert!(matches!(r.m.spawn(c), Err(ManagedError::Limit(_))));
}

#[test]
fn scopes_must_be_a_subset_and_grandchildren_are_refused() {
    let r = rig();
    let b = backend("b", 8, false);
    let parent = r.m.spawn(req(CTRL, &b, "parent")).unwrap().agent_id;
    let mut child = req(CTRL, &b, "child");
    child.parent_id = Some(parent.clone());
    child.scopes = vec![Category::Read];
    let child_id = r.m.spawn(child.clone()).unwrap().agent_id;
    assert_eq!(r.m.get(CTRL, &child_id).unwrap()["parentId"], json!(parent));
    assert_eq!(r.m.get(CTRL, &child_id).unwrap()["depth"], 1);
    assert_eq!(r.m.get(CTRL, &child_id).unwrap()["rootId"], json!(parent));

    let mut escalate = child.clone();
    escalate.scopes = vec![Category::Read, Category::Execute];
    assert_eq!(
        r.m.spawn(escalate).unwrap_err(),
        ManagedError::ScopeEscalation
    );
    // a child cannot widen what its parent has either
    let mut wider = child.clone();
    wider.parent_id = Some(child_id.clone());
    wider.scopes = vec![Category::Write];
    assert_eq!(r.m.spawn(wider).unwrap_err(), ManagedError::ScopeEscalation);

    let mut grandchild = child.clone();
    grandchild.parent_id = Some(child_id);
    assert!(matches!(r.m.spawn(grandchild), Err(ManagedError::Limit(_))));
    // somebody else's agent cannot be a parent, and cannot be told apart from a missing one
    let mut foreign = child.clone();
    foreign.controller = "ctrl:other".into();
    assert_eq!(r.m.spawn(foreign).unwrap_err(), ManagedError::NotFound);
    let mut missing = child;
    missing.parent_id = Some("magent-0000000000000000".into());
    assert_eq!(r.m.spawn(missing).unwrap_err(), ManagedError::NotFound);
}

#[test]
fn claim_succeeds_once_and_moves_to_working() {
    let r = rig();
    let b = backend("b", 4, false);
    let sp = spawn_only(&r.m, req(CTRL, &b, "task"));
    assert_eq!(state(&r.m, &sp.agent), "starting");
    let t = sp.key.clone();
    assert_eq!(
        r.m.session_binding(&t).unwrap(),
        None,
        "not bound before the claim"
    );
    let auth = r.m.claim(&t, &sp.agent, &sp.claim).unwrap();
    assert_eq!(auth.agent_id, sp.agent);
    assert_eq!(auth.attempt, 1);
    assert_eq!(auth.parent_controller, CTRL);
    assert_eq!(auth.workspace_identity, "ws:A");
    assert_eq!(auth.generation, 1);
    assert_eq!(auth.scopes, vec![Category::Read, Category::Write]);
    assert_eq!(state(&r.m, &sp.agent), "working");
    assert_eq!(
        r.m.session_binding(&t).unwrap(),
        Some(SessionBindingInfo {
            agent_id: sp.agent.clone(),
            attempt: 1,
            active: true
        })
    );
    let diag = r.m.claim_diagnosed(&t, &sp.agent, &sp.claim).unwrap_err();
    assert_eq!(diag.error, ClaimError::Rejected);
    assert_eq!(diag.reason, ClaimReason::Reused);
    // another session with the right secret cannot take a consumed claim either
    let other = SessionKey::new("ingress:chatgpt", "intruder").unwrap();
    let diag =
        r.m.claim_diagnosed(&other, &sp.agent, &sp.claim)
            .unwrap_err();
    assert_eq!(diag.reason, ClaimReason::Reused);
    assert_eq!(r.m.session_binding(&other).unwrap(), None);
}

#[test]
fn session_keys_are_bounded_and_match_exactly() {
    assert!(SessionKey::new("", "s").is_none());
    assert!(SessionKey::new("p", "").is_none());
    assert!(SessionKey::new(&"p".repeat(257), "s").is_none());
    assert!(SessionKey::new("p", &"s".repeat(257)).is_none());
    assert!(SessionKey::new(&"p".repeat(256), &"s".repeat(256)).is_some());
    assert!(SessionKey::new("a\0b", "c").is_none());
    assert_eq!(SessionKey::new("p", "s"), SessionKey::new("p", "s"));
    assert_ne!(SessionKey::new("p", "s"), SessionKey::new("q", "s"));
    // the split between the parts is part of the identity
    assert_ne!(SessionKey::new("ab", "c"), SessionKey::new("a", "bc"));
    assert!(
        !format!("{:?}", SessionKey::new("principal-x", "session-y").unwrap())
            .contains("session-y")
    );
}

#[test]
fn parallel_claims_have_exactly_one_winner() {
    for _ in 0..5 {
        let r = rig();
        let b = backend("b", 4, false);
        let sp = spawn_only(&r.m, req(CTRL, &b, "task"));
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let (m, sp) = (r.m.clone(), sp.clone());
                std::thread::spawn(move || {
                    let key = SessionKey::new("ingress:chatgpt", &format!("racer-{i}")).unwrap();
                    m.claim(&key, &sp.agent, &sp.claim).is_ok().then_some(key)
                })
            })
            .collect();
        let winners: Vec<_> = handles
            .into_iter()
            .filter_map(|h| h.join().unwrap())
            .collect();
        assert_eq!(winners.len(), 1);
        assert!(r.m.authority(&winners[0]).is_ok());
    }
}

#[test]
fn rejected_claims_say_nothing_and_change_nothing() {
    let r = rig_with(
        RecoveryPolicy::default(),
        Limits {
            max_total: 16,
            ..Limits::default()
        },
    );
    let b = backend("b", 16, false);

    // wrong secret does not burn the real claim
    let sp = spawn_only(&r.m, req(CTRL, &b, "one"));
    let t = sp.key.clone();
    let before = r.m.get(CTRL, &sp.agent).unwrap();
    let f =
        r.m.claim_diagnosed(&t, &sp.agent, "not-the-secret")
            .unwrap_err();
    assert_eq!(
        (f.error, f.reason),
        (ClaimError::Rejected, ClaimReason::WrongSecret)
    );
    assert_eq!(r.m.get(CTRL, &sp.agent).unwrap(), before);
    assert_eq!(r.m.session_binding(&t).unwrap(), None);
    assert!(r.m.claim(&t, &sp.agent, &sp.claim).is_ok());

    // a session already bound to one agent cannot claim another
    let a = launch(&r.m, req(CTRL, &b, "a"));
    let other = spawn_only(&r.m, req(CTRL, &b, "b"));
    let before = r.m.get(CTRL, &other.agent).unwrap();
    let f =
        r.m.claim_diagnosed(&a.t, &other.agent, &other.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::SessionBound);
    assert_eq!(
        r.m.claim(&a.t, "magent-ffffffffffffffff", &a.sp.claim),
        Err(ClaimError::Rejected)
    );
    assert_eq!(r.m.get(CTRL, &other.agent).unwrap(), before);
    assert_eq!(state(&r.m, &other.agent), "starting");

    // the claim secret of one agent never works for another
    let victim = spawn_only(&r.m, req(CTRL, &b, "victim"));
    let f =
        r.m.claim_diagnosed(&victim.key, &victim.agent, &a.sp.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::WrongSecret);

    // expired
    let late = spawn_only(&r.m, req(CTRL, &b, "late"));
    r.clock.advance_secs(121);
    let f =
        r.m.claim_diagnosed(&late.key, &late.agent, &late.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::Expired);
    assert_eq!(state(&r.m, &late.agent), "starting");

    // after cancel
    let c = spawn_only(&r.m, req(CTRL, &b, "cancel"));
    r.m.cancel(CTRL, &c.agent).unwrap();
    let f = r.m.claim_diagnosed(&c.key, &c.agent, &c.claim).unwrap_err();
    assert_eq!(f.reason, ClaimReason::Fenced);
    assert_eq!(r.m.session_binding(&c.key).unwrap(), None);
    assert_eq!(state(&r.m, &c.agent), "fencing");
}

#[test]
fn the_parent_session_can_never_claim_its_child() {
    let r = rig();
    let b = backend("b", 4, false);
    let parent_key = SessionKey::new("ingress:chatgpt", "parent-session").unwrap();
    let mut rq = req(CTRL, &b, "task");
    rq.parent_session = Some(parent_key.clone());
    let sp = spawn_only(&r.m, rq);
    let f =
        r.m.claim_diagnosed(&parent_key, &sp.agent, &sp.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::ParentSession);
    assert_eq!(state(&r.m, &sp.agent), "starting");
    assert_eq!(r.m.session_binding(&parent_key).unwrap(), None);
    // the same principal with another session still needs (and may use) the secret
    assert!(r.m.claim(&sp.key, &sp.agent, &sp.claim).is_ok());
    // a different principal with the parent's session id is a different session
    let mut rq = req(CTRL, &b, "task 2");
    rq.parent_session = Some(parent_key);
    let sp2 = spawn_only(&r.m, rq);
    let lookalike = SessionKey::new("ingress:other", "parent-session").unwrap();
    assert!(r.m.claim(&lookalike, &sp2.agent, &sp2.claim).is_ok());
}

#[test]
fn a_session_with_a_wrong_principal_has_no_authority() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    let spoof = SessionKey::new("ingress:evil", &format!("sess-{}-1", c.id)).unwrap();
    assert_ne!(spoof, c.t);
    assert_eq!(r.m.authority(&spoof), Err(AuthError::Revoked));
    assert_eq!(r.m.session_binding(&spoof).unwrap(), None);
    assert_eq!(
        r.m.checkpoint(&spoof, "x", None),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.complete(&spoof, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    assert!(r.m.authority(&c.t).is_ok());
}

#[test]
fn a_fenced_session_can_never_claim_again() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    // silent child: fenced for inactivity, then a second attempt starts
    r.clock.advance_secs(600);
    r.m.tick().unwrap();
    r.m.attempt_exited(&c.id, 1, exit(1)).unwrap();
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    assert_eq!(second.attempt, 2);
    assert_eq!(
        r.m.session_binding(&c.t).unwrap(),
        Some(SessionBindingInfo {
            agent_id: c.id.clone(),
            attempt: 1,
            active: false
        }),
        "the old session stays known as a child, inactive"
    );
    // the old session is dead even with the NEW attempt's right secret
    let f = r.m.claim_diagnosed(&c.t, &c.id, &second.claim).unwrap_err();
    assert_eq!(f.reason, ClaimReason::SessionBound);
    assert_eq!(state(&r.m, &c.id), "starting");
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert!(r.m.claim(&second.key, &second.agent, &second.claim).is_ok());
}

#[test]
fn claim_of_a_replaced_attempt_is_rejected() {
    let r = rig();
    let b = backend("b", 4, false);
    let first = spawn_only(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(121);
    r.m.tick().unwrap();
    r.m.attempt_exited(&first.agent, 1, exit(1)).unwrap();
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    assert_eq!(second.attempt, 2);
    assert_ne!(first.claim, second.claim, "a retry gets a NEW claim secret");
    // the old claim secret is dead, from any session
    let f =
        r.m.claim_diagnosed(&first.key, &first.agent, &first.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::WrongSecret);
    assert_eq!(state(&r.m, &first.agent), "starting");
    assert!(r.m.claim(&second.key, &second.agent, &second.claim).is_ok());
}

#[test]
fn authority_is_derived_per_call_and_revoked() {
    let r = rig();
    let b = backend("b", 4, false);

    // complete revokes new calls but allows draining
    let c = launch(&r.m, req(CTRL, &b, "task"));
    assert!(r.m.authority(&c.t).is_ok());
    r.m.call_started(&c.t, "op1").unwrap();
    r.m.complete(&c.t, done("completed")).unwrap();
    assert_eq!(
        r.m.authority(&c.t),
        Err(AuthError::NotWorking(AgentState::CompletionPending))
    );
    assert!(r.m.drain_authority(&c.t).is_ok());
    assert_eq!(
        r.m.call_started(&c.t, "op2"),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(r.m.in_flight(&c.t), 1);
    r.m.call_finished(&c.t, "op1", CallOutcome::Completed)
        .unwrap();
    assert_eq!(r.m.in_flight(&c.t), 0);
    let effects = r.m.finish_completion(&c.id, 1).unwrap();
    assert_eq!(kills(&effects).len(), 1, "the finished child is reaped");
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert_eq!(
        r.m.session_binding(&c.t).unwrap().map(|b| b.active),
        Some(false)
    );

    // cancel revokes at once
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert_eq!(
        r.m.checkpoint(&c.t, "x", None),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(r.m.reasoning(&c.t, "x"), Err(ManagedError::Unauthorized));
    assert_eq!(
        r.m.complete(&c.t, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.call_started(&c.t, "op"),
        Err(ManagedError::Unauthorized)
    );
}

#[test]
fn completion_is_canonical_bounded_and_child_attested() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));

    for bad in [
        CompleteInput {
            status: "done".into(),
            ..done("completed")
        },
        CompleteInput {
            status: String::new(),
            ..done("completed")
        },
        CompleteInput {
            result_markdown: "x".repeat(64 * 1024 + 1),
            ..done("completed")
        },
        CompleteInput {
            summary: "x".repeat(1025),
            ..done("completed")
        },
    ] {
        assert!(matches!(
            r.m.complete(&c.t, bad),
            Err(ManagedError::Invalid(_))
        ));
    }
    assert_eq!(
        state(&r.m, &c.id),
        "working",
        "a rejected completion changes nothing"
    );

    let max = CompleteInput {
        status: "partial".into(),
        summary: "s".repeat(1024),
        result_markdown: "m".repeat(64 * 1024),
    };
    let first = r.m.complete(&c.t, max.clone()).unwrap();
    assert_eq!(first.provenance, "child-attested");
    assert_eq!(
        (first.turn, first.attempt, first.status),
        (1, 1, CompletionStatus::Partial)
    );
    assert_eq!(state(&r.m, &c.id), "completion_pending");
    // identical repeat: idempotent, same stored completion
    assert_eq!(r.m.complete(&c.t, max).unwrap(), first);
    // contradicting repeat
    assert_eq!(
        r.m.complete(&c.t, done("completed")),
        Err(ManagedError::Conflict("completion_exists".into()))
    );
    let v = r.m.get(CTRL, &c.id).unwrap();
    assert_eq!(v["result"]["status"], "partial");
    assert_eq!(v["result"]["provenance"], "child-attested");
    assert!(
        v["result"]["provenanceNote"]
            .as_str()
            .unwrap()
            .contains("not verified")
    );

    // no follow-up support: the turn ends in the terminal state of its status
    r.m.finish_completion(&c.id, 1).unwrap();
    assert_eq!(state(&r.m, &c.id), "partial");
    // a stale attempt cannot finish anything
    assert!(r.m.finish_completion(&c.id, 7).unwrap().is_empty());
}

#[test]
fn completion_after_fence_is_rejected_and_drain_finishes_by_tick() {
    let r = rig();
    let b = backend("b", 4, false);
    let fenced = launch(&r.m, req(CTRL, &b, "task"));
    r.m.cancel(CTRL, &fenced.id).unwrap();
    assert_eq!(
        r.m.complete(&fenced.t, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(state(&r.m, &fenced.id), "fencing");

    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.complete(&c.t, done("blocked")).unwrap();
    r.clock.advance_secs(9);
    assert!(
        r.m.tick()
            .unwrap()
            .iter()
            .all(|e| !matches!(e, Effect::SpawnAttempt { .. }))
    );
    assert_eq!(state(&r.m, &c.id), "completion_pending");
    r.clock.advance_secs(1);
    r.m.tick().unwrap();
    assert_eq!(state(&r.m, &c.id), "blocked");
}

#[test]
fn checkpoint_is_bounded_and_revisioned() {
    let r = rig();
    let c = launch(&r.m, req(CTRL, &backend("b", 4, false), "task"));
    assert!(matches!(
        r.m.checkpoint(&c.t, &"x".repeat(8 * 1024 + 1), None),
        Err(ManagedError::Invalid(_))
    ));
    assert_eq!(
        r.m.checkpoint(&c.t, &"x".repeat(8 * 1024), Some(0))
            .unwrap(),
        1
    );
    assert_eq!(
        r.m.checkpoint(&c.t, "stale", Some(0)),
        Err(ManagedError::Conflict("stale_revision".into()))
    );
    assert_eq!(r.m.checkpoint(&c.t, "replaced", Some(1)).unwrap(), 2);
    let v = r.m.get(CTRL, &c.id).unwrap();
    assert_eq!(v["progress"]["hasCheckpoint"], true);
    assert_eq!(v["progress"]["checkpointRevision"], 2);
    assert!(
        !v.to_string().contains("replaced"),
        "views show presence, not the text"
    );
}

#[test]
fn reasoning_is_sanitized_redacted_and_ringed() {
    let r = rig();
    let c = launch(&r.m, req(CTRL, &backend("b", 4, false), "task"));
    let hex64 = "ab".repeat(32);
    for line in [
        "using key sk-abcdefghijklmnopqrstuvwx now".to_string(),
        "Authorization: Bearer abc.def-123".to_string(),
        format!("hash {hex64} seen"),
        "bell\u{7} and\nnewline".to_string(),
    ] {
        r.m.reasoning(&c.t, &line).unwrap();
    }
    assert!(matches!(
        r.m.reasoning(&c.t, " \u{7} "),
        Err(ManagedError::Invalid(_))
    ));
    let lines: Vec<String> = r.m.get(CTRL, &c.id).unwrap()["progress"]["reasoning"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l.as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        lines,
        vec![
            "using key [redacted] now",
            "Authorization: Bearer [redacted]",
            "hash [redacted] seen",
            "bell and newline",
        ]
    );
    // clipped and ringed
    r.m.reasoning(&c.t, &"word ".repeat(300)).unwrap();
    for i in 0..60 {
        r.m.reasoning(&c.t, &format!("step {i}")).unwrap();
    }
    let v = r.m.get(CTRL, &c.id).unwrap();
    let last: Vec<&str> = v["progress"]["reasoning"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l.as_str().unwrap())
        .collect();
    assert_eq!(
        last,
        vec!["step 55", "step 56", "step 57", "step 58", "step 59"]
    );
}

#[test]
fn redaction_hits_secrets_and_spares_paths_and_prose() {
    assert_eq!(redact_secrets("Bearer abc123"), "Bearer [redacted]");
    assert_eq!(
        redact_secrets("a bearer   tok_en.x b"),
        "a bearer [redacted] b"
    );
    assert_eq!(redact_secrets("sk-proj_abcdef123456"), "[redacted]");
    assert_eq!(redact_secrets(&"0123456789abcdef".repeat(2)), "[redacted]");
    assert_eq!(
        redact_secrets("dGhpcyBpcyBhIHNlY3JldCB0b2tlbiB2YWx1ZQ12AB"),
        "[redacted]"
    );
    for plain in [
        "crates/agents/src/managed/manager.rs",
        "plain words and numbers 12345",
        "0123456789abcdef0123456789abcde",
        "bearers of news",
        "sk-short",
    ] {
        assert_eq!(redact_secrets(plain), plain);
    }
}

#[test]
fn claim_deadline_retries_three_times_with_exponential_backoff_then_fails() {
    let r = rig();
    let b = backend("b", 4, false);
    let first = spawn_only(&r.m, req(CTRL, &b, "build the thing"));
    let mut sp = first.clone();
    let mut seen = vec![first.clone()];
    for (attempt, delay_ms) in [(1i64, 2000i64), (2, 4000)] {
        assert_eq!(sp.attempt, attempt);
        // the claim deadline is 120 s; at the deadline itself nothing happens yet
        r.clock.advance_secs(120);
        assert!(r.m.tick().unwrap().is_empty());
        r.clock.advance(Duration::from_millis(1));
        let effects = r.m.tick().unwrap();
        assert_eq!(
            kills(&effects),
            vec![(first.agent.clone(), attempt, "claim_timeout".into())]
        );
        assert_eq!(state(&r.m, &first.agent), "fencing");
        assert_eq!(
            r.m.claim(&sp.key, &sp.agent, &sp.claim),
            Err(ClaimError::Rejected),
            "fenced"
        );
        assert!(
            r.m.attempt_exited(&first.agent, attempt, exit(137))
                .unwrap()
                .is_empty()
        );
        assert_eq!(state(&r.m, &first.agent), "backoff");
        r.clock.advance(Duration::from_millis(delay_ms as u64 - 1));
        assert!(r.m.tick().unwrap().is_empty(), "still backing off");
        r.clock.advance(Duration::from_millis(1));
        let started = spawns(&r.m.tick().unwrap());
        assert_eq!(started.len(), 1);
        sp = started[0].clone();
        assert_eq!(sp.attempt, attempt + 1);
        // every replacement has brand-new secrets and its own session, and the old ones are dead
        assert!(seen.iter().all(|s| s.key != sp.key && s.claim != sp.claim));
        assert!(sp.prompt.starts_with("build the thing"));
        seen.push(sp.clone());
        assert_eq!(state(&r.m, &first.agent), "starting");
    }
    r.clock.advance_secs(121);
    r.m.tick().unwrap();
    r.m.attempt_exited(&first.agent, 3, exit(137)).unwrap();
    assert_eq!(state(&r.m, &first.agent), "failed");
    assert_eq!(reason(&r.m, &first.agent).as_deref(), Some("claim_timeout"));
    assert!(r.m.tick().unwrap().is_empty());
}

#[test]
fn exit_without_completion_follows_the_retry_policy() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.checkpoint(&c.t, "halfway: edited src/a.rs", None)
        .unwrap();
    r.m.record_fact(
        &c.id,
        1,
        Fact {
            kind: FactKind::PathChanged,
            text: "src/a.rs".into(),
        },
    )
    .unwrap();
    assert!(r.m.attempt_exited(&c.id, 1, exit(1)).unwrap().is_empty());
    assert_eq!(state(&r.m, &c.id), "backoff");
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    // the replacement gets the task plus the advisory hints, flagged as unverified
    assert!(second.prompt.starts_with("task"));
    assert!(second.prompt.contains("halfway: edited src/a.rs"));
    assert!(second.prompt.contains("[path_changed] src/a.rs"));
    assert!(second.prompt.contains("not proof"));
    r.m.attempt_exited(&c.id, 2, exit(1)).unwrap();
    r.clock.advance_secs(3);
    assert!(r.m.tick().unwrap().is_empty(), "second backoff is 4 s");
    r.clock.advance_secs(1);
    assert_eq!(spawns(&r.m.tick().unwrap()).len(), 1);
    r.m.attempt_exited(&c.id, 3, exit(1)).unwrap();
    assert_eq!(state(&r.m, &c.id), "failed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("backend_exit"));
}

#[test]
fn inactivity_waits_for_in_flight_calls_but_the_ceiling_does_not() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.call_started(&c.t, "op1").unwrap();
    r.clock.advance_secs(1000);
    assert!(r.m.tick().unwrap().is_empty(), "a call is in flight");
    assert_eq!(state(&r.m, &c.id), "working");
    r.m.call_finished(&c.t, "op1", CallOutcome::Completed)
        .unwrap();
    assert_eq!(
        r.m.get(CTRL, &c.id).unwrap()["lastCompletedResponseMs"],
        json!(1_000_000 + 1_000_000)
    );
    r.clock.advance_secs(599);
    assert!(r.m.tick().unwrap().is_empty());
    r.clock.advance_secs(1);
    let effects = r.m.tick().unwrap();
    assert_eq!(
        kills(&effects),
        vec![(c.id.clone(), 1, "inactivity".into())]
    );
    assert_eq!(state(&r.m, &c.id), "fencing");

    // an operation that never returns cannot hold an attempt forever
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.call_started(&c.t, "stuck").unwrap();
    r.clock.advance_secs(1799);
    assert!(r.m.tick().unwrap().is_empty());
    r.clock.advance_secs(1);
    let effects = r.m.tick().unwrap();
    assert_eq!(kills(&effects), vec![(c.id.clone(), 1, "ceiling".into())]);
    assert_eq!(state(&r.m, &c.id), "failed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("ceiling"));
    assert_eq!(r.m.in_flight(&c.t), 0);
}

#[test]
fn provider_hints_defer_inactivity_but_never_the_ceiling() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(500);
    r.m.hint_provider_activity(&c.id, 1);
    r.clock.advance_secs(100);
    assert!(r.m.tick().unwrap().is_empty(), "deferred past 600 s");
    r.clock.advance_secs(499);
    assert!(r.m.tick().unwrap().is_empty());
    r.clock.advance_secs(1);
    assert_eq!(kills(&r.m.tick().unwrap()).len(), 1);

    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(1700);
    r.m.hint_provider_activity(&c.id, 1);
    r.clock.advance_secs(100);
    r.m.tick().unwrap();
    assert_eq!(state(&r.m, &c.id), "failed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("ceiling"));
    // a hint for another attempt does not count
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(500);
    r.m.hint_provider_activity(&c.id, 99);
    r.clock.advance_secs(100);
    assert_eq!(kills(&r.m.tick().unwrap()).len(), 1);
}

#[test]
fn a_replaced_attempt_can_do_nothing() {
    let r = rig();
    let b = backend("b", 4, false);
    let old = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(601);
    r.m.tick().unwrap();
    assert_eq!(r.m.authority(&old.t), Err(AuthError::Revoked));
    r.m.attempt_exited(&old.id, 1, exit(1)).unwrap();
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    r.m.claim(&second.key, &second.agent, &second.claim)
        .unwrap();

    assert_eq!(r.m.authority(&old.t), Err(AuthError::Revoked));
    assert_eq!(
        r.m.checkpoint(&old.t, "late", None),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.reasoning(&old.t, "late"),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.complete(&old.t, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.call_started(&old.t, "x"),
        Err(ManagedError::Unauthorized)
    );
    assert_eq!(
        r.m.claim(&old.t, &old.id, &old.sp.claim),
        Err(ClaimError::Rejected)
    );
    // the late exit report of the old attempt is a no-op for the agent
    assert!(r.m.attempt_exited(&old.id, 1, exit(0)).unwrap().is_empty());
    assert_eq!(state(&r.m, &old.id), "working");
    assert!(r.m.authority(&second.key).is_ok());
}

#[test]
fn cancel_fences_first_and_only_confirmed_exit_means_cancelled() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_started(&c.id, 1, json!({"pid": 4242})).unwrap();
    let out = r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!(out.state, AgentState::Fencing);
    assert_eq!(
        kills(&out.effects),
        vec![(c.id.clone(), 1, "cancelled_by_owner".into())]
    );
    assert!(matches!(
        &out.effects[0],
        Effect::KillAttempt { resource: Some(v), .. } if v["pid"] == 4242
    ));
    assert_eq!(state(&r.m, &c.id), "fencing");
    assert_eq!(
        r.m.cancel(CTRL, &c.id).unwrap().state,
        AgentState::Fencing,
        "repeat is harmless"
    );
    let blockers = r.m.reconcile_blockers().unwrap();
    assert_eq!(blockers.len(), 1);
    assert_eq!(blockers[0].state, AgentState::Fencing);
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            code: None,
            killed: true,
            detail: Some("sigkill".into()),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &c.id), "cancelled");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("cancelled_by_owner"));
    assert!(r.m.reconcile_blockers().unwrap().is_empty());
    // terminal: idempotent no-op
    let again = r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!(
        (again.state, again.effects.len()),
        (AgentState::Cancelled, 0)
    );

    // an exit that is never confirmed is honest about it
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_started(&c.id, 1, json!({"pid": 1})).unwrap();
    r.m.cancel(CTRL, &c.id).unwrap();
    r.clock.advance_secs(14);
    r.m.tick().unwrap();
    assert_eq!(state(&r.m, &c.id), "fencing");
    r.clock.advance_secs(1);
    r.m.tick().unwrap();
    assert_eq!(state(&r.m, &c.id), "unknown");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("cleanup_unconfirmed"));
    assert_eq!(
        r.m.reconcile_blockers().unwrap().len(),
        1,
        "unknown with a live resource blocks"
    );

    // cancelling a queued agent needs no cleanup
    let limits = Limits {
        max_total: 1,
        ..Limits::default()
    };
    let r = rig_with(RecoveryPolicy::default(), limits);
    r.m.spawn(req(CTRL, &b, "running")).unwrap();
    let queued = r.m.spawn(req(CTRL, &b, "queued")).unwrap();
    assert_eq!(queued.state, AgentState::Queued);
    let out = r.m.cancel(CTRL, &queued.agent_id).unwrap();
    assert_eq!((out.state, out.effects.len()), (AgentState::Cancelled, 0));
}

#[test]
fn cancel_during_backoff_cancels_without_a_kill() {
    let r = rig();
    let c = launch(&r.m, req(CTRL, &backend("b", 4, false), "task"));
    r.m.attempt_exited(&c.id, 1, exit(1)).unwrap();
    assert_eq!(state(&r.m, &c.id), "backoff");
    let out = r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!((out.state, out.effects.len()), (AgentState::Cancelled, 0));
    r.clock.advance_secs(60);
    assert!(r.m.tick().unwrap().is_empty());
}

#[test]
fn workspace_fence_interrupts_without_retry() {
    let r = rig();
    let b = backend("b", 8, false);
    let g1 = launch(&r.m, req(CTRL, &b, "one"));
    let mut two = req(CTRL, &b, "two");
    two.generation = 2;
    let g2 = launch(&r.m, two);
    let limits_hit = r.m.spawn(req(CTRL, &b, "three")).unwrap().agent_id;

    let effects = r.m.fence_workspace(Some(2)).unwrap();
    assert_eq!(
        kills(&effects)
            .iter()
            .map(|k| k.0.clone())
            .collect::<Vec<_>>(),
        vec![g1.id.clone(), limits_hit.clone()]
    );
    assert_eq!(state(&r.m, &g1.id), "interrupted");
    assert_eq!(reason(&r.m, &g1.id).as_deref(), Some("workspace_changed"));
    assert_eq!(state(&r.m, &limits_hit), "interrupted");
    assert_eq!(state(&r.m, &g2.id), "working");
    assert_eq!(r.m.authority(&g1.t), Err(AuthError::Revoked));
    r.clock.advance_secs(30);
    assert!(
        spawns(&r.m.tick().unwrap())
            .iter()
            .all(|s| s.agent != g1.id),
        "never retried"
    );
    assert_eq!(state(&r.m, &g1.id), "interrupted");

    let effects = r.m.fence_workspace(None).unwrap();
    assert_eq!(kills(&effects).len(), 1);
    assert_eq!(state(&r.m, &g2.id), "interrupted");
}

#[test]
fn followups_continue_the_same_chat_and_session() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "first task"));
    assert_eq!(
        r.m.send(CTRL, &c.id, "too early", None),
        Err(ManagedError::Conflict("state_working".into()))
    );
    r.m.attempt_started(&c.id, 1, json!({"session": "s-1"}))
        .unwrap();
    r.m.complete(&c.t, done("partial")).unwrap();
    assert!(
        r.m.finish_completion(&c.id, 1).unwrap().is_empty(),
        "idle keeps the chat"
    );
    assert_eq!(state(&r.m, &c.id), "idle");
    assert_eq!(
        r.m.authority(&c.t),
        Err(AuthError::NotWorking(AgentState::Idle))
    );
    assert_eq!(
        r.m.checkpoint(&c.t, "x", None),
        Err(ManagedError::Unauthorized)
    );
    assert!(
        r.m.session_binding(&c.t).unwrap().unwrap().active,
        "bound while idle"
    );

    assert_eq!(
        r.m.send("ctrl:other", &c.id, "hi", None),
        Err(ManagedError::NotFound)
    );
    assert!(matches!(
        r.m.send(CTRL, &c.id, "  ", None),
        Err(ManagedError::Invalid(_))
    ));
    assert!(matches!(
        r.m.send(CTRL, &c.id, &"x".repeat(16 * 1024 + 1), None),
        Err(ManagedError::Invalid(_))
    ));
    assert_eq!(
        r.m.send(CTRL, &c.id, "hi", Some(1)),
        Err(ManagedError::Conflict("stale_revision".into()))
    );
    assert_eq!(state(&r.m, &c.id), "idle", "refusals changed nothing");
    let rev = r.m.get(CTRL, &c.id).unwrap()["revision"].as_i64().unwrap();
    let effects =
        r.m.send(CTRL, &c.id, "now the second part", Some(rev))
            .unwrap();
    assert!(spawns(&effects).is_empty(), "no new attempt");
    let [
        Effect::FollowUp {
            agent_id,
            attempt,
            turn,
            message,
            backend: be,
        },
    ] = effects.as_slice()
    else {
        panic!("exactly one FollowUp effect, got {effects:?}");
    };
    assert_eq!(
        (
            agent_id.as_str(),
            *attempt,
            *turn,
            message.as_str(),
            be.as_str()
        ),
        (c.id.as_str(), 1, 2, "now the second part", "b")
    );
    let shown = format!("{:?}", effects[0]);
    assert!(!shown.contains("second part") && shown.contains("message_len"));

    // same attempt, same binding, authority is back, the new turn has no result yet
    let v = r.m.get(CTRL, &c.id).unwrap();
    assert_eq!(
        (
            v["state"].as_str(),
            v["attempt"].as_i64(),
            v["turn"].as_i64()
        ),
        (Some("working"), Some(1), Some(2))
    );
    assert!(v["result"].is_null());
    assert_eq!(v["resultHistory"].as_array().unwrap().len(), 1);
    assert_eq!(v["resultHistory"][0]["turn"], 1);
    assert_eq!(r.m.authority(&c.t).unwrap().turn, 2);
    assert_eq!(
        r.m.session_binding(&c.t).unwrap(),
        Some(SessionBindingInfo {
            agent_id: c.id.clone(),
            attempt: 1,
            active: true
        })
    );
    assert_eq!(
        r.m.send(CTRL, &c.id, "again", None),
        Err(ManagedError::Conflict("state_working".into()))
    );
    // the bound session still cannot claim another agent
    let other = spawn_only(&r.m, req(CTRL, &b, "other"));
    let f =
        r.m.claim_diagnosed(&c.t, &other.agent, &other.claim)
            .unwrap_err();
    assert_eq!(f.reason, ClaimReason::SessionBound);

    // one canonical completion for turn 2; turn 1's answer cannot be replayed over it
    let second = r.m.complete(&c.t, done("completed")).unwrap();
    assert_eq!((second.turn, second.attempt), (2, 1));
    assert_eq!(
        r.m.complete(&c.t, done("partial")),
        Err(ManagedError::Conflict("completion_exists".into()))
    );
    assert_eq!(r.m.complete(&c.t, done("completed")).unwrap(), second);
    assert_eq!(
        r.m.authority(&c.t),
        Err(AuthError::NotWorking(AgentState::CompletionPending))
    );
    assert!(r.m.drain_authority(&c.t).is_ok());
    r.m.finish_completion(&c.id, 1).unwrap();
    assert_eq!(state(&r.m, &c.id), "idle");
    assert_eq!(
        r.m.authority(&c.t),
        Err(AuthError::NotWorking(AgentState::Idle))
    );
    // idle expires into the status of the canonical completion
    r.clock.advance_secs(599);
    assert!(!kills(&r.m.tick().unwrap()).iter().any(|k| k.0 == c.id));
    r.clock.advance_secs(1);
    assert_eq!(
        kills(&r.m.tick().unwrap())
            .iter()
            .filter(|k| k.0 == c.id)
            .count(),
        1
    );
    assert_eq!(state(&r.m, &c.id), "completed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("idle_ttl"));
}

#[test]
fn a_followup_turn_is_a_working_turn_that_can_be_cancelled_and_resets_timers() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    // a long idle must not eat the new turn's ceiling or inactivity budget
    r.clock.advance_secs(500);
    r.m.send(CTRL, &c.id, "more", None).unwrap();
    r.clock.advance_secs(599);
    assert!(r.m.tick().unwrap().is_empty());
    // a verbatim repeat of the previous answer is not this turn's completion
    assert_eq!(
        r.m.complete(&c.t, done("completed")),
        Err(ManagedError::Conflict("stale_completion".into()))
    );
    assert_eq!(state(&r.m, &c.id), "working");

    let out = r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!(out.state, AgentState::Fencing);
    assert_eq!(
        kills(&out.effects),
        vec![(c.id.clone(), 1, "cancelled_by_owner".into())]
    );
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert_eq!(
        r.m.complete(&c.t, done("blocked")),
        Err(ManagedError::Unauthorized)
    );
    r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
    assert_eq!(state(&r.m, &c.id), "cancelled");
    assert_eq!(
        r.m.get(CTRL, &c.id).unwrap()["resultHistory"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn a_followup_turn_that_exhausts_retries_fails_but_keeps_the_earlier_result() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    r.m.send(CTRL, &c.id, "more", None).unwrap();
    r.m.attempt_exited(&c.id, 1, exit(1)).unwrap();
    assert_eq!(state(&r.m, &c.id), "backoff");
    for attempt in 2..=3 {
        r.clock.advance_secs(10);
        let sp = spawns(&r.m.tick().unwrap()).pop().unwrap();
        assert_eq!(sp.attempt, attempt);
        r.m.claim(&sp.key, &sp.agent, &sp.claim).unwrap();
        r.m.attempt_exited(&c.id, attempt, exit(1)).unwrap();
    }
    assert_eq!(state(&r.m, &c.id), "failed");
    let v = r.m.get(CTRL, &c.id).unwrap();
    assert!(v["result"].is_null());
    assert_eq!(v["resultHistory"][0]["turn"], 1);
    assert_eq!(v["resultHistory"][0]["summary"], "all done");
}

#[test]
fn a_followup_after_the_attempt_ended_starts_a_new_attempt() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "first task"));
    r.m.attempt_started(&c.id, 1, json!({"session": "s-1"}))
        .unwrap();
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    // the provider session is gone while the agent idles
    r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
    assert_eq!(state(&r.m, &c.id), "idle");
    let sp = spawns(&r.m.send(CTRL, &c.id, "and also this", None).unwrap())
        .pop()
        .unwrap();
    assert_eq!((sp.attempt, sp.turn), (2, 2));
    assert_eq!(sp.prompt, "and also this");
    assert_eq!(sp.hint, Some(json!({"session": "s-1"})));
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    r.m.claim(&sp.key, &c.id, &sp.claim).unwrap();
    let second = r.m.complete(&sp.key, done("blocked")).unwrap();
    assert_eq!((second.turn, second.attempt), (2, 2));

    // without a resume token the task and the notes are resent
    let c = launch(&r.m, req(CTRL, &b, "other task"));
    r.m.checkpoint(&c.t, "turn one notes", None).unwrap();
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
    let sp = spawns(&r.m.send(CTRL, &c.id, "and also this", None).unwrap())
        .pop()
        .unwrap();
    assert!(sp.hint.is_none());
    assert!(sp.prompt.starts_with("other task"));
    assert!(sp.prompt.contains("and also this"));
    assert!(sp.prompt.contains("turn one notes"));
    assert!(!sp.prompt.contains("did not finish"));
}

#[test]
fn foreign_controllers_cannot_tell_agents_from_nothing() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "secret work"));
    assert!(r.m.get("ctrl:other", &c.id).is_none());
    assert!(r.m.get("ctrl:other", "magent-0000000000000000").is_none());
    assert!(r.m.list("ctrl:other", &ListFilter::default()).is_empty());
    assert_eq!(
        r.m.cancel("ctrl:other", &c.id).unwrap_err(),
        ManagedError::NotFound
    );
    assert_eq!(
        r.m.cancel("ctrl:other", "magent-0000000000000000")
            .unwrap_err(),
        ManagedError::NotFound
    );
    assert_eq!(
        r.m.send("ctrl:other", &c.id, "x", None).unwrap_err(),
        ManagedError::NotFound
    );
    assert_eq!(state(&r.m, &c.id), "working");
    // the owner UI sees everything, with the same sanitized fields plus the principal
    let all = r.m.owner_list(&ListFilter::default());
    assert_eq!(all.len(), 1);
    assert_eq!(all[0]["controller"], CTRL);
    assert_eq!(r.m.owner_get(&c.id).unwrap()["id"], json!(c.id));
    assert!(r.m.owner_get("nope").is_none());
    // list filters
    let mine = ListFilter {
        state: Some(AgentState::Working),
        ..ListFilter::default()
    };
    assert_eq!(r.m.list(CTRL, &mine).len(), 1);
    let none = ListFilter {
        state: Some(AgentState::Idle),
        ..ListFilter::default()
    };
    assert!(r.m.list(CTRL, &none).is_empty());
    r.m.cancel(CTRL, &c.id).unwrap();
    r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
    let active = ListFilter {
        active_only: true,
        ..ListFilter::default()
    };
    assert!(r.m.list(CTRL, &active).is_empty());
    assert_eq!(r.m.list(CTRL, &ListFilter::default()).len(), 1);
}

#[test]
fn views_never_leak_secrets_hashes_or_the_task_prompt() {
    let r = rig();
    let b = backend("b", 4, false);
    let sp = spawn_only(&r.m, req(CTRL, &b, "Do the thing\nPRIVATEBODY of the task"));
    let t = sp.key.clone();
    r.m.claim(&t, &sp.agent, &sp.claim).unwrap();
    r.m.checkpoint(&t, "notes", None).unwrap();
    let mut texts = vec![
        r.m.get(CTRL, &sp.agent).unwrap().to_string(),
        r.m.owner_get(&sp.agent).unwrap().to_string(),
        serde_json::to_string(&r.m.list(CTRL, &ListFilter::default())).unwrap(),
        serde_json::to_string(&r.m.owner_list(&ListFilter::default())).unwrap(),
    ];
    texts.push(format!("{:?}", spawn_effects_debug(&r.m)));
    for text in &texts {
        for needle in [
            sp.claim.clone(),
            sha256_hex(&format!("ingress:chatgpt\0sess-{}-1", sp.agent)),
            sha256_hex(&sp.claim),
            "PRIVATEBODY".into(),
        ] {
            assert!(!text.contains(&needle), "{needle} leaked in {text}");
        }
    }
}

/// Debug output of an effect never carries the secrets.
fn spawn_effects_debug(m: &Manager) -> Vec<String> {
    let b = backend("b", 4, false);
    m.spawn(req("ctrl:dbg", &b, "dbg"))
        .unwrap()
        .effects
        .iter()
        .map(|e| {
            let s = format!("{e:?}");
            if let Effect::SpawnAttempt { claim_secret, .. } = e {
                assert!(!s.contains(claim_secret));
            }
            s
        })
        .collect()
}

#[test]
fn deactivation_blockers_list_live_agents_only() {
    let r = rig();
    let b = backend("b", 4, true);
    assert!(r.m.reconcile_blockers().unwrap().is_empty());
    let c = launch(&r.m, req(CTRL, &b, "task"));
    assert_eq!(r.m.reconcile_blockers().unwrap().len(), 1);
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    assert_eq!(state(&r.m, &c.id), "idle");
    assert!(
        r.m.reconcile_blockers().unwrap().is_empty(),
        "idle holds nothing running"
    );
}

#[tokio::test]
async fn subscribers_are_woken_by_committed_changes() {
    let r = rig();
    let c = launch(&r.m, req(CTRL, &backend("b", 4, false), "task"));
    let notify = r.m.subscribe();
    let mut waiter = std::pin::pin!(notify.notified());
    waiter.as_mut().enable();
    r.m.reasoning(&c.t, "progress").unwrap();
    tokio::time::timeout(Duration::from_secs(2), waiter)
        .await
        .expect("woken by the commit");
}

#[test]
fn state_changes_are_journaled_in_order() {
    let r = rig();
    let c = launch(&r.m, req(CTRL, &backend("b", 4, false), "task"));
    r.m.cancel(CTRL, &c.id).unwrap();
    r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
    let notes: Vec<String> =
        r.m.events(&c.id)
            .unwrap()
            .into_iter()
            .map(|e| e.1)
            .collect();
    assert_eq!(
        notes,
        vec![
            "admitted",
            "queued -> starting",
            "starting -> working",
            "working -> fencing (cancelled_by_owner)",
            "fencing -> cancelled (cancelled_by_owner)",
        ]
    );
}

#[test]
fn an_ambiguous_submission_is_never_retried() {
    let r = rig();
    let b = backend("b", 4, false);
    let sp = spawn_only(&r.m, req(CTRL, &b, "task"));
    let effects =
        r.m.attempt_exited(
            &sp.agent,
            1,
            ExitInfo {
                ambiguous_submission: true,
                reason: Some("browser_lost".into()),
                ..ExitInfo::default()
            },
        )
        .unwrap();
    assert!(spawns(&effects).is_empty());
    assert_eq!(state(&r.m, &sp.agent), "failed");
    assert_eq!(
        reason(&r.m, &sp.agent).as_deref(),
        Some("submission_ambiguous")
    );
    r.clock.advance_secs(3600);
    assert!(
        spawns(&r.m.tick().unwrap()).is_empty(),
        "no new attempt, ever"
    );
    assert_eq!(r.m.get(CTRL, &sp.agent).unwrap()["attempt"], 1);

    // also after the child claimed and worked
    let c = launch(&r.m, req(CTRL, &b, "task 2"));
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            ambiguous_submission: true,
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("submission_ambiguous"));
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));

    // a fence that was heading for a retry (claim timeout) is overridden too
    let t = spawn_only(&r.m, req(CTRL, &b, "task 3"));
    r.clock.advance_secs(121);
    r.m.tick().unwrap();
    assert_eq!(state(&r.m, &t.agent), "fencing");
    r.m.attempt_exited(
        &t.agent,
        1,
        ExitInfo {
            ambiguous_submission: true,
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(
        reason(&r.m, &t.agent).as_deref(),
        Some("submission_ambiguous")
    );
    // but a cancel in progress still ends as cancelled
    let u = spawn_only(&r.m, req(CTRL, &b, "task 4"));
    r.m.cancel(CTRL, &u.agent).unwrap();
    r.m.attempt_exited(
        &u.agent,
        1,
        ExitInfo {
            ambiguous_submission: true,
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &u.agent), "cancelled");
}

#[test]
fn non_retryable_exits_fail_with_a_sanitized_reason() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            retryable: false,
            reason: Some("Login Required!!".into()),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &c.id), "failed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("login_required__"));
    r.clock.advance_secs(3600);
    assert!(spawns(&r.m.tick().unwrap()).is_empty());

    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            retryable: false,
            reason: Some("x".repeat(100)),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(reason(&r.m, &c.id).unwrap().len(), 40);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            retryable: false,
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("not_retryable"));
}

#[test]
fn a_retryable_exit_retries_with_a_new_attempt_secret_and_session() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            retryable: true,
            reason: Some("surface_lost".into()),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &c.id), "backoff");
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    assert_eq!(second.attempt, 2);
    assert_ne!(second.claim, c.sp.claim);
    assert!(r.m.claim(&second.key, &second.agent, &second.claim).is_ok());
}

#[test]
fn a_final_answer_without_an_accepted_completion_never_completes() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    for phase in [
        AttemptPhase::Submitted,
        AttemptPhase::Generating,
        AttemptPhase::FinalObserved,
    ] {
        r.m.attempt_progress(&c.id, 1, phase).unwrap();
    }
    assert_eq!(state(&r.m, &c.id), "working");
    assert!(r.m.get(CTRL, &c.id).unwrap()["result"].is_null());
    // the runtime's grace elapsed: it reports the exit, and the retry policy applies
    r.m.attempt_exited(
        &c.id,
        1,
        ExitInfo {
            reason: Some("no_completion".into()),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &c.id), "backoff");
    assert!(r.m.get(CTRL, &c.id).unwrap()["result"].is_null());
    for attempt in 2..=3 {
        r.clock.advance_secs(10);
        let sp = spawns(&r.m.tick().unwrap()).pop().unwrap();
        assert_eq!(sp.attempt, attempt);
        r.m.claim(&sp.key, &sp.agent, &sp.claim).unwrap();
        r.m.attempt_exited(
            &c.id,
            attempt,
            ExitInfo {
                reason: Some("no_completion".into()),
                ..ExitInfo::default()
            },
        )
        .unwrap();
    }
    assert_eq!(state(&r.m, &c.id), "failed");
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("no_completion"));
    assert!(r.m.get(CTRL, &c.id).unwrap()["result"].is_null());
}

#[test]
fn attempt_progress_is_bounded_validated_and_only_hints_activity() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    for i in 0..1000 {
        let phase = if i % 2 == 0 {
            AttemptPhase::Generating
        } else {
            AttemptPhase::ToolActive
        };
        r.m.attempt_progress(&c.id, 1, phase).unwrap();
    }
    assert!(r.m.events(&c.id).unwrap().len() <= 200);
    // a repeated phase is not recorded again
    let n = r.m.events(&c.id).unwrap().len();
    r.m.attempt_progress(&c.id, 1, AttemptPhase::ToolActive)
        .unwrap();
    r.m.attempt_progress(&c.id, 1, AttemptPhase::ToolActive)
        .unwrap();
    assert!(r.m.events(&c.id).unwrap().len() <= n + 1);
    // stale attempt and unknown agent
    assert_eq!(
        r.m.attempt_progress(&c.id, 2, AttemptPhase::Submitted),
        Err(ManagedError::Conflict("stale_attempt".into()))
    );
    assert_eq!(
        r.m.attempt_progress("magent-0000000000000000", 1, AttemptPhase::Submitted),
        Err(ManagedError::NotFound)
    );
    assert_eq!(
        AttemptPhase::parse("generating"),
        Some(AttemptPhase::Generating)
    );
    assert_eq!(AttemptPhase::parse("nope"), None);

    // activity phases defer inactivity like a provider hint (fresh rig: no other agent is silent)
    let r = rig();
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(500);
    r.m.attempt_progress(&c.id, 1, AttemptPhase::Generating)
        .unwrap();
    r.clock.advance_secs(100);
    assert!(r.m.tick().unwrap().is_empty(), "deferred past 600 s");
    // a non-activity phase does not defer, and is not a completed MCP response
    let r = rig();
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(500);
    r.m.attempt_progress(&c.id, 1, AttemptPhase::Submitted)
        .unwrap();
    r.clock.advance_secs(100);
    assert_eq!(kills(&r.m.tick().unwrap()).len(), 1);
    assert!(r.m.get(CTRL, &c.id).unwrap()["lastCompletedResponseMs"].is_null());
}

#[test]
fn the_spawn_effect_carries_the_bootstrap_context_and_hides_the_claim_secret() {
    let r = rig();
    let b = backend("b", 4, false);
    let parent = r.m.spawn(req(CTRL, &b, "parent")).unwrap().agent_id;
    let mut child = req(CTRL, &b, "child");
    child.parent_id = Some(parent.clone());
    let out = r.m.spawn(child).unwrap();
    let Some(Effect::SpawnAttempt {
        claim_secret,
        workspace_identity,
        parent_id,
        depth,
        ..
    }) = out.effects.first()
    else {
        panic!("a SpawnAttempt effect");
    };
    assert_eq!(workspace_identity, "ws:A");
    assert_eq!(parent_id.as_deref(), Some(parent.as_str()));
    assert_eq!(*depth, 1);
    let shown = format!("{:?}", out.effects[0]);
    assert!(!shown.contains(claim_secret.as_str()));
    assert!(shown.contains("redacted"));
}

#[test]
fn authority_is_revoked_by_fence_complete_cancel_and_retry() {
    let r = rig();
    let b = backend("b", 4, false);
    // fence by inactivity
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.clock.advance_secs(600);
    r.m.tick().unwrap();
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert_eq!(r.m.drain_authority(&c.t), Err(AuthError::Revoked));
    // a late completion from the fenced attempt's session is refused and changes nothing
    assert_eq!(
        r.m.complete(&c.t, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    r.m.attempt_exited(&c.id, 1, exit(1)).unwrap();
    assert!(r.m.get(CTRL, &c.id).unwrap()["result"].is_null());
    // retry: the old session stays dead after the new attempt started
    r.clock.advance_secs(2);
    let second = spawns(&r.m.tick().unwrap()).pop().unwrap();
    r.m.claim(&second.key, &second.agent, &second.claim)
        .unwrap();
    assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked));
    assert_eq!(
        r.m.complete(&c.t, done("completed")),
        Err(ManagedError::Unauthorized)
    );
    assert!(r.m.authority(&second.key).is_ok());
    // cancel
    r.m.cancel(CTRL, &c.id).unwrap();
    assert_eq!(r.m.authority(&second.key), Err(AuthError::Revoked));
    assert_eq!(
        r.m.complete(&second.key, done("completed")),
        Err(ManagedError::Unauthorized)
    );
}

fn child_of(parent: &str, b: &BackendInfo, prompt: &str) -> SpawnRequest {
    SpawnRequest {
        parent_id: Some(parent.into()),
        ..req(CTRL, b, prompt)
    }
}

#[test]
fn cancelling_a_parent_fences_its_live_children_in_the_same_step() {
    let r = rig();
    let b = backend("b", 8, false);
    let parent = launch(&r.m, req(CTRL, &b, "parent"));
    let first = launch(&r.m, child_of(&parent.id, &b, "child one"));
    let second = launch(&r.m, child_of(&parent.id, &b, "child two"));
    // an unrelated agent of the same owner is untouched
    let other = launch(&r.m, req(CTRL, &b, "unrelated"));
    let queued = r.m.spawn(child_of(&parent.id, &b, "child three")).unwrap();
    assert_eq!(queued.state, AgentState::Queued);

    let out = r.m.cancel(CTRL, &parent.id).unwrap();
    let mut killed: Vec<String> = kills(&out.effects).into_iter().map(|k| k.0).collect();
    killed.sort();
    let mut expect = vec![parent.id.clone(), first.id.clone(), second.id.clone()];
    expect.sort();
    assert_eq!(killed, expect, "every live attempt of the tree is killed");
    for c in [&parent, &first, &second] {
        assert_eq!(state(&r.m, &c.id), "fencing");
        assert_eq!(r.m.authority(&c.t), Err(AuthError::Revoked), "no authority");
        assert_eq!(
            r.m.complete(&c.t, done("completed")),
            Err(ManagedError::Unauthorized)
        );
    }
    assert_eq!(
        reason(&r.m, &first.id).as_deref(),
        Some("cancelled_with_parent")
    );
    assert_eq!(state(&r.m, &other.id), "working");
    assert!(r.m.authority(&other.t).is_ok());
    // the queued child never started
    assert_eq!(state(&r.m, &queued.agent_id), "cancelled");
    for c in [&parent, &first, &second] {
        r.m.attempt_exited(&c.id, 1, exit(0)).unwrap();
        assert_eq!(state(&r.m, &c.id), "cancelled");
    }
}

#[test]
fn a_child_whose_parent_ended_is_fenced_on_the_next_tick() {
    let r = rig();
    let b = backend("b", 8, false);
    let parent = launch(&r.m, req(CTRL, &b, "parent"));
    let child = launch(&r.m, child_of(&parent.id, &b, "child"));
    r.m.attempt_exited(
        &parent.id,
        1,
        ExitInfo {
            retryable: false,
            reason: Some("page_broke".into()),
            ..ExitInfo::default()
        },
    )
    .unwrap();
    assert_eq!(state(&r.m, &parent.id), "failed");
    assert!(r.m.authority(&child.t).is_ok(), "nothing fenced it yet");
    let effects = r.m.tick().unwrap();
    assert_eq!(
        kills(&effects),
        vec![(child.id.clone(), 1, "parent_ended".to_string())]
    );
    assert_eq!(r.m.authority(&child.t), Err(AuthError::Revoked));
    r.m.attempt_exited(&child.id, 1, exit(0)).unwrap();
    assert_eq!(state(&r.m, &child.id), "cancelled");
}

#[test]
fn a_stale_turn_handle_cannot_cancel_a_newer_turn() {
    let r = rig();
    let b = backend("b", 4, true);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    r.m.complete(&c.t, done("completed")).unwrap();
    r.m.finish_completion(&c.id, 1).unwrap();
    assert_eq!(state(&r.m, &c.id), "idle");
    r.m.send(CTRL, &c.id, "second question", None).unwrap();
    assert_eq!(r.m.get(CTRL, &c.id).unwrap()["turn"], 2);

    assert_eq!(
        r.m.cancel_turn(CTRL, &c.id, Some(1)).unwrap_err(),
        ManagedError::Conflict("stale_turn".into())
    );
    assert_eq!(
        state(&r.m, &c.id),
        "working",
        "the stale handle changed nothing"
    );
    assert!(r.m.authority(&c.t).is_ok());
    // a foreign controller learns nothing from the turn check
    assert_eq!(
        r.m.cancel_turn("ctrl:other", &c.id, Some(1)).unwrap_err(),
        ManagedError::NotFound
    );
    let out = r.m.cancel_turn(CTRL, &c.id, Some(2)).unwrap();
    assert_eq!(out.state, AgentState::Fencing);
}

#[test]
fn an_empty_report_is_not_a_completion() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    for bad in [
        CompleteInput {
            summary: "  \n".into(),
            ..done("completed")
        },
        CompleteInput {
            summary: String::new(),
            ..done("partial")
        },
        CompleteInput {
            result_markdown: " \t".into(),
            ..done("completed")
        },
        CompleteInput {
            result_markdown: String::new(),
            ..done("completed")
        },
    ] {
        assert!(matches!(
            r.m.complete(&c.t, bad),
            Err(ManagedError::Invalid(_))
        ));
    }
    assert_eq!(state(&r.m, &c.id), "working", "nothing was recorded");
    assert!(r.m.get(CTRL, &c.id).unwrap()["result"].is_null());
    // a partial or blocked outcome may explain itself in the summary alone
    let partial = CompleteInput {
        result_markdown: String::new(),
        ..done("partial")
    };
    assert_eq!(
        r.m.complete(&c.t, partial).unwrap().status,
        CompletionStatus::Partial
    );
}

#[test]
fn a_claim_from_another_workspace_is_rejected_without_consuming_the_secret() {
    let r = rig();
    let b = backend("b", 4, false);
    let sp = spawn_only(&r.m, req(CTRL, &b, "task"));
    let diag =
        r.m.claim_checked(&sp.key, &sp.agent, &sp.claim, Some(("ws:B", 1)))
            .unwrap_err();
    assert_eq!(diag.reason, ClaimReason::WorkspaceChanged);
    let diag =
        r.m.claim_checked(&sp.key, &sp.agent, &sp.claim, Some(("ws:A", 2)))
            .unwrap_err();
    assert_eq!(diag.reason, ClaimReason::WorkspaceChanged);
    assert_eq!(state(&r.m, &sp.agent), "starting", "nothing was consumed");
    assert_eq!(r.m.session_binding(&sp.key).unwrap(), None);
    r.m.claim_checked(&sp.key, &sp.agent, &sp.claim, Some(("ws:A", 1)))
        .expect("the right workspace still claims");
    assert_eq!(state(&r.m, &sp.agent), "working");
}

#[test]
fn calls_of_the_child_never_move_the_absolute_ceiling() {
    let r = rig();
    let b = backend("b", 4, false);
    let c = launch(&r.m, req(CTRL, &b, "task"));
    // a child that keeps calling every 500 s never trips the inactivity limit ...
    for i in 0..3 {
        r.clock.advance_secs(500);
        let op = format!("op{i}");
        r.m.call_started(&c.t, &op).unwrap();
        r.m.call_finished(&c.t, &op, CallOutcome::Completed)
            .unwrap();
        assert!(r.m.tick().unwrap().is_empty());
    }
    // ... but the 1800 s ceiling runs from the claim
    r.clock.advance_secs(299);
    assert!(r.m.tick().unwrap().is_empty());
    r.clock.advance_secs(1);
    assert_eq!(
        kills(&r.m.tick().unwrap()),
        vec![(c.id.clone(), 1, "ceiling".into())]
    );
    assert_eq!(reason(&r.m, &c.id).as_deref(), Some("ceiling"));
}

#[test]
fn only_an_agent_that_never_ran_can_be_deleted() {
    let r = rig();
    let b = backend("b", 1, false);
    let ran = launch(&r.m, req(CTRL, &b, "running"));
    let queued = r.m.spawn(req(CTRL, &b, "queued")).unwrap();
    assert_eq!(queued.state, AgentState::Queued);

    // The agent that started an attempt is a record of work.
    assert!(matches!(
        r.m.delete_unrun(CTRL, &ran.id),
        Err(ManagedError::Conflict(c)) if c == "not_deletable"
    ));
    // Another controller cannot tell it exists.
    assert!(matches!(
        r.m.delete_unrun("someone-else", &queued.agent_id),
        Err(ManagedError::NotFound)
    ));
    // A queued agent can go, and then it is gone for good.
    r.m.delete_unrun(CTRL, &queued.agent_id).unwrap();
    assert!(matches!(
        r.m.delete_unrun(CTRL, &queued.agent_id),
        Err(ManagedError::NotFound)
    ));
    assert_eq!(state(&r.m, &ran.id), "working");
}

#[test]
fn a_cancelled_queued_agent_can_be_deleted_too() {
    let r = rig();
    let b = backend("b", 1, false);
    r.m.spawn(req(CTRL, &b, "running")).unwrap();
    let queued = r.m.spawn(req(CTRL, &b, "queued")).unwrap();
    r.m.cancel(CTRL, &queued.agent_id).unwrap();
    assert_eq!(state(&r.m, &queued.agent_id), "cancelled");
    r.m.delete_unrun(CTRL, &queued.agent_id).unwrap();
}
