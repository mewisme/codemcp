//! Redial policy of the gateway-owned tunnels: how long to wait before a tunnel that ended is started again.
//!
//! The delay grows by one `step` per consecutive redial (10 s, 20 s, 30 s, ...) up to `cap`, with a little jitter,
//! and the count starts over once a tunnel has been serving for `stable`. Pure: no I/O, no clock of its own.

use std::time::{Duration, Instant};

/// Redial pacing. Defaults: 10 s step, 300 s cap, 30 s of serving counts as stable.
#[derive(Debug, Clone, Copy)]
pub struct Redial {
    /// Delay added per consecutive failed redial.
    pub step: Duration,
    /// Longest delay.
    pub cap: Duration,
    /// How long a tunnel must serve before the redial count starts over.
    pub stable: Duration,
}

impl Default for Redial {
    fn default() -> Self {
        Self {
            step: Duration::from_secs(10),
            cap: Duration::from_secs(300),
            stable: Duration::from_secs(30),
        }
    }
}

impl Redial {
    /// The delay before redial number `attempt` (1-based), without jitter.
    pub fn base(&self, attempt: u32) -> Duration {
        self.step.saturating_mul(attempt.max(1)).min(self.cap)
    }

    /// `base` plus `fraction` (0.0..=1.0) of a tenth of it.
    pub fn with_jitter(&self, attempt: u32, fraction: f64) -> Duration {
        let base = self.base(attempt);
        base + base.mul_f64(0.1 * fraction.clamp(0.0, 1.0))
    }

    /// The delay before redial number `attempt` (1-based).
    pub fn delay(&self, attempt: u32) -> Duration {
        self.with_jitter(attempt, random_fraction())
    }

    /// How often a watcher looks at its tunnel: often enough to react within a step, rarely enough to cost nothing.
    pub fn poll(&self) -> Duration {
        (self.step / 2).clamp(Duration::from_millis(10), Duration::from_secs(1))
    }
}

fn random_fraction() -> f64 {
    let mut b = [0u8; 4];
    if getrandom::fill(&mut b).is_err() {
        return 0.0;
    }
    f64::from(u32::from_le_bytes(b)) / f64::from(u32::MAX)
}

/// Consecutive redials of one tunnel.
#[derive(Debug, Default)]
pub struct Attempts {
    count: u32,
    serving_since: Option<Instant>,
}

impl Attempts {
    /// The tunnel is serving at `now`; a long enough run of this starts the count over.
    pub fn serving(&mut self, now: Instant, policy: &Redial) {
        let since = *self.serving_since.get_or_insert(now);
        if now.saturating_duration_since(since) >= policy.stable {
            self.count = 0;
        }
    }

    /// The tunnel is not serving.
    pub fn not_serving(&mut self) {
        self.serving_since = None;
    }

    /// Counts a redial and returns how long to wait before it.
    pub fn next_delay(&mut self, policy: &Redial) -> Duration {
        self.count = self.count.saturating_add(1);
        policy.delay(self.count)
    }

    /// Redials counted since the tunnel last served stably.
    pub fn count(&self) -> u32 {
        self.count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn the_delay_grows_by_one_step_and_stops_at_the_cap() {
        let r = Redial::default();
        let got: Vec<_> = [1, 2, 3, 29, 30, 31, 1000].map(|a| r.base(a)).to_vec();
        assert_eq!(
            got,
            [
                secs(10),
                secs(20),
                secs(30),
                secs(290),
                secs(300),
                secs(300),
                secs(300)
            ]
        );
        assert_eq!(r.base(0), secs(10), "attempt numbers start at one");
        assert_eq!(r.base(u32::MAX), secs(300), "no overflow");
    }

    #[test]
    fn jitter_only_adds_up_to_a_tenth() {
        let r = Redial::default();
        assert_eq!(r.with_jitter(2, 0.0), secs(20));
        assert_eq!(r.with_jitter(2, 1.0), secs(22));
        assert_eq!(
            r.with_jitter(30, 7.0),
            secs(330),
            "out-of-range fractions are clamped"
        );
        for _ in 0..200 {
            let d = r.delay(3);
            assert!(d >= secs(30) && d <= secs(33), "{d:?}");
        }
    }

    #[test]
    fn a_stable_run_starts_the_count_over_and_a_short_one_does_not() {
        let r = Redial::default();
        let t0 = Instant::now();
        let mut a = Attempts::default();
        for _ in 0..3 {
            a.next_delay(&r);
        }
        assert_eq!(a.count(), 3);
        // Served for 10 s, then dropped: still counted.
        a.serving(t0, &r);
        a.serving(t0 + secs(10), &r);
        a.not_serving();
        assert_eq!(a.count(), 3);
        assert!(a.next_delay(&r) >= secs(40));
        // Served for 30 s: starts over.
        a.serving(t0 + secs(100), &r);
        a.serving(t0 + secs(130), &r);
        assert_eq!(a.count(), 0);
        let d = a.next_delay(&r);
        assert!(d >= secs(10) && d <= secs(11), "{d:?}");
    }

    #[test]
    fn the_watch_interval_is_bounded() {
        let mut r = Redial::default();
        assert_eq!(r.poll(), secs(1));
        r.step = Duration::from_millis(40);
        assert_eq!(r.poll(), Duration::from_millis(20));
        r.step = Duration::from_millis(1);
        assert_eq!(r.poll(), Duration::from_millis(10));
    }
}
