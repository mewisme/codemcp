//! Per-endpoint pool of accounts (credentials) with concurrency limits and health tracking.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use codemcp_llm_api::{ApiError, ErrorClass, ModelClient};
use futures_util::future::select_all;
use thiserror::Error;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::clock::Clock;

/// Longest `Retry-After` the pool honors; a larger value is clamped to this.
pub const RETRY_AFTER_CEILING: Duration = Duration::from_secs(3600);

/// One account of an endpoint. The credential lives inside `client`; the pool only knows the
/// account by its label.
#[derive(Clone)]
pub struct AccountSpec {
    /// Stable label (never the key).
    pub label: String,
    /// Client bound to this account's credential.
    pub client: Arc<dyn ModelClient>,
    /// Maximum requests in flight on this account (at least 1).
    pub max_concurrent: usize,
}

impl AccountSpec {
    /// An account with a concurrency limit.
    pub fn new(
        label: impl Into<String>,
        client: Arc<dyn ModelClient>,
        max_concurrent: usize,
    ) -> Self {
        Self {
            label: label.into(),
            client,
            max_concurrent,
        }
    }
}

/// Cooldown tuning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolConfig {
    /// Cooldown after the first rate limit.
    pub base_cooldown: Duration,
    /// Upper bound of the doubling cooldown.
    pub max_cooldown: Duration,
}

impl Default for PoolConfig {
    fn default() -> Self {
        Self {
            base_cooldown: Duration::from_secs(5),
            max_cooldown: Duration::from_secs(300),
        }
    }
}

/// Health of an account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Health {
    /// Usable.
    Healthy,
    /// Rate limited; usable again at `until`.
    Cooling {
        /// End of the cooldown.
        until: Instant,
    },
    /// Rejected by the provider (authentication); unusable until [`KeyPool::reset`].
    Disabled(String),
}

/// A snapshot of one account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountStatus {
    /// Account label.
    pub label: String,
    /// Effective health at snapshot time (an elapsed cooldown reads as `Healthy`).
    pub health: Health,
    /// Requests currently holding a lease.
    pub in_flight: usize,
}

/// Why no account could be leased.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PoolError {
    /// The pool has no accounts.
    #[error("the endpoint has no accounts")]
    NoAccounts,
    /// Every usable account is cooling down.
    #[error("every account is cooling down")]
    AllCooling {
        /// When the first account becomes usable again.
        earliest: Instant,
        /// The rate limit that account answered with.
        cause: ApiError,
    },
    /// Every account is disabled, or none may be used.
    #[error("every account is disabled")]
    AllDisabled {
        /// The refusal that disabled the first of them.
        cause: Option<ApiError>,
    },
}

struct State {
    health: Health,
    consecutive_rate_limits: u32,
    /// The error behind a health other than healthy.
    cause: Option<ApiError>,
}

struct Account {
    label: String,
    client: Arc<dyn ModelClient>,
    max: usize,
    /// Shared with the pool that replaces this one.
    sem: Arc<Semaphore>,
    state: Arc<Mutex<State>>,
}

impl Account {
    fn in_flight(&self) -> usize {
        self.max.saturating_sub(self.sem.available_permits())
    }

    fn effective(&self, now: Instant) -> Health {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &state.health {
            Health::Cooling { until } if *until <= now => Health::Healthy,
            h => h.clone(),
        }
    }

    fn cause(&self) -> Option<ApiError> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.cause.clone()
    }
}

struct Inner {
    accounts: Vec<Account>,
    cfg: PoolConfig,
    clock: Arc<dyn Clock>,
}

/// The accounts of one endpoint. Cheap to clone (shared state).
#[derive(Clone)]
pub struct KeyPool {
    inner: Arc<Inner>,
}

impl KeyPool {
    /// Build a pool; account order is the tie-break order.
    pub fn new(accounts: Vec<AccountSpec>, cfg: PoolConfig, clock: Arc<dyn Clock>) -> Self {
        Self::build(accounts, cfg, clock, |_| None)
    }

