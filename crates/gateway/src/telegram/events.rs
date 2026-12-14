//! Notifications. Sources are the gateway's own authoritative state (leases, pending approvals, the audit trail, managed
//! agents), sampled by a watcher; nothing is invented. The text is a short, sanitized summary. A delivery status
//! means "Telegram's API accepted the message" at best; Telegram never tells us a human read it.

use super::{TelegramManager, now_ms, registry};
use codemcp_telegram::api::ApiError;
use codemcp_telegram::format;
use codemcp_telegram::store::{AccountStatus, NotifyLevel, NotifyMode, Store};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

const DEDUP_MS: i64 = 10_000;
const THROTTLE_MAX: usize = 20;
const THROTTLE_WINDOW_MS: i64 = 60_000;
const BATCH_MAX: usize = 20;
const BATCH_EVERY_MS: i64 = 60_000;
const MAX_ATTEMPTS: i64 = 5;
const CHAT_GAP: Duration = Duration::from_millis(1100);

/// What the watcher saw last, to report only differences. The first sample only primes it.
#[derive(Default)]
pub(crate) struct WatchState {
    primed: bool,
    lease: Option<(bool, Option<String>)>,
    windows: usize,
    approvals: HashSet<String>,
    audit_seq: u64,
    agents: HashMap<String, String>,
    last_batch_ms: i64,
}

/// One sample of the gateway, taken by [`crate::hub::Hub::telegram_probe`].
pub(crate) struct Probe {
    pub lease_active: bool,
    pub workspace: Option<String>,
    pub generation: i64,
    pub windows: usize,
    pub approvals: Vec<(String, String, String)>,
    pub failures: Vec<(u64, String, String, String, u64)>,
    pub audit_seq: u64,
    pub agents: Vec<(String, String)>,
}

/// Wording at the three detail levels.
struct Text {
    minimal: String,
    standard: String,
    detailed: String,
}

