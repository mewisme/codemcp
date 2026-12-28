//! Notifications. Sources are the gateway's own authoritative state (leases, pending approvals, the audit trail,
//! subagent runs), sampled by a watcher; nothing is invented. The text is a short, sanitized summary. A delivery status
//! means "Telegram's API accepted the message" at best; Telegram never tells us a human read it.

use super::ui::{L, run_name, run_state};
use super::{TelegramManager, now_ms, registry};
use codemcp_telegram::api::ApiError;
use codemcp_telegram::format;
use codemcp_telegram::store::{Account, AccountStatus, NotifyLevel, NotifyMode, Store};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

const DEDUP_MS: i64 = 10_000;
const THROTTLE_MAX: usize = 20;
const THROTTLE_WINDOW_MS: i64 = 60_000;
/// Events one digest lists; the rest is a number.
const BATCH_MAX: usize = 20;
/// Characters of one event in a digest. All of them fit one message (4096).
const BATCH_LINE: usize = 160;
const BATCH_EVERY_MS: i64 = 60_000;
const MAX_ATTEMPTS: i64 = 5;
const CHAT_GAP: Duration = Duration::from_millis(1100);

/// The events an account collects for its next digest.
#[derive(Default)]
pub(crate) struct Batch {
    lines: Vec<String>,
    /// Events past [`BATCH_MAX`].
    more: usize,
}

impl Batch {
    fn add(&mut self, body: &str) {
        if self.lines.len() >= BATCH_MAX {
            self.more += 1;
            return;
        }
        let body = body.strip_prefix("CodeMCP: ").unwrap_or(body);
        let line = body.lines().collect::<Vec<_>>().join(" · ");
        self.lines.push(clip(&line, BATCH_LINE));
    }

    fn text(&self, vi: bool) -> String {
        let mut out = format!(
            "CodeMCP: {} {}",
            self.lines.len() + self.more,
            super::i18n::get(vi, "event.updates")
        );
        for line in &self.lines {
            out.push_str("\n- ");
            out.push_str(line);
        }
        if self.more > 0 {
            out.push('\n');
            out.push_str(&super::i18n::fill(
                super::i18n::get(vi, "event.more"),
                &[("count", &self.more.to_string())],
            ));
        }
        out
    }
}

/// What the watcher saw last, to report only differences. The first sample only primes it.
#[derive(Default)]
pub(crate) struct WatchState {
    primed: bool,
    lease: Option<(bool, Option<String>)>,
    windows: usize,
    approvals: HashSet<String>,
    audit_seq: u64,
    /// The state of each subagent run, by run id.
    runs: HashMap<String, String>,
    last_batch_ms: i64,
}

/// One failed tool call, with what the trace store knows about it.
pub(crate) struct Failure {
    pub tool: String,
    pub code: String,
    pub category: String,
    pub ms: u64,
    /// The operation id, to look the call up in the trace.
    pub operation_id: String,
    /// One safe line about what ran (the program name for a command, never its arguments).
    pub summary: String,
    /// The start of the error message, masked when it was recorded.
    pub reason: String,
}

/// One subagent run as a sample saw it.
pub(crate) struct RunSeen {
    pub id: String,
    /// The title its caller gave it.
    pub title: Option<String>,
    pub state: String,
}

/// One sample of the gateway, taken by [`crate::hub::Hub::telegram_probe`].
pub(crate) struct Probe {
    pub lease_active: bool,
    pub workspace: Option<String>,
    pub generation: i64,
    pub windows: usize,
    pub approvals: Vec<(String, String, String)>,
    pub failures: Vec<Failure>,
    pub audit_seq: u64,
    pub runs: Vec<RunSeen>,
}

/// Wording at the three detail levels.
struct Text {
    minimal: String,
    standard: String,
    detailed: String,
}