    /// Build a pool that takes the place of `self`. The accounts whose label `same` accepts are
    /// still the ones the provider knows: they keep their health and, with an unchanged limit, the
    /// requests in flight. Leases of the old pool count for both.
    pub fn replaced_by(&self, accounts: Vec<AccountSpec>, same: impl Fn(&str) -> bool) -> Self {
        let old = &self.inner;
        Self::build(accounts, old.cfg, old.clock.clone(), |label| {
            old.accounts
                .iter()
                .find(|a| a.label == label && same(label))
        })
    }

    fn build<'a>(
        accounts: Vec<AccountSpec>,
        cfg: PoolConfig,
        clock: Arc<dyn Clock>,
        before: impl Fn(&str) -> Option<&'a Account>,
    ) -> Self {
        let accounts = accounts
            .into_iter()
            .map(|a| {
                let max = a.max_concurrent.max(1);
                let old = before(&a.label);
                Account {
                    max,
                    sem: match old {
                        Some(o) if o.max == max => o.sem.clone(),
                        _ => Arc::new(Semaphore::new(max)),
                    },
                    state: old.map_or_else(
                        || {
                            Arc::new(Mutex::new(State {
                                health: Health::Healthy,
                                consecutive_rate_limits: 0,
                                cause: None,
                            }))
                        },
                        |o| o.state.clone(),
                    ),
                    label: a.label,
                    client: a.client,
                }
            })
            .collect();
        Self {
            inner: Arc::new(Inner {
                accounts,
                cfg,
                clock,
            }),
        }
    }

    /// Lease the healthy account with the fewest requests in flight (ties: pool order). When
    /// every healthy account is at its concurrency limit this waits for the first free permit;
    /// cancel by dropping the future.
    pub async fn acquire(&self) -> Result<Lease, PoolError> {
        self.acquire_where(|_| true).await
    }

    /// [`KeyPool::acquire`] restricted to the accounts whose label `allowed` accepts.
    pub async fn acquire_where(
        &self,
        allowed: impl Fn(&str) -> bool + Send,
    ) -> Result<Lease, PoolError> {
        let inner = &self.inner;
        if inner.accounts.is_empty() {
            return Err(PoolError::NoAccounts);
        }
        loop {
            let now = inner.clock.now();
            let mut usable: Vec<(usize, usize)> = Vec::new();
            let mut earliest: Option<(Instant, usize)> = None;
            let mut disabled: Option<usize> = None;
            for (i, a) in inner.accounts.iter().enumerate() {
                if !allowed(&a.label) {
                    continue;
                }
                match a.effective(now) {
                    Health::Healthy => usable.push((a.in_flight(), i)),
                    Health::Cooling { until } => {
                        earliest = Some(earliest.map_or((until, i), |e| e.min((until, i))));
                    }
                    Health::Disabled(_) => {
                        disabled.get_or_insert(i);
                    }
                }
            }
            if usable.is_empty() {
                return Err(match earliest {
                    Some((earliest, i)) => PoolError::AllCooling {
                        earliest,
                        cause: inner.accounts[i].cause().unwrap_or_else(|| {
                            ApiError::new(
                                ErrorClass::RateLimited { retry_after: None },
                                "rate limited",
                            )
                        }),
                    },
                    None => PoolError::AllDisabled {
                        cause: disabled.and_then(|i| inner.accounts[i].cause()),
                    },
                });
            }
            usable.sort_unstable();
            for &(_, i) in &usable {
                if let Ok(permit) = inner.accounts[i].sem.clone().try_acquire_owned() {
                    return Ok(self.lease(i, permit));
                }
            }
            let waits = usable
                .iter()
                .map(|&(_, i)| {
                    let sem = inner.accounts[i].sem.clone();
                    Box::pin(async move { (i, sem.acquire_owned().await) })
                })
                .collect::<Vec<_>>();
            let ((i, permit), _, _) = select_all(waits).await;
            let Ok(permit) = permit else { continue };
            // The account may have been rate limited or disabled while we waited.
            if inner.accounts[i].effective(inner.clock.now()) == Health::Healthy {
                return Ok(self.lease(i, permit));
            }
        }
    }

    fn lease(&self, idx: usize, permit: OwnedSemaphorePermit) -> Lease {
        Lease {
            pool: self.inner.clone(),
            idx,
            _permit: permit,
        }
    }

    /// Put a disabled or cooling account back to healthy. Returns false for an unknown label.
    pub fn reset(&self, label: &str) -> bool {
        match self.inner.accounts.iter().find(|a| a.label == label) {
            Some(a) => {
                let mut s = a.state.lock().unwrap_or_else(|e| e.into_inner());
                s.health = Health::Healthy;
                s.consecutive_rate_limits = 0;
                s.cause = None;
                true
            }
            None => false,
        }
    }

    /// Snapshot of every account, in pool order.
    pub fn statuses(&self) -> Vec<AccountStatus> {
        let now = self.inner.clock.now();
        self.inner
            .accounts
            .iter()
            .map(|a| AccountStatus {
                label: a.label.clone(),
                health: a.effective(now),
                in_flight: a.in_flight(),
            })
            .collect()
    }

    /// True when the pool has accounts and all of them are [`Health::Disabled`].
    pub fn is_fully_disabled(&self) -> bool {
        let now = self.inner.clock.now();
        !self.inner.accounts.is_empty()
            && self
                .inner
                .accounts
                .iter()
                .all(|a| matches!(a.effective(now), Health::Disabled(_)))
    }
}