impl Text {
    fn same(s: &str) -> Self {
        Self {
            minimal: s.to_owned(),
            standard: s.to_owned(),
            detailed: s.to_owned(),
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
    fn same(en: &str, vi: &str) -> Self {
        Self {
            en: Text::same(en),
            vi: Text::same(vi),
        }
    }
}

fn clip(s: &str, n: usize) -> String {
    format::sanitize_display(s, n)
}

fn in_quiet_hours(q: &codemcp_telegram::store::QuietHours, now: i64) -> bool {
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
    pub(crate) fn security_notice(self: &Arc<Self>, en: &str, vi: &str) {
        self.emit("security.notice", &Msg::same(en, vi));
    }

    fn emit(self: &Arc<Self>, event_id: &str, msg: &Msg) {
        let vi = codemcp_telegram::format::is_vi(self.lang(None).as_deref());
        let text = if vi { &msg.vi } else { &msg.en };
        let Some(store) = self.store.clone() else {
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
            .filter(|a| a.status == AccountStatus::Paired)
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
                // A flood is cut off per account.
                let w = g.sent_window.entry(a.user_id).or_default();
                while w.front().is_some_and(|t| now - *t > THROTTLE_WINDOW_MS) {
                    w.pop_front();
                }
                if w.len() >= THROTTLE_MAX {
                    continue;
                }
                w.push_back(now);
                if prefs.mode == NotifyMode::Batched && !def.security {
                    let b = g.batches.entry(a.user_id).or_default();
                    if b.len() < BATCH_MAX {
                        b.push(body);
                    }
                    continue;
                }
            }
            let _ = store.enqueue(bot_id, a.user_id, event_id, &body, settings.revision, now);
        }
    }

    fn flush_batches(&self, store: &Store, bot_id: i64, revision: i64) {
        let drained: Vec<(i64, Vec<String>)> = self.lock().batches.drain().collect();
        for (user, lines) in drained {
            if lines.is_empty() {
                continue;
            }
            let text = format!(
                "CodeMCP: {} {}\n{}",
                lines.len(),
                self.t("updates", "cập nhật"),
                lines
                    .iter()
                    .map(|l| l.strip_prefix("CodeMCP: ").unwrap_or(l))
                    .map(|l| format!("- {l}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            );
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
            let last_seq = self.lock().watch.audit_seq;
            let probe = hub.telegram_probe(last_seq).await;
            self.observe(probe);
            self.housekeeping();
        }
    }

    fn observe(self: &Arc<Self>, p: Probe) {
        let mut out: Vec<(&'static str, Msg)> = Vec::new();
        {
            let mut g = self.lock();
            let w = &mut g.watch;
            let first = !w.primed;
            let lease = (p.lease_active, p.workspace.clone());
            if !first && w.lease.as_ref() != Some(&lease) {
                let t = if p.lease_active {
                    let name = clip(p.workspace.as_deref().unwrap_or("workspace"), 60);
                    Msg {
                        en: Text {
                            minimal: "A workspace was activated".to_owned(),
                            standard: format!("Workspace activated: {name}"),
                            detailed: format!(
                                "Workspace activated: {name} (activation {})",
                                p.generation
                            ),
                        },
                        vi: Text {
                            minimal: "Một workspace đã được kích hoạt".to_owned(),
                            standard: format!("Workspace đã kích hoạt: {name}"),
                            detailed: format!(
                                "Workspace đã kích hoạt: {name} (lần kích hoạt {})",
                                p.generation
                            ),
                        },
                    }
                } else {
                    Msg::same(
                        "The active workspace was released",
                        "Workspace đang hoạt động đã được giải phóng",
                    )
                };
                out.push(("workspace.changed", t));
            }
            w.lease = Some(lease);
            if !first && (w.windows == 0) != (p.windows == 0) {
                out.push((
                    "gateway.connection",
                    if p.windows == 0 {
                        Msg::same(
                            "All editor windows disconnected",
                            "Tất cả cửa sổ editor đã ngắt kết nối",
                        )
                    } else {
                        Msg::same("An editor window connected", "Một cửa sổ editor đã kết nối")
                    },
                ));
            }
            w.windows = p.windows;
            let now_ids: HashSet<String> = p.approvals.iter().map(|a| a.0.clone()).collect();
            if !first {
                for (id, tool, ingress) in &p.approvals {
                    if !w.approvals.contains(id) {
                        out.push((
                            "approval.pending",
                            Msg {
                                en: Text {
                                    minimal: "An approval is waiting in VS Code".to_owned(),
                                    standard: format!("Approval waiting: {}", clip(tool, 40)),
                                    detailed: format!(
                                        "Approval waiting: {} via {}",
                                        clip(tool, 40),
                                        clip(ingress, 24)
                                    ),
                                },
                                vi: Text {
                                    minimal: "Có một phê duyệt đang chờ trong VS Code".to_owned(),
                                    standard: format!("Phê duyệt đang chờ: {}", clip(tool, 40)),
                                    detailed: format!(
                                        "Phê duyệt đang chờ: {} qua {}",
                                        clip(tool, 40),
                                        clip(ingress, 24)
                                    ),
                                },
                            },
                        ));
                    }
                }
            }
            w.approvals = now_ids;
            if !first {
                for (_, tool, code, category, ms) in &p.failures {
                    out.push((
                        "operation.failed",
                        Msg {
                            en: Text {
                                minimal: "A tool call failed".to_owned(),
                                standard: format!("{} failed ({})", clip(tool, 40), clip(code, 32)),
                                detailed: format!(
                                    "{} failed ({}), category {}, {ms} ms",
                                    clip(tool, 40),
                                    clip(code, 32),
                                    clip(category, 16)
                                ),
                            },
                            vi: Text {
                                minimal: "Một lệnh gọi công cụ đã thất bại".to_owned(),
                                standard: format!(
                                    "{} thất bại ({})",
                                    clip(tool, 40),
                                    clip(code, 32)
                                ),
                                detailed: format!(
                                    "{} thất bại ({}), nhóm {}, {ms} ms",
                                    clip(tool, 40),
                                    clip(code, 32),
                                    clip(category, 16)
                                ),
                            },
                        },
                    ));
                }
            }
            w.audit_seq = w.audit_seq.max(p.audit_seq);
            for (id, state) in &p.agents {
                if !first && w.agents.get(id).is_some_and(|old| old != state) {
                    out.push((
                        "agent.task",
                        Msg {
                            en: Text {
                                minimal: "A managed agent changed state".to_owned(),
                                standard: format!(
                                    "Agent {} is now {}",
                                    clip(id, 24),
                                    clip(state, 24)
                                ),
                                detailed: format!(
                                    "Agent {} is now {}",
                                    clip(id, 24),
                                    clip(state, 24)
                                ),
                            },
                            vi: Text {
                                minimal: "Một managed agent đã đổi trạng thái".to_owned(),
                                standard: format!(
                                    "Agent {} hiện ở trạng thái {}",
                                    clip(id, 24),
                                    clip(state, 24)
                                ),
                                detailed: format!(
                                    "Agent {} hiện ở trạng thái {}",
                                    clip(id, 24),
                                    clip(state, 24)
                                ),
                            },
                        },
                    ));
                }
            }
            w.agents = p.agents.iter().cloned().collect();
            w.primed = true;
        }
        for (id, t) in out {
            self.emit(id, &t);
        }
    }

    fn housekeeping(&self) {
        let Some(store) = &self.store else { return };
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
            let Some(store) = self.store.clone() else {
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
            Err(ApiError::Timeout) => {
                // The request may have been delivered: never re-sent automatically.
                let _ = store.mark_unknown(row.id, "timeout");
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
