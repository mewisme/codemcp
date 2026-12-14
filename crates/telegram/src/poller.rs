//! Bounded, cancellable long-poll supervisor.
//!
//! Delivery is at-least-once: the durable cursor advances only after the handler reported
//! [`HandlerOutcome::Done`] for that update (rejected updates are committed immediately).

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::api::{ApiError, Client, MAX_UPDATES_LIMIT, Update};
use crate::ingress::{Inbound, Ingress, classify};

/// Durable poll cursor (the last fully processed `update_id`), implemented over the store.
pub trait Cursor: Send + Sync {
    /// Last committed update id, if any.
    ///
    /// # Errors
    /// [`CursorError`] when storage is unavailable.
    fn load(&self) -> Result<Option<i64>, CursorError>;
    /// Durably records that `update_id` (and everything below) has been processed.
    ///
    /// # Errors
    /// [`CursorError`] when the write failed; the poller retries the update later.
    fn commit(&self, update_id: i64) -> Result<(), CursorError>;
}

/// Storage failure of a [`Cursor`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("poll cursor storage failure")]
pub struct CursorError;

/// Result of handling one accepted update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandlerOutcome {
    /// Processed durably; commit the cursor.
    Done,
    /// Not processed; stop the batch and try again after backoff.
    Retry,
}

/// Consumer of accepted updates.
pub trait Handler: Send + Sync {
    /// Handles one accepted update.
    fn handle(&self, inbound: Inbound) -> impl Future<Output = HandlerOutcome> + Send;
}

/// Observable poller state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollerState {
    /// Started, no response yet.
    Starting,
    /// Last request succeeded.
    Connected {
        /// Unix ms of the last successful response.
        last_ok_ms: u64,
    },
    /// Failing; will retry.
    Reconnecting {
        /// Safe error code (see [`ApiError::safe_code`], or `storage` / `handler_retry`).
        code: &'static str,
        /// Unix ms of the next attempt.
        retry_at_ms: u64,
    },
    /// The token was rejected; the poller stopped and will not retry.
    AuthFailed,
    /// Another consumer exists; retrying slowly.
    Conflict {
        /// True when a webhook caused it.
        webhook: bool,
    },
}

/// Poller tuning.
#[derive(Debug, Clone)]
pub struct PollerConfig {
    /// Id of this bot (rejects updates "from" itself).
    pub bot_id: i64,
    /// Username of this bot (for `/cmd@bot`).
    pub bot_username: String,
    /// Long-poll timeout in seconds.
    pub long_poll_secs: u64,
    /// Maximum updates per request (<= 100).
    pub batch_limit: u8,
    /// First backoff delay.
    pub backoff_min: Duration,
    /// Backoff ceiling.
    pub backoff_max: Duration,
    /// Delay between attempts while another consumer holds the bot.
    pub conflict_backoff: Duration,
}

impl PollerConfig {
    /// Production defaults: 25 s long poll, batch 100, backoff 1 s..60 s, conflict wait 30 s.
    #[must_use]
    pub fn new(bot_id: i64, bot_username: impl Into<String>) -> Self {
        Self {
            bot_id,
            bot_username: bot_username.into(),
            long_poll_secs: 25,
            batch_limit: MAX_UPDATES_LIMIT,
            backoff_min: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            conflict_backoff: Duration::from_secs(30),
        }
    }
}

/// Largest `retry_after` honoured.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(3600);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Exponential backoff with equal jitter: `[d/2, d]` where `d = min * 2^(failures-1)` capped at `max`.
fn backoff(config: &PollerConfig, failures: u32) -> Duration {
    let exp = failures.saturating_sub(1).min(20);
    let d = config
        .backoff_min
        .saturating_mul(1u32 << exp)
        .min(config.backoff_max);
    let half = d / 2;
    let span = u64::try_from(half.as_nanos()).unwrap_or(u64::MAX);
    let jitter = if span == 0 {
        0
    } else {
        getrandom::u64().unwrap_or(0) % (span + 1)
    };
    half + Duration::from_nanos(jitter)
}

/// Long-poll supervisor.
#[derive(Debug, Clone)]
pub struct Poller {
    config: PollerConfig,
}

enum Step {
    Continue,
    Wait(Duration),
    Stop,
}

impl Poller {
    /// Creates a poller.
    #[must_use]
    pub fn new(config: PollerConfig) -> Self {
        Self { config }
    }

    async fn sleep(cancel: &CancellationToken, d: Duration) -> bool {
        tokio::select! {
            () = cancel.cancelled() => false,
            () = tokio::time::sleep(d) => true,
        }
    }

