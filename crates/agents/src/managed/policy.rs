//! Central, validated recovery policy and admission limits.

use std::time::Duration;

/// Why a policy or limit set is refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid policy: {0}")]
pub struct PolicyError(pub &'static str);

/// Timers and retry bounds of attempts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryPolicy {
    /// Time a child has to consume its claim after the attempt was requested.
    pub claim_deadline: Duration,
    /// Silence tolerated since the last COMPLETED MCP response of the child.
    pub inactivity: Duration,
    /// Longest silence that nothing (in-flight calls, provider hints) can defer.
    pub absolute_ceiling: Duration,
    /// Attempts per turn, first included.
    pub max_attempts: u32,
    /// First retry delay; doubles per retry.
    pub backoff_base: Duration,
    /// Largest retry delay.
    pub backoff_cap: Duration,
    /// How long a finished turn accepts follow-ups.
    pub idle_ttl: Duration,
    /// Time the runtime has to confirm a killed attempt is gone.
    pub cleanup_deadline: Duration,
    /// Time in-flight operations get to drain after a completion.
    pub completion_drain: Duration,
}

impl Default for RecoveryPolicy {
    fn default() -> Self {
        RecoveryPolicy {
            claim_deadline: Duration::from_secs(120),
            inactivity: Duration::from_secs(600),
            absolute_ceiling: Duration::from_secs(1800),
            max_attempts: 3,
            backoff_base: Duration::from_secs(2),
            backoff_cap: Duration::from_secs(30),
            idle_ttl: Duration::from_secs(600),
            cleanup_deadline: Duration::from_secs(15),
            completion_drain: Duration::from_secs(10),
        }
    }
}

const DAY: Duration = Duration::from_secs(24 * 3600);

impl RecoveryPolicy {
    /// Refuse insane values: every duration positive and at most a day, 1..=10 attempts,
    /// base <= cap, inactivity <= ceiling.
    pub fn validate(&self) -> Result<(), PolicyError> {
        let durations = [
            self.claim_deadline,
            self.inactivity,
            self.absolute_ceiling,
            self.backoff_base,
            self.backoff_cap,
            self.idle_ttl,
            self.cleanup_deadline,
            self.completion_drain,
        ];
        if durations.iter().any(|d| d.is_zero()) {
            return Err(PolicyError("durations must be positive"));
        }
        if durations.iter().any(|d| *d > DAY) {
            return Err(PolicyError("durations must not exceed a day"));
        }
        if !(1..=10).contains(&self.max_attempts) {
            return Err(PolicyError("max_attempts must be 1..=10"));
        }
        if self.backoff_base > self.backoff_cap {
            return Err(PolicyError("backoff_base exceeds backoff_cap"));
        }
        if self.inactivity > self.absolute_ceiling {
            return Err(PolicyError("inactivity exceeds absolute_ceiling"));
        }
        Ok(())
    }

    /// Delay before replacement number `retry` (1 = the first retry): base * 2^(retry-1), capped.
    /// Pure and jitter-free.
    pub fn backoff_delay(&self, retry: u32) -> Duration {
        let shift = retry.saturating_sub(1).min(20);
        let scaled = self.backoff_base.saturating_mul(1u32 << shift);
        scaled.min(self.backoff_cap)
    }

    pub(crate) fn ms(d: Duration) -> i64 {
        i64::try_from(d.as_millis()).unwrap_or(i64::MAX / 4)
    }
}

/// Admission limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    /// Agents running at once (queued and idle ones excluded).
    pub max_total: usize,
    /// Agents waiting for capacity.
    pub max_queue: usize,
    /// Live children of one parent.
    pub max_children_per_parent: usize,
    /// Deepest nesting: 1 means a child exists, a grandchild is refused.
    pub max_depth: i64,
    /// Non-terminal agents of one controller.
    pub max_agents_per_controller: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_total: 4,
            max_queue: 16,
            max_children_per_parent: 8,
            max_depth: 1,
            max_agents_per_controller: 16,
        }
    }
}

impl Limits {
    /// Refuse limits that admit nothing.
    pub fn validate(&self) -> Result<(), PolicyError> {
        if self.max_total == 0 || self.max_children_per_parent == 0 {
            return Err(PolicyError("limits must admit at least one agent"));
        }
        if self.max_agents_per_controller == 0 || self.max_depth < 0 {
            return Err(PolicyError("limits must admit at least one agent"));
        }
        Ok(())
    }
}