impl Text {
    fn keyed(vi: bool, key: &str, args: &[(&str, &str)]) -> Self {
        let level = |name: &str| {
            let leveled = format!("{key}.{name}");
            let text = if super::i18n::has(vi, &leveled) {
                super::i18n::get(vi, &leveled)
            } else {
                super::i18n::get(vi, key)
            };
            // A part that is empty leaves no blank line behind.
            super::i18n::fill(text, args)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        };
        Self {
            minimal: level("minimal"),
            standard: level("standard"),
            detailed: level("detailed"),
        }
    }

    /// The shortest wording, whatever level an account chose.
    fn brief(&self) -> Self {
        Self {
            minimal: self.minimal.clone(),
            standard: self.minimal.clone(),
            detailed: self.minimal.clone(),
        }
    }

    fn at(&self, l: NotifyLevel) -> &str {
        match l {
            NotifyLevel::Minimal => &self.minimal,
            NotifyLevel::Standard => &self.standard,
            NotifyLevel::Detailed => &self.detailed,
        }
    }
}

/// A notification in both languages; the configured one is chosen when it is queued.
struct Msg {
    en: Text,
    vi: Text,
}

impl Msg {
    /// The notification `key` of `locales/*.toml` in both languages, with each `{name}` filled in. A key with
    /// `minimal`, `standard` and `detailed` children has a wording per level; a plain key has one wording.
    fn keyed(key: &str, args: &[(&str, &str)]) -> Self {
        Self {
            en: Text::keyed(false, key, args),
            vi: Text::keyed(true, key, args),
        }
    }
}

/// The notification of a failed call: with what ran and why it failed, and without either.
fn failure_msgs(f: &Failure) -> (Msg, Msg) {
    let full = Msg::keyed(
        "notice.operation_failed",
        &[
            ("tool", &clip(&f.tool, 40)),
            ("code", &clip(&f.code, 32)),
            ("category", &clip(&f.category, 16)),
            ("ms", &f.ms.to_string()),
            ("summary", &clip(&f.summary, 120)),
            ("reason", &clip(&f.reason, 200)),
        ],
    );
    let brief = Msg {
        en: full.en.brief(),
        vi: full.vi.brief(),
    };
    (full, brief)
}

fn approval_msg(tool: &str, via: &str) -> Msg {
    Msg::keyed(
        "notice.approval_pending",
        &[("tool", &clip(tool, 40)), ("via", &clip(via, 24))],
    )
}

/// The notification of a run that is in another state than before.
fn run_msg(r: &RunSeen) -> Msg {
    let name = run_name(r.title.as_deref(), &r.id, 80);
    let text = |vi: bool| {
        // The name goes in last, so that a marker inside a title stays text.
        let state = run_state(L { vi }, &r.state).1;
        Text::keyed(
            vi,
            "notice.subagent_run",
            &[("state", state), ("name", &name)],
        )
    };
    Msg {
        en: text(false),
        vi: text(true),
    }
}

fn clip(s: &str, n: usize) -> String {
    format::sanitize_display(s, n)
}

pub(super) fn in_quiet_hours(q: &codemcp_telegram::store::QuietHours, now: i64) -> bool {
    if !q.enabled {
        return false;
    }
    // Quiet hours are minutes of the UTC day; the Control Center converts to and from the owner's local time.
    let minute = u16::try_from((now / 60_000).rem_euclid(1440)).unwrap_or(0);
    let (s, e) = (q.start_min, q.end_min);
    if s == e {
        false
    } else if s < e {
        minute >= s && minute < e
    } else {
        minute >= s || minute < e
    }
}

impl TelegramManager {
    /// A security notice (pairing, token problems) to accounts that subscribe to those.
    pub(crate) fn security_notice(self: &Arc<Self>, key: &str) {
        self.emit("security.notice", &Msg::keyed(key, &[]));
    }

    fn emit(self: &Arc<Self>, event_id: &str, msg: &Msg) {
        self.emit_to(event_id, msg, &|_| true);
    }

    /// The plain notice of a waiting approval, for one account whose decision message could not be sent.
    pub(super) fn approval_notice(self: &Arc<Self>, user_id: i64, tool: &str, via: &str) {
        self.emit_to("approval.pending", &approval_msg(tool, via), &|a| {
            a.user_id == user_id
        });
    }