    /// Runs until `cancel` fires or the token is rejected (401). Publishes progress on `state_tx`.
    pub async fn run<C: Cursor, H: Handler>(
        &self,
        client: &Client,
        cursor: &C,
        handler: &H,
        cancel: CancellationToken,
        state_tx: watch::Sender<PollerState>,
    ) {
        state_tx.send_replace(PollerState::Starting);
        let mut failures: u32 = 0;
        let mut last: Option<i64> = loop {
            match cursor.load() {
                Ok(v) => break v,
                Err(_) => {
                    failures += 1;
                    let d = backoff(&self.config, failures);
                    state_tx.send_replace(PollerState::Reconnecting {
                        code: "storage",
                        retry_at_ms: now_ms() + d.as_millis() as u64,
                    });
                    if !Self::sleep(&cancel, d).await {
                        return;
                    }
                }
            }
        };
        failures = 0;
        loop {
            if cancel.is_cancelled() {
                return;
            }
            let offset = last.map_or(0, |c| c.saturating_add(1));
            let polled = tokio::select! {
                () = cancel.cancelled() => return,
                r = client.get_updates(offset, self.config.long_poll_secs, self.config.batch_limit) => r,
            };
            let step = match polled {
                Ok(updates) => {
                    state_tx.send_replace(PollerState::Connected {
                        last_ok_ms: now_ms(),
                    });
                    match self
                        .process(updates, &mut last, cursor, handler, &cancel)
                        .await
                    {
                        Ok(()) => {
                            failures = 0;
                            Step::Continue
                        }
                        Err(None) => return,
                        Err(Some(code)) => {
                            failures += 1;
                            let d = backoff(&self.config, failures);
                            state_tx.send_replace(PollerState::Reconnecting {
                                code,
                                retry_at_ms: now_ms() + d.as_millis() as u64,
                            });
                            Step::Wait(d)
                        }
                    }
                }
                Err(e) => {
                    failures += 1;
                    self.on_error(&e, failures, &state_tx)
                }
            };
            match step {
                Step::Continue => {}
                Step::Stop => return,
                Step::Wait(d) => {
                    if !Self::sleep(&cancel, d).await {
                        return;
                    }
                }
            }
        }
    }

    fn on_error(&self, e: &ApiError, failures: u32, state_tx: &watch::Sender<PollerState>) -> Step {
        let reconnect = |code: &'static str, d: Duration| {
            state_tx.send_replace(PollerState::Reconnecting {
                code,
                retry_at_ms: now_ms() + d.as_millis() as u64,
            });
            Step::Wait(d)
        };
        match e {
            ApiError::Unauthorized => {
                state_tx.send_replace(PollerState::AuthFailed);
                Step::Stop
            }
            ApiError::Conflict { webhook } => {
                state_tx.send_replace(PollerState::Conflict { webhook: *webhook });
                Step::Wait(self.config.conflict_backoff)
            }
            ApiError::RateLimited { retry_after_secs } => {
                let d = Duration::from_secs(*retry_after_secs).min(MAX_RETRY_AFTER);
                reconnect("rate_limited", d)
            }
            other => reconnect(other.safe_code(), backoff(&self.config, failures)),
        }
    }

    /// Processes one batch. `Err(None)` means cancelled; `Err(Some(code))` means back off.
    async fn process<C: Cursor, H: Handler>(
        &self,
        mut updates: Vec<Update>,
        last: &mut Option<i64>,
        cursor: &C,
        handler: &H,
        cancel: &CancellationToken,
    ) -> Result<(), Option<&'static str>> {
        updates.sort_by_key(|u| u.update_id);
        for update in updates {
            if last.is_some_and(|c| update.update_id <= c) {
                continue;
            }
            if let Ingress::Accepted(inbound) =
                classify(&update, self.config.bot_id, &self.config.bot_username)
            {
                let outcome = tokio::select! {
                    () = cancel.cancelled() => return Err(None),
                    o = handler.handle(inbound) => o,
                };
                if outcome == HandlerOutcome::Retry {
                    return Err(Some("handler_retry"));
                }
            }
            cursor
                .commit(update.update_id)
                .map_err(|_| Some("storage"))?;
            *last = Some(update.update_id);
        }
        Ok(())
    }
}

/// Why [`PollerHandle::start`] refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum StartError {
    /// A poller is already running for this handle.
    #[error("a poller is already running for this bot")]
    AlreadyRunning,
}

struct Running {
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

/// Owns at most one running poller task.
#[derive(Default)]
pub struct PollerHandle {
    running: Mutex<Option<Running>>,
}

impl PollerHandle {
    /// Creates an idle handle.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether a poller task is currently alive.
    #[must_use]
    pub fn is_running(&self) -> bool {
        self.running
            .lock()
            .is_ok_and(|g| g.as_ref().is_some_and(|r| !r.join.is_finished()))
    }

    /// Spawns the poller and returns its state receiver.
    ///
    /// # Errors
    /// [`StartError::AlreadyRunning`] when this handle already has a live poller (a poller that stopped on
    /// its own, e.g. after a 401, does not block a restart).
    pub fn start<C, H>(
        &self,
        poller: Poller,
        client: Client,
        cursor: Arc<C>,
        handler: Arc<H>,
    ) -> Result<watch::Receiver<PollerState>, StartError>
    where
        C: Cursor + 'static,
        H: Handler + 'static,
    {
        let mut guard = self
            .running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.as_ref().is_some_and(|r| !r.join.is_finished()) {
            return Err(StartError::AlreadyRunning);
        }
        let cancel = CancellationToken::new();
        let (tx, rx) = watch::channel(PollerState::Starting);
        let token = cancel.clone();
        let join = tokio::spawn(async move {
            poller.run(&client, &*cursor, &*handler, token, tx).await;
        });
        *guard = Some(Running { cancel, join });
        Ok(rx)
    }

    /// Cancels the poller and waits for it to finish. No-op when idle.
    pub async fn stop(&self) {
        let running = self
            .running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(r) = running {
            r.cancel.cancel();
            let _ = r.join.await;
        }
    }
}

impl std::fmt::Debug for PollerHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PollerHandle")
            .field("running", &self.is_running())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_is_jittered_and_capped() {
        let cfg = PollerConfig::new(1, "b");
        for failures in 1..30 {
            let d = backoff(&cfg, failures);
            let ceil = Duration::from_secs(1 << (failures - 1).min(10)).min(cfg.backoff_max);
            assert!(d >= ceil / 2 && d <= ceil, "{failures}: {d:?} vs {ceil:?}");
        }
        let zero = PollerConfig {
            backoff_min: Duration::ZERO,
            ..cfg
        };
        assert_eq!(backoff(&zero, 3), Duration::ZERO);
    }
}
