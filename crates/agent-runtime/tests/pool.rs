//! Key pool health, cooldown and selection.
#![allow(missing_docs)]

mod support;

use std::sync::Arc;
use std::time::Duration;

use codemcp_agent_runtime::*;
use codemcp_llm_api::{ApiError, ErrorClass};
use support::*;

fn pool(n: usize, max: usize, clock: Arc<ManualClock>) -> KeyPool {
    let accounts = (0..n)
        .map(|i| AccountSpec::new(format!("acc{i}"), ScriptedClient::new(vec![]), max))
        .collect();
    KeyPool::new(
        accounts,
        PoolConfig {
            base_cooldown: Duration::from_secs(10),
            max_cooldown: Duration::from_secs(60),
        },
        clock,
    )
}

fn rl(after: Option<u64>) -> ApiError {
    api_err(ErrorClass::RateLimited {
        retry_after: after.map(Duration::from_secs),
    })
}

#[tokio::test]
async fn cooldown_doubles_caps_and_resets_on_success() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(1, 1, clock.clone());
    let t0 = clock.now();
    let cool_for = |p: &KeyPool| match &p.statuses()[0].health {
        Health::Cooling { until } => Some(*until - clock.now()),
        _ => None,
    };
    for expect in [10, 20, 40, 60, 60] {
        let lease = p.acquire().await.unwrap();
        lease.failure(&rl(None));
        assert_eq!(cool_for(&p), Some(Duration::from_secs(expect)));
        clock.advance(Duration::from_secs(expect));
    }
    // Success resets the streak.
    p.acquire().await.unwrap().success();
    let lease = p.acquire().await.unwrap();
    lease.failure(&rl(None));
    assert_eq!(cool_for(&p), Some(Duration::from_secs(10)));
    assert!(clock.now() > t0);
}

#[tokio::test]
async fn retry_after_wins_when_larger() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(1, 1, clock.clone());
    p.acquire().await.unwrap().failure(&rl(Some(300)));
    let Health::Cooling { until } = p.statuses()[0].health.clone() else {
        panic!()
    };
    assert_eq!(until - clock.now(), Duration::from_secs(300));
    // A smaller Retry-After does not shorten the computed cooldown.
    let clock2 = Arc::new(ManualClock::new());
    let p2 = pool(1, 1, clock2.clone());
    p2.acquire().await.unwrap().failure(&rl(Some(1)));
    let Health::Cooling { until } = p2.statuses()[0].health.clone() else {
        panic!()
    };
    assert_eq!(until - clock2.now(), Duration::from_secs(10));
}

#[tokio::test]
async fn all_cooling_reports_the_earliest_time_and_recovers() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(2, 1, clock.clone());
    let start = clock.now();
    p.acquire().await.unwrap().failure(&rl(Some(30)));
    p.acquire().await.unwrap().failure(&rl(Some(20)));
    match p.acquire().await {
        Err(PoolError::AllCooling { earliest, cause }) => {
            assert_eq!(
                cause,
                rl(Some(20)),
                "the error of the account that is first again"
            );
            assert_eq!(earliest - start, Duration::from_secs(20));
        }
        _ => panic!("expected AllCooling"),
    }
    clock.advance(Duration::from_secs(21));
    assert_eq!(p.acquire().await.unwrap().label(), "acc1");
}

#[tokio::test]
async fn picks_fewest_in_flight_with_stable_ties() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(3, 2, clock);
    let a = p.acquire().await.unwrap();
    assert_eq!(a.label(), "acc0");
    let b = p.acquire().await.unwrap();
    assert_eq!(b.label(), "acc1");
    let c = p.acquire().await.unwrap();
    assert_eq!(c.label(), "acc2");
    drop(b);
    // acc1 now has the fewest in flight (0 vs 1 and 1).
    assert_eq!(p.acquire().await.unwrap().label(), "acc1");
    drop(a);
    drop(c);
}

#[tokio::test]
async fn waits_for_a_permit_when_saturated() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(1, 1, clock);
    let held = p.acquire().await.unwrap();
    let p2 = p.clone();
    let waiter = tokio::spawn(async move { p2.acquire().await.map(|l| l.label().to_owned()) });
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(!waiter.is_finished());
    drop(held);
    assert_eq!(waiter.await.unwrap().unwrap(), "acc0");
}

#[tokio::test]
async fn auth_failure_disables_until_reset() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(2, 1, clock.clone());
    p.acquire()
        .await
        .unwrap()
        .failure(&api_err(ErrorClass::Auth));
    assert!(matches!(p.statuses()[0].health, Health::Disabled(_)));
    assert_eq!(p.acquire().await.unwrap().label(), "acc1");
    assert!(!p.is_fully_disabled());
    p.acquire()
        .await
        .unwrap()
        .failure(&api_err(ErrorClass::Auth));
    assert!(p.is_fully_disabled());
    assert_eq!(
        p.acquire().await.err(),
        Some(PoolError::AllDisabled {
            cause: Some(api_err(ErrorClass::Auth))
        })
    );
    clock.advance(Duration::from_secs(10_000));
    assert!(p.acquire().await.is_err());
    assert!(p.reset("acc0"));
    assert_eq!(p.acquire().await.unwrap().label(), "acc0");
    assert!(!p.reset("missing"));
}

#[tokio::test]
async fn a_replacing_pool_keeps_the_health_and_requests_of_the_accounts_that_stay() {
    let clock = Arc::new(ManualClock::new());
    let old = pool(2, 1, clock.clone());
    old.acquire().await.unwrap().failure(&rl(Some(300)));
    let held = old.acquire().await.unwrap();
    assert_eq!(held.label(), "acc1");
    let specs = |limits: [usize; 2]| {
        limits
            .iter()
            .enumerate()
            .map(|(i, max)| AccountSpec::new(format!("acc{i}"), ScriptedClient::new(vec![]), *max))
            .collect::<Vec<_>>()
    };
    let same = old.replaced_by(specs([1, 1]), |_| true);
    assert_eq!(same.statuses(), old.statuses());
    assert_eq!(same.statuses()[1].in_flight, 1);
    // A request that began in the old pool reports to the new one too.
    held.failure(&api_err(ErrorClass::Auth));
    assert!(matches!(same.statuses()[1].health, Health::Disabled(_)));
    assert_eq!(same.statuses()[1].in_flight, 0);

    let one = same.replaced_by(specs([1, 1]), |label| label == "acc0");
    assert!(matches!(one.statuses()[0].health, Health::Cooling { .. }));
    assert_eq!(one.statuses()[1].health, Health::Healthy);
    // Another limit gives new places; the provider still limits the account.
    let wider = same.replaced_by(specs([5, 1]), |_| true);
    assert!(matches!(wider.statuses()[0].health, Health::Cooling { .. }));
}

#[tokio::test]
async fn empty_pool_has_no_accounts() {
    let p = pool(0, 1, Arc::new(ManualClock::new()));
    assert_eq!(p.acquire().await.err(), Some(PoolError::NoAccounts));
}

#[tokio::test]
async fn neutral_errors_leave_health_alone() {
    let clock = Arc::new(ManualClock::new());
    let p = pool(1, 1, clock);
    p.acquire()
        .await
        .unwrap()
        .failure(&api_err(ErrorClass::Server));
    assert_eq!(p.statuses()[0].health, Health::Healthy);
    assert_eq!(p.statuses()[0].in_flight, 0);
}