    /// Reports failed calls. What ran and why it failed is part of the call history, so only an account that may read
    /// that gets it; the others learn that a call failed, of which tool and with which code.
    fn emit_failures(self: &Arc<Self>, failures: &[Failure]) {
        if failures.is_empty() {
            return;
        }
        let global = self.store.get().and_then(|s| s.features().ok());
        let history = registry::capability("monitoring.logs");
        let reads = |a: &Account| match (history, &global) {
            (Some(c), Some(global)) => registry::effective(c, global, a),
            _ => false,
        };
        for f in failures {
            let (full, brief) = failure_msgs(f);
            self.emit_to("operation.failed", &full, &|a| reads(a));
            self.emit_to("operation.failed", &brief, &|a| !reads(a));
        }
    }

    /// Like [`Self::emit`], only for the accounts that `to` accepts.
    fn emit_to(self: &Arc<Self>, event_id: &str, msg: &Msg, to: &dyn Fn(&Account) -> bool) {
        let vi = codemcp_telegram::format::is_vi(self.lang(None).as_deref());
        let text = if vi { &msg.vi } else { &msg.en };
        let Some(store) = self.store.get().cloned() else {
            return;
        };
        let Some(bot_id) = self.lock().bot.as_ref().map(|b| b.id) else {
            return;
        };
        let Ok(settings) = store.settings() else {
            return;
        };
        if !settings.enabled || !settings.notifications_enabled {
            return;
        }
        let Some(def) = registry::event(event_id).filter(|d| d.supported) else {
            return;
        };
        let Ok(accounts) = store.accounts(bot_id) else {
            return;
        };
        let now = now_ms();
        for a in accounts
            .iter()
            .filter(|a| a.status == AccountStatus::Paired && to(a))
        {
            let prefs = store
                .prefs(bot_id, a.user_id)
                .ok()
                .flatten()
                .unwrap_or_else(registry::default_prefs);
            if !prefs
                .events
                .get(event_id)
                .copied()
                .unwrap_or(def.default_on)
            {
                continue;
            }
            if prefs.mode == NotifyMode::Muted {
                continue;
            }
            if !def.security
                && prefs
                    .quiet_hours
                    .as_ref()
                    .is_some_and(|q| in_quiet_hours(q, now))
            {
                continue;
            }
            // A person's own pause silences everything except security notices.
            if !def.security && prefs.snoozed_until_ms.is_some_and(|t| t > now) {
                continue;
            }
            let body = format!("CodeMCP: {}", text.at(prefs.level));
            {
                let mut g = self.lock();
                // The same event twice within seconds is one event.
                g.recent.retain(|_, t| now - *t < DEDUP_MS);
                let key = (a.user_id, body.clone());
                if g.recent.contains_key(&key) {
                    continue;
                }
                g.recent.insert(key, now);
                if prefs.mode == NotifyMode::Batched && !def.security {
                    g.batches.entry(a.user_id).or_default().add(&body);
                    continue;
                }
                // A flood is cut off per account.
                let w = g.sent_window.entry(a.user_id).or_default();
                while w.front().is_some_and(|t| now - *t > THROTTLE_WINDOW_MS) {
                    w.pop_front();
                }
                if w.len() >= THROTTLE_MAX {
                    continue;
                }
                w.push_back(now);
            }
            let _ = store.enqueue(bot_id, a.user_id, event_id, &body, settings.revision, now);
        }
    }

    fn flush_batches(&self, store: &Store, bot_id: i64, revision: i64) {
        let vi = format::is_vi(self.lang(None).as_deref());
        let drained: Vec<(i64, Batch)> = self.lock().batches.drain().collect();
        for (user, batch) in drained {
            let text = batch.text(vi);
            let _ = store.enqueue(bot_id, user, "digest", &text, revision, now_ms());
        }
    }

    // ------------------------------------------------------------------ watcher