/// One request's claim on an account. Dropping it releases the concurrency permit; report the
/// outcome with [`Lease::success`] or [`Lease::failure`] first to update the account's health
/// (a plain drop leaves health unchanged).
pub struct Lease {
    pool: Arc<Inner>,
    idx: usize,
    _permit: OwnedSemaphorePermit,
}

impl Lease {
    fn account(&self) -> &Account {
        &self.pool.accounts[self.idx]
    }

    /// Label of the leased account.
    pub fn label(&self) -> &str {
        &self.account().label
    }

    /// Client bound to the leased account's credential.
    pub fn client(&self) -> Arc<dyn ModelClient> {
        self.account().client.clone()
    }

    /// The request succeeded: resets the rate-limit streak and any elapsed cooldown.
    pub fn success(self) {
        let mut s = self
            .account()
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        s.consecutive_rate_limits = 0;
        if matches!(s.health, Health::Cooling { .. }) {
            s.health = Health::Healthy;
        }
    }

    /// The request failed. A rate limit starts (or doubles) the cooldown, `Retry-After` wins
    /// when larger; an authentication error disables the account; other errors leave health
    /// unchanged.
    pub fn failure(self, err: &ApiError) {
        let now = self.pool.clock.now();
        let cfg = self.pool.cfg;
        let mut s = self
            .account()
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if matches!(s.health, Health::Disabled(_)) {
            return;
        }
        match &err.class {
            ErrorClass::RateLimited { retry_after } => {
                s.consecutive_rate_limits = s.consecutive_rate_limits.saturating_add(1);
                let doublings = (s.consecutive_rate_limits - 1).min(31);
                let mut cd = cfg
                    .base_cooldown
                    .saturating_mul(1u32 << doublings)
                    .min(cfg.max_cooldown);
                if let Some(ra) = retry_after {
                    cd = cd.max((*ra).min(RETRY_AFTER_CEILING));
                }
                s.health = Health::Cooling { until: now + cd };
            }
            ErrorClass::Auth => s.health = Health::Disabled(err.message.clone()),
            _ => return,
        }
        s.cause = Some(err.clone());
    }
}

impl std::fmt::Debug for KeyPool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyPool")
            .field("accounts", &self.statuses())
            .finish()
    }
}