    pub(crate) async fn run_watcher(self: Arc<Self>) {
        let tick = Duration::from_millis(self.seams.watch_ms.unwrap_or(1500));
        loop {
            tokio::time::sleep(tick).await;
            let Some(hub) = self.hub.upgrade() else {
                return;
            };
            if let Some(since) = self.sampling() {
                let probe = hub.telegram_probe(since).await;
                self.observe(probe);
            }
            self.housekeeping();
        }
    }

    /// Whether to look at the gateway now, and the last audit entry seen (none on the first look). Without a verified,
    /// running bot nobody can be told anything; what happens meanwhile is not reported later.
    fn sampling(&self) -> Option<Option<u64>> {
        let mut g = self.lock();
        if g.client.is_none() {
            g.watch.primed = false;
            return None;
        }
        Some(g.watch.primed.then_some(g.watch.audit_seq))
    }

    fn observe(self: &Arc<Self>, p: Probe) {
        let mut out: Vec<(&'static str, Msg)> = Vec::new();
        let mut approval_out: Vec<(Msg, HashSet<i64>)> = Vec::new();
        let mut failed: &[Failure] = &[];
        {
            let mut g = self.lock();
            // Accounts that get the decision prompt of an approval do not also get the plain notice; whoever
            // sends the prompt sends the notice instead when that fails.
            let prompted: HashMap<String, HashSet<i64>> = g
                .approvals
                .iter()
                .map(|(id, e)| (id.clone(), e.recipients.iter().map(|r| r.user_id).collect()))
                .collect();
            let w = &mut g.watch;
            let first = !w.primed;
            let lease = (p.lease_active, p.workspace.clone());
            if !first && w.lease.as_ref() != Some(&lease) {
                let t = if p.lease_active {
                    let name = clip(p.workspace.as_deref().unwrap_or("workspace"), 60);
                    Msg::keyed(
                        "notice.workspace_activated",
                        &[("name", &name), ("generation", &p.generation.to_string())],
                    )
                } else {
                    Msg::keyed("notice.workspace_released", &[])
                };
                out.push(("workspace.changed", t));
            }
            w.lease = Some(lease);
            if !first && (w.windows == 0) != (p.windows == 0) {
                out.push((
                    "gateway.connection",
                    Msg::keyed(
                        if p.windows == 0 {
                            "notice.windows_gone"
                        } else {
                            "notice.window_connected"
                        },
                        &[],
                    ),
                ));
            }
            w.windows = p.windows;
            let now_ids: HashSet<String> = p.approvals.iter().map(|a| a.0.clone()).collect();
            if !first {
                for (id, tool, ingress) in &p.approvals {
                    if !w.approvals.contains(id) {
                        approval_out.push((
                            approval_msg(tool, ingress),
                            prompted.get(id).cloned().unwrap_or_default(),
                        ));
                    }
                }
            }
            w.approvals = now_ids;
            if !first {
                failed = &p.failures;
            }
            w.audit_seq = w.audit_seq.max(p.audit_seq);
            for r in &p.runs {
                if !first && w.runs.get(&r.id).is_some_and(|old| *old != r.state) {
                    out.push(("agent.task", run_msg(r)));
                }
            }
            w.runs = p.runs.into_iter().map(|r| (r.id, r.state)).collect();
            w.primed = true;
        }
        for (id, t) in out {
            self.emit(id, &t);
        }
        self.emit_failures(failed);
        for (t, skip) in approval_out {
            self.emit_to("approval.pending", &t, &|a| !skip.contains(&a.user_id));
        }
    }

    fn housekeeping(&self) {
        let Some(store) = self.store.get() else {
            return;
        };
        let Some(bot_id) = self.lock().bot.as_ref().map(|b| b.id) else {
            return;
        };
        let now = now_ms();
        let due = {
            let mut g = self.lock();
            let due = now - g.watch.last_batch_ms >= BATCH_EVERY_MS;
            if due {
                g.watch.last_batch_ms = now;
            }
            due
        };
        if due {
            let rev = store.settings().map_or(0, |s| s.revision);
            self.flush_batches(store, bot_id, rev);
            let _ = store.purge_outbox(now - 24 * 3_600_000);
            let _ = store.purge_activity(now - 30 * 24 * 3_600_000);
            let _ = store.expire(now);
        }
    }

    // ------------------------------------------------------------------ sender

    pub(crate) async fn run_sender(self: Arc<Self>) {
        let mut last_to: HashMap<i64, tokio::time::Instant> = HashMap::new();
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let Some(store) = self.store.get().cloned() else {
                continue;
            };
            if self.lock().client.is_none() {
                continue;
            }
            loop {
                let now = now_ms();
                let Ok(Some(row)) = store.claim_next_due(now) else {
                    break;
                };
                if last_to.len() > 512 {
                    last_to.clear();
                }
                self.deliver(&store, row, &mut last_to).await;
            }
        }
    }

    async fn deliver(
        &self,
        store: &Store,
        row: codemcp_telegram::store::OutboxRow,
        last_to: &mut HashMap<i64, tokio::time::Instant>,
    ) {
        let now = now_ms();
        let bot = self.lock().bot.clone();
        // Policy is re-read at send time: queued work never outlives a disable, revoke or token change.
        let account = store.account(row.bot_id, row.user_id).ok().flatten();
        let settings = store.settings().ok();
        let reject = |code: &str| {
            let _ = store.mark_failed(row.id, code);
        };
        let Some(bot) = bot.filter(|b| b.id == row.bot_id) else {
            return reject("bot_changed");
        };
        let Some(account) = account.filter(|a| a.status == AccountStatus::Paired) else {
            return reject("account_inactive");
        };
        if !settings.is_some_and(|s| s.enabled && s.notifications_enabled) {
            return reject("notifications_off");
        }
        let _ = bot;
        if let Some(t) = last_to.get(&account.chat_id) {
            let wait = CHAT_GAP.saturating_sub(t.elapsed());
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
        }
        let lang = self.lang(account.language_code.as_deref());
        let l = super::ui::L {
            vi: format::is_vi(lang.as_deref()),
        };
        let perm = registry::effective_map(&store.features().unwrap_or_default(), &account);
        let view = super::ui::notification_view(l, &row.kind, &row.text, &|c| {
            perm.get(c).copied().unwrap_or(false)
        });
        let result = self.send_view(account.chat_id, &view).await.map(drop);
        last_to.insert(account.chat_id, tokio::time::Instant::now());
        match result {
            Ok(()) => {
                let _ = store.mark_sent(row.id);
            }
            Err(ApiError::RateLimited { retry_after_secs }) => {
                let at =
                    now + i64::try_from(retry_after_secs.saturating_mul(1000)).unwrap_or(60_000);
                let _ = store.mark_retry(row.id, "rate_limited", at);
            }
            Err(ApiError::Forbidden) => {
                let _ = store.mark_failed(row.id, "blocked");
                let _ = store.record_activity(
                    now,
                    "notification",
                    "blocked",
                    Some(account.user_id),
                    "the user blocked the bot or closed the chat",
                );
            }
            // The request may have been delivered: never re-sent automatically.
            Err(ApiError::Timeout) => {
                let _ = store.mark_unknown(row.id, "timeout");
            }
            Err(ApiError::Interrupted) => {
                let _ = store.mark_unknown(row.id, "interrupted");
            }
            Err(ApiError::Server(_) | ApiError::Network) if row.attempts < MAX_ATTEMPTS => {
                let backoff = 2_000i64 << row.attempts.clamp(0, 6);
                let _ = store.mark_retry(row.id, "network", now + backoff);
            }
            Err(e) => {
                let _ = store.mark_failed(row.id, e.safe_code());
                let _ = store.record_activity(
                    now,
                    "notification",
                    "failed",
                    Some(account.user_id),
                    e.safe_code(),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telegram::{Bot, TelegramSeams, random_token};
    use codemcp_telegram::store::{Identity, Role, SubmitOutcome};

    /// What one account with batched delivery gets after `n` failed calls in a row.
    fn digest_of(n: usize) -> String {
        let dir = std::env::temp_dir().join(format!("codemcp-tg-digest-{}", random_token(8)));
        let m = TelegramManager::open(std::sync::Weak::new(), &dir, TelegramSeams::default());
        let store = m.store.get().cloned().unwrap();
        let now = now_ms();
        let session = store.create_session(1, now, 60_000).unwrap();
        let who = Identity {
            user_id: 7,
            chat_id: 7,
            username: None,
            first_name: "A".into(),
            last_name: None,
            language_code: None,
        };
        let SubmitOutcome::Pending { request, .. } =
            store.submit_request(1, &session.code, &who, now).unwrap()
        else {
            panic!("no request");
        };
        store
            .decide(request.request_id, true, now, Role::Viewer)
            .unwrap();
        store.set_enabled(true).unwrap();
        let mut prefs = registry::default_prefs();
        prefs.mode = NotifyMode::Batched;
        store.set_prefs(1, 7, &prefs).unwrap();
        m.lock().bot = Some(Bot {
            id: 1,
            username: "b".into(),
            name: "b".into(),
        });
        for i in 0..n {
            let msg = Msg::keyed(
                "notice.operation_failed",
                &[
                    ("tool", &format!("tool_{i:02}")),
                    ("code", "Internal"),
                    ("category", "read"),
                    ("ms", "5"),
                    ("summary", &"s".repeat(120)),
                    ("reason", &"r".repeat(200)),
                ],
            );
            m.emit("operation.failed", &msg);
        }
        m.flush_batches(&store, 1, 0);
        let row = store.claim_next_due(now_ms()).unwrap().unwrap();
        assert!(store.claim_next_due(now_ms()).unwrap().is_none());
        let html =
            super::super::ui::notification_view(L { vi: false }, &row.kind, &row.text, &|_| true)
                .html;
        drop((m, store));
        let _ = std::fs::remove_dir_all(dir);
        html
    }

    #[test]
    fn a_digest_shows_every_event_or_says_how_many_are_left_out() {
        let html = digest_of(20);
        assert!(
            html.contains("20 updates") && !html.contains("more"),
            "{html}"
        );
        for i in 0..20 {
            assert!(html.contains(&format!("tool_{i:02} failed")), "{i}: {html}");
        }
        assert!(html.chars().count() <= 4096);
        let html = digest_of(27);
        assert!(
            html.contains("27 updates") && html.contains("…and 7 more"),
            "{html}"
        );
    }

    #[test]
    fn the_gateway_is_not_sampled_without_a_running_bot() {
        let dir = std::env::temp_dir().join(format!("codemcp-tg-sample-{}", random_token(8)));
        let m = TelegramManager::open(std::sync::Weak::new(), &dir, TelegramSeams::default());
        assert_eq!(m.sampling(), None);
        m.lock().client = Some(m.client_for("1:abc").unwrap());
        // The first look takes no note of what failed before.
        assert_eq!(m.sampling(), Some(None));
        {
            let mut g = m.lock();
            g.watch.primed = true;
            g.watch.audit_seq = 7;
        }
        assert_eq!(m.sampling(), Some(Some(7)));
        m.lock().client = None;
        assert_eq!(m.sampling(), None);
        m.lock().client = Some(m.client_for("1:abc").unwrap());
        assert_eq!(m.sampling(), Some(None));
        drop(m);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_run_notice_names_the_run_and_its_state_in_both_languages() {
        let msg = run_msg(&RunSeen {
            id: "sub-0123456789abcdef0123456789abcdef".into(),
            title: Some("Read {state}".into()),
            state: "unknown".into(),
        });
        assert_eq!(
            msg.en.standard,
            "Subagent run Read {state} (…89abcdef): unknown: the outcome of a call could not be verified"
        );
        assert!(msg.vi.standard.contains("không thể xác minh"));
        assert!(!msg.en.minimal.contains("89abcdef"));
    }
}
