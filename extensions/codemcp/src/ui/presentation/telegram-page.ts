// What the Control Center says about Telegram, as plain data derived from the gateway's `telegram.*` answers. Telegram is a
// private one-to-one chat with the owner's own bot used to watch CodeMCP; nothing here is a sign-in and nothing claims more
// than the gateway reported: a saved token is not "Connected", a message the Telegram API accepted is not "delivered" or
// "read", and the Bot API tells CodeMCP no device, address or system, so none is ever shown. No bot token exists in this
// data. The pairing code and its QR picture are NOT part of the shared state: they come in only as `eph.pairing`, fetched
// while the Pairing section is on screen and dropped when it is not. Every name from Telegram is neutralised text.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import {
  clockText, displayName, isPlainQrSvg, shownText, utcToLocalMin,
  type AccountView, type ActivityEntry, type FeatureView, type NotifyLevel, type NotifyMode, type PairingRequest, type PairingView, type PollingError, type Role, type StorageReason, type TelegramState, type TelegramStatus,
} from "../telegram.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Item, PageHead, Row, Tone } from "./blocks.js";
import { ago, plain } from "./copy.js";
import type { Topic } from "./store.js";

export const TELEGRAM_TABS = ["overview", "pairing", "accounts", "features", "notifications", "activity"] as const;
export type TelegramTab = (typeof TELEGRAM_TABS)[number];
export const isTelegramTab = (v: unknown): v is TelegramTab => typeof v === "string" && (TELEGRAM_TABS as readonly string[]).includes(v);
export const tabLabel = (telegram: TelegramTab): string => {
  switch (telegram) {
    case "overview": return t("common.overview");
    case "pairing": return t("presentation.telegram_page.pairing");
    case "accounts": return t("presentation.telegram_page.accounts");
    case "features": return t("presentation.telegram_page.features");
    case "notifications": return t("presentation.telegram_page.notifications");
    case "activity": return t("presentation.telegram_page.activity");
  }
};

/** The facts a section needs: fetched only while it is on screen. */
export function telegramTopics(tab: TelegramTab): Topic[] {
  switch (tab) {
    case "overview":
    case "pairing": return ["telegram"];
    case "accounts": return ["telegram", "telegramAccounts", "telegramFeatures"];
    case "features": return ["telegram", "telegramFeatures"];
    case "notifications": return ["telegram", "telegramNotifications", "telegramAccounts"];
    // The rows name the accounts.
    case "activity": return ["telegram", "telegramActivity", "telegramAccounts"];
  }
}

/** What the page needs that must not live in the shared state. */
export interface TelegramEphemeral { pairing?: PairingView | undefined }

const fixed = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const until = (ms: number, now: number): string => {
  const s = Math.floor((ms - now) / 1000);
  if (s <= 0) return t("presentation.oauth_page.expired");
  if (s < 3600) return t("presentation.oauth_page.in_value_min", { value: Math.max(1, Math.floor(s / 60)) });
  if (s < 86400) return t("presentation.oauth_page.in_value_h", { value: Math.floor(s / 3600) });
  return t("presentation.oauth_page.in_value_d", { value: Math.floor(s / 86400) });
};

// ------------------------------------------------------------------------------------------------ words

const STATE_WORDS: Record<TelegramState, () => { label: string; tone: Tone; icon: string }> = {
  disabled: () => ({ label: t("presentation.telegram_page.disabled"), tone: "neutral", icon: "circle-slash" }),
  needs_token: () => ({ label: t("presentation.telegram_page.token_needed"), tone: "neutral", icon: "key" }),
  starting: () => ({ label: t("common.starting"), tone: "warn", icon: "sync" }),
  connected: () => ({ label: t("common.connected"), tone: "ok", icon: "pass" }),
  reconnecting: () => ({ label: t("presentation.telegram_page.reconnecting"), tone: "warn", icon: "sync" }),
  auth_failed: () => ({ label: t("presentation.telegram_page.auth_failed"), tone: "error", icon: "error" }),
  conflict: () => ({ label: t("presentation.telegram_page.conflict"), tone: "error", icon: "warning" }),
  unavailable: () => ({ label: t("common.unavailable"), tone: "error", icon: "error" }),
};

const POLLING_WORDS: Record<PollingError, () => string> = {
  unauthorized: () => t("presentation.telegram_page.telegram_rejected_the_bot_token"),
  forbidden: () => t("presentation.telegram_page.telegram_or_a_proxy_refused_the_request"),
  conflict: () => t("presentation.telegram_page.another_program_is_receiving_this_bot"),
  rate_limited: () => t("presentation.telegram_page.telegram_asked_codemcp_to_slow_down"),
  network: () => t("presentation.telegram_page.telegram_could_not_be_reached"),
  server: () => t("presentation.telegram_page.telegram_answered_with_a_server_error"),
  webhook_active: () => t("presentation.telegram_page.a_webhook_is_set_for_this"),
  bot_changed: () => t("presentation.telegram_page.the_token_belongs_to_a_different"),
  bad_request: () => t("presentation.telegram_page.telegram_did_not_accept_the_request"),
  invalid_config: () => t("presentation.telegram_page.the_telegram_client_could_not_start"),
  storage: () => t("presentation.telegram_page.telegram_storage_could_not_be_read"),
  handler_retry: () => t("presentation.telegram_page.a_message_could_not_be_processed"),
  unknown: () => t("presentation.telegram_page.the_gateway_reported_an_unknown_error"),
};

const STORAGE_WORDS: Record<StorageReason, () => string> = {
  corrupt: () => t("presentation.telegram_page.telegram_storage_is_damaged"),
  newer_version: () => t("presentation.telegram_page.telegram_storage_is_from_a_newer_version"),
  unsafe_path: () => t("presentation.telegram_page.telegram_storage_is_not_a_plain_file"),
  io: () => t("presentation.telegram_page.telegram_storage_cannot_be_opened"),
  database: () => t("presentation.telegram_page.telegram_storage_cannot_be_opened"),
};
const storageSentence = (s: TelegramStatus): string => {
  const general = t("presentation.telegram_page.telegram_is_unavailable_its_private_storage");
  return s.storageReason === undefined ? general : `${general} ${STORAGE_WORDS[s.storageReason]()}`;
};

export function telegramBadge(s: TelegramStatus | undefined): Badge {
  if (!s) return fixed(t("common.not_reported"), "neutral", "question");
  const w = STATE_WORDS[s.state]();
  return fixed(w.label, w.tone, w.icon);
}

/** One honest sentence about the state. A saved token alone never reads as connected. */
function stateSentence(s: TelegramStatus): string {
  switch (s.state) {
    case "disabled": return t("presentation.telegram_page.telegram_is_off_codemcp_does_not");
    case "needs_token": return t("presentation.telegram_page.no_bot_token_yet_create_a");
    case "starting": return t("presentation.telegram_page.contacting_telegram_to_check_the_bot");
    case "connected": return s.bot ? t("presentation.telegram_page.connected_as_codemcp_checks_telegram_for", { value: shownText(s.bot.username, 64) }) : t("presentation.telegram_page.connected");
    case "reconnecting": return t("presentation.telegram_page.the_connection_to_telegram_was_lost");
    case "auth_failed": return t("presentation.telegram_page.telegram_rejected_the_bot_token_replace");
    case "conflict": return t("presentation.telegram_page.telegram_reports_that_something_else_is");
    case "unavailable": return s.storage === "unavailable" ? storageSentence(s) : t("presentation.telegram_page.telegram_is_unavailable_right_now");
  }
}

const ROLE_WORDS: Record<Role, () => string> = { owner: () => t("presentation.telegram_page.owner"), operator: () => t("presentation.telegram_page.operator"), viewer: () => t("presentation.telegram_page.viewer") };
export const roleLabel = (r: Role): string => ROLE_WORDS[r]();
const ROLE_HELP: Record<Role, () => string> = {
  owner: () => t("presentation.telegram_page.owner_the_highest_ceiling_it_never"),
  operator: () => t("presentation.telegram_page.operator_everything_a_viewer_can_do"),
  viewer: () => t("presentation.telegram_page.viewer_read_only_monitoring"),
};

const CAPABILITY_WORDS: Record<string, () => string> = {
  "telegram.help": () => t("presentation.pages.help"),
  "telegram.me": () => t("presentation.telegram_page.your_account_and_permissions"),
  "telegram.ping": () => t("presentation.telegram_page.ping"),
  "telegram.notify": () => t("presentation.telegram_page.pause_or_resume_own_notifications"),
  "telegram.accounts": () => t("presentation.telegram_page.paired_accounts_read_only"),
  "monitoring.connections": () => t("presentation.telegram_page.connection_states"),
  "monitoring.recent": () => t("presentation.telegram_page.recent_tool_calls_names_and_outcomes"),
  "monitoring.usage": () => t("presentation.telegram_page.usage_counts"),
  "monitoring.health": () => t("common.diagnostics"),
  "agents.cancel": () => t("presentation.telegram_page.cancel_a_subagent_run"),
  "monitoring.status": () => t("presentation.telegram_page.codemcp_status"),
  "monitoring.workspace": () => t("common.active_workspace"),
  "monitoring.agents": () => t("presentation.telegram_page.subagent_runs"),
  "monitoring.operations": () => t("common.operations"),
  "monitoring.logs": () => t("presentation.telegram_page.call_history_with_masked_input_and"),
  "monitoring.permissions": () => t("presentation.telegram_page.permission_mode_read_only"),
  "monitoring.browser": () => t("presentation.telegram_page.browser_backends_and_sessions"),
  "approvals.list": () => t("presentation.telegram_page.pending_approvals_names_only"),
  "operations.stop": () => t("ui.panels.stop_an_operation"),
  "browser.control": () => t("presentation.telegram_page.test_the_browser_and_close_its"),
  "workspace.release": () => t("presentation.telegram_page.release_the_active_workspace"),
  "workspace.activate": () => t("presentation.telegram_page.switch_the_active_workspace"),
  "agents.start": () => t("presentation.telegram_page.start_a_subagent_run"),
  "tools.execute": () => t("presentation.telegram_page.run_a_tool"),
  "approvals.decide": () => t("presentation.telegram_page.decide_approvals_allowed_only_for_requests"),
};
export const capabilityLabel = (id: string): string => CAPABILITY_WORDS[id]?.() ?? plain(id, 40);

const EVENT_WORDS: Record<string, () => string> = {
  "approval.pending": () => t("presentation.telegram_page.a_tool_approval_is_waiting"),
  "operation.failed": () => t("presentation.telegram_page.an_operation_failed"),
  "workspace.changed": () => t("presentation.telegram_page.the_active_workspace_changed"),
  "gateway.connection": () => t("presentation.telegram_page.the_gateway_connected_or_disconnected"),
  "agent.task": () => t("presentation.telegram_page.a_subagent_run_changed_state"),
  "security.notice": () => t("presentation.telegram_page.security_notices"),
  "ci.result": () => t("presentation.telegram_page.a_ci_run_finished"),
};
export const eventLabel = (id: string): string => EVENT_WORDS[id]?.() ?? plain(id, 40);

// The gateway's reasons are English; the ones it is known to send are shown in the editor's language.
const REASON_WORDS: Record<string, () => string> = {
  "agents.start": () => t("presentation.telegram_page.a_run_is_started_by_a_client"),
  "tools.execute": () => t("presentation.telegram_page.remote_tool_execution_needs_a_full"),
  "ci.result": () => t("presentation.telegram_page.codemcp_has_no_ci_event_source"),
};
export const reasonLabel = (id: string, reason: string | undefined, fallback: string): string => REASON_WORDS[id]?.() ?? reason ?? fallback;

const GROUP_WORDS: Record<FeatureView["group"], () => string> = {
  basic: () => t("presentation.telegram_page.basic"),
  monitoring: () => t("presentation.telegram_page.monitoring"),
  remote: () => t("presentation.telegram_page.remote_operations"),
  future: () => t("presentation.oauth_page.not_available_yet"),
};
const RISK_WORDS: Record<FeatureView["risk"], () => string> = { safe: () => t("presentation.telegram_page.safe"), sensitive: () => t("presentation.telegram_page.sensitive"), effectful: () => t("presentation.telegram_page.acts_on_this_machine") };
const LEVEL_WORDS: Record<NotifyLevel, () => string> = { minimal: () => t("presentation.telegram_page.minimal"), standard: () => t("presentation.telegram_page.standard"), detailed: () => t("presentation.telegram_page.detailed") };
const MODE_WORDS: Record<NotifyMode, () => string> = { immediate: () => t("presentation.telegram_page.immediate"), batched: () => t("presentation.telegram_page.batched"), muted: () => t("presentation.telegram_page.muted") };
const LEVEL_HELP: Record<NotifyLevel, () => string> = {
  minimal: () => t("presentation.telegram_page.only_that_something_happened"),
  standard: () => t("presentation.telegram_page.a_short_summary_the_tool_or"),
  detailed: () => t("presentation.telegram_page.more_metadata_counts_and_states_never"),
};

const ACTIVITY_TYPES: Record<string, () => string> = {
  bot: () => t("presentation.telegram_page.bot"),
  pairing: () => t("presentation.telegram_page.pairing"),
  account: () => t("presentation.telegram_page.account"),
  feature: () => t("presentation.telegram_page.feature"),
  command: () => t("presentation.logs_blocks.command"),
  notification: () => t("presentation.telegram_page.notification"),
};
const ACTIVITY_RESULTS: Record<string, () => { label: string; tone: Tone; icon: string }> = {
  accepted: () => ({ label: t("presentation.telegram_page.accepted_by_the_telegram_api"), tone: "ok", icon: "pass" }),
  sent: () => ({ label: t("presentation.telegram_page.accepted_by_the_telegram_api"), tone: "ok", icon: "pass" }),
  queued: () => ({ label: t("common.queued"), tone: "neutral", icon: "clock" }),
  failed: () => ({ label: t("common.failed"), tone: "error", icon: "error" }),
  unknown: () => ({ label: t("common.outcome_unknown"), tone: "warn", icon: "question" }),
  denied: () => ({ label: t("presentation.activity_page.denied"), tone: "warn", icon: "circle-slash" }),
  approved: () => ({ label: t("presentation.telegram_page.approved"), tone: "ok", icon: "pass" }),
  ok: () => ({ label: t("presentation.telegram_page.done"), tone: "ok", icon: "pass" }),
  dropped: () => ({ label: t("presentation.telegram_page.not_sent"), tone: "neutral", icon: "circle-slash" }),
  enabled: () => ({ label: t("presentation.telegram_page.enabled"), tone: "neutral", icon: "circle-filled" }),
  disabled: () => ({ label: t("presentation.telegram_page.disabled"), tone: "neutral", icon: "circle-slash" }),
  requested: () => ({ label: t("presentation.activity_page.waiting_for_approval"), tone: "warn", icon: "bell" }),
  code_created: () => ({ label: t("presentation.telegram_page.code_created"), tone: "neutral", icon: "add" }),
  cancelled: () => ({ label: t("common.cancelled"), tone: "neutral", icon: "close" }),
  updated: () => ({ label: t("common.updated"), tone: "neutral", icon: "edit" }),
  revoked: () => ({ label: t("presentation.oauth_page.revoked"), tone: "warn", icon: "trash" }),
  blocked: () => ({ label: t("common.blocked"), tone: "warn", icon: "circle-slash" }),
  changed: () => ({ label: t("presentation.telegram_page.changed"), tone: "warn", icon: "warning" }),
  webhook_removed: () => ({ label: t("presentation.telegram_page.webhook_removed"), tone: "neutral", icon: "trash" }),
  auth_failed: () => ({ label: t("presentation.telegram_page.token_rejected"), tone: "error", icon: "error" }),
};
export const activityTypeLabel = (tab: string): string => ACTIVITY_TYPES[tab]?.() ?? plain(tab.replace(/[._-]+/g, " "), 40);
function activityResult(r: string): Badge {
  const w = ACTIVITY_RESULTS[r]?.();
  return w ? fixed(w.label, w.tone, w.icon) : fixed(plain(r.replace(/[._-]+/g, " "), 40), "neutral", "circle-outline");
}

// ------------------------------------------------------------------------------------------------ shared pieces

const attached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";

function tabs(tab: TelegramTab, st: UiState, eph: TelegramEphemeral): Block {
  // A new code is this tab's command; the text under the code says what it invalidates.
  const actions: Button[] = tab === "pairing" && eph.pairing && st.telegram ? [{ label: t("presentation.telegram_page.regenerate"), icon: "refresh", action: "telegram.pairing.regenerate" }] : [];
  return { t: "filters", tabs: true, ...(actions.length ? { actions } : {}), label: t("presentation.telegram_page.telegram_sections"), items: TELEGRAM_TABS.map((id) => ({ label: tabLabel(id), ...(id === "pairing" && (st.telegram?.counts.pending ?? 0) > 0 ? { count: st.telegram?.counts.pending ?? 0 } : id === "accounts" && st.telegram ? { count: st.telegram.counts.accounts } : {}), action: "ui.telegram.tab" as const, target: id, active: id === tab })) };
}

/** What is wrong with reading Telegram facts at all (no gateway, or an answer this editor could not read). */
function unavailable(st: UiState, error: string | undefined, what: string): Block | undefined {
  if (!attached(st)) return { t: "banner", tone: "warn", icon: "warning", title: t("presentation.telegram_page.the_gateway_is_not_attached"), text: t("presentation.telegram_page.telegram_is_run_by_the_gateway") };
  if (error !== undefined) return { t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.unavailable", { what }), text: plain(error, 200) };
  return undefined;
}

const checkingTelegram = (): Block => ({ t: "banner", tone: "neutral", icon: "loading", title: t("presentation.telegram_page.checking_telegram"), text: t("presentation.telegram_page.the_gateway_has_not_reported_the_5") });

/** The explanation that the same Telegram account on several devices is one account. */
const oneAccountNote = (): string => t("presentation.telegram_page.a_telegram_account_is_the_same");

// ------------------------------------------------------------------------------------------------ overview

function pollingText(s: TelegramStatus, now: number): string {
  const p = s.polling;
  const bits: string[] = [];
  if (p.lastSuccessAtMs !== undefined) bits.push(t("presentation.telegram_page.last_success", { success: ago(now - p.lastSuccessAtMs) })); else bits.push(t("presentation.telegram_page.no_success_yet"));
  if (p.lastErrorCode !== undefined) bits.push(POLLING_WORDS[p.lastErrorCode]());
  if (p.retryAtMs !== undefined && p.retryAtMs > now) bits.push(t("presentation.telegram_page.next_try", { try: until(p.retryAtMs, now) }));
  return bits.join(" · ");
}

/** The right side of the title: the gateway's state of the bot, once it reported one. */
export function telegramHead(st: UiState): PageHead | undefined {
  return st.telegram ? { status: telegramBadge(st.telegram) } : undefined;
}

const toTab = (tab: TelegramTab, label: string): Button => ({ label, action: "ui.telegram.tab", target: tab });
const botName = (s: TelegramStatus): string => (s.bot ? `@${shownText(s.bot.username, 64)} (${shownText(s.bot.name, 64)})` : t("presentation.selectors.not_verified_yet"));
const queueText = (s: TelegramStatus): string => t("presentation.telegram_page.waiting_accepted_by_telegram_failed_unknown", { depth: s.queue.depth, sent: s.queue.sent, failed: s.queue.failed, unknown: s.queue.unknown });
const configureToken = (s: TelegramStatus): Button => ({ label: s.hasCredential ? t("presentation.telegram_page.replace_token") : t("presentation.telegram_page.configure_token"), icon: "key", action: "telegram.configureToken" });
const testButton = (): Button => ({ label: t("presentation.connections_page.test_connection"), icon: "beaker", action: "telegram.test" });
const botFather = (): Button => ({ label: t("presentation.telegram_page.open_botfather_in_telegram"), icon: "link-external", action: "telegram.openBotFather", link: true });

/** Before the bot is on: the three steps in order, only the next one raised with the page's one primary action. */
function setupSteps(s: TelegramStatus): Block[] {
  const current = !s.hasCredential ? 1 : !s.bot ? 2 : 3;
  const rows = (row: Row): Block => ({ t: "rows", label: row.title, items: [row] });
  const card = (icon: string, title: string, text: string, button: Button, link?: Button): Block => ({ t: "card", tone: "neutral", icon, title, text, button: { ...button, primary: true }, ...(link ? { link } : {}) });
  const waiting = t("presentation.telegram_page.waiting");
  const done = fixed(t("presentation.telegram_page.done"), "ok", "pass");
  const one = t("presentation.telegram_page.step_add_a_bot_token");
  const two = t("presentation.telegram_page.step_test_the_connection");
  const three = t("presentation.telegram_page.step_enable_and_pair");
  const enable: Button = { label: t("common.enable"), icon: "play", action: "telegram.enable" };
  return [
    { t: "heading", level: 3, text: t("presentation.telegram_page.connect_a_telegram_bot") },
    { t: "text", text: stateSentence(s) },
    current === 1
      ? card("lock", one, t("presentation.telegram_page.use_a_token_from_botfather"), configureToken(s), botFather())
      : rows({ id: "step.token", title: one, text: t("presentation.telegram_page.added_the_token_itself_is_never"), status: done, button: configureToken(s) }),
    current === 2
      ? card("beaker", two, t("presentation.telegram_page.checks_that_telegram_accepts_the_token"), testButton())
      : rows(current === 1 ? { id: "step.test", title: two, text: t("presentation.telegram_page.available_after_a_token_is_added"), aside: waiting } : { id: "step.test", title: two, text: botName(s), status: done, button: testButton() }),
    current === 3
      ? card("play", three, t("presentation.telegram_page.verify_the_bot_before_pairing"), enable)
      : rows({ id: "step.enable", title: three, text: t("presentation.telegram_page.verify_the_bot_before_pairing"), ...(current === 2 ? { button: enable } : { aside: waiting }) }),
  ];
}

/** With the bot on: its health, who is waiting, what failed to go out, then the accounts. */
function botHealth(s: TelegramStatus, now: number): Block[] {
  const b = telegramBadge(s);
  const connected = s.state === "connected";
  const disable: Button = { label: t("common.disable"), icon: "debug-stop", action: "telegram.disable" };
  const reconnect: Button = { label: t("common.reconnect"), icon: "debug-restart", action: "telegram.reconnect" };
  const blocks: Block[] = [connected
    ? { t: "rows", label: t("presentation.telegram_page.bot"), items: [{ id: "bot", icon: b.icon, title: botName(s), text: pollingText(s, now), status: b }] }
    : {
        t: "card", tone: b.tone, icon: b.icon, title: t("presentation.telegram_page.telegram", { label: b.label }),
        text: s.state === "reconnecting" ? `${stateSentence(s)} ${pollingText(s, now)}` : stateSentence(s),
        button: { ...(s.state === "auth_failed" ? configureToken(s) : reconnect), primary: true },
        buttons: [...(s.state === "auth_failed" ? [reconnect] : []), testButton(), disable],
      }];
  const requests = t("presentation.telegram_page.pairing_requests");
  if (s.counts.pending > 0 && connected) blocks.push({ t: "card", tone: "warn", icon: "bell", title: t("presentation.telegram_page.requests_waiting", { count: s.counts.pending }), button: { ...toTab("pairing", t("presentation.telegram_page.review")), primary: true } });
  const rows: Row[] = [];
  if (!(s.counts.pending > 0 && connected)) {
    rows.push({ id: "requests", icon: "bell", title: requests, text: s.counts.pending > 0 ? t("presentation.telegram_page.requests_waiting", { count: s.counts.pending }) : t("presentation.telegram_page.no_request_is_waiting"), go: toTab("pairing", requests) });
  }
  if (s.queue.failed > 0 || s.queue.unknown > 0) {
    const title = t("presentation.telegram_page.delivery_failures");
    rows.push({ id: "failures", icon: "warning", title, text: queueText(s), status: fixed(t("common.failed"), s.queue.failed > 0 ? "error" : "warn", "warning"), go: toTab("activity", title) });
  }
  const pairFirst = connected && s.counts.accounts === 0 && s.counts.pending === 0;
  if (!pairFirst) {
    const title = t("presentation.telegram_page.paired_accounts");
    rows.push({ id: "accounts", icon: "person", title, aside: String(s.counts.accounts), go: toTab("accounts", title) });
  }
  if (rows.length > 0) blocks.push({ t: "rows", label: t("presentation.telegram_page.telegram_state"), items: rows });
  if (pairFirst) blocks.push({ t: "card", tone: "neutral", icon: "person-add", title: t("presentation.telegram_page.pair_an_account"), text: t("presentation.telegram_page.create_a_code_on_the_pairing"), button: { ...toTab("pairing", t("presentation.telegram_page.pair_an_account")), primary: true } });
  if (connected) blocks.push({ t: "buttons", label: t("presentation.telegram_page.telegram_actions"), layout: "related", items: [testButton(), reconnect, disable] });
  return blocks;
}

function preferences(s: TelegramStatus): Block[] {
  const language = t("presentation.telegram_page.bot_language");
  const storage = t("presentation.telegram_page.storage_and_delivery");
  const queued = s.queue.depth === 0 && s.queue.sent === 0 && s.queue.failed === 0 && s.queue.unknown === 0 ? t("presentation.telegram_page.no_notifications_queued") : queueText(s);
  return [
    { t: "heading", level: 2, text: t("presentation.telegram_page.preferences") },
    { t: "rows", label: t("presentation.telegram_page.preferences"), items: [
      {
        id: "language", icon: "comment", title: language,
        text: s.language === undefined || s.language === null ? t("presentation.telegram_page.not_chosen_yet_the_person_s") : t("presentation.telegram_page.language_used_for_bot_messages"),
        picker: { id: "telegram-language", label: language, value: s.language ?? "", action: "telegram.language.set", options: [{ value: "en", label: "English" }, { value: "vi", label: "Tiếng Việt" }] },
      },
      { id: "storage", icon: "shield", title: storage, text: `${s.storage === "ok" ? t("presentation.telegram_page.private_storage_is_working") : t("presentation.telegram_page.private_storage_is_unavailable")} ${queued}`, go: toTab("notifications", storage) },
    ] },
  ];
}

function overviewTab(st: UiState): Block[] {
  const s = st.telegram;
  const gap = unavailable(st, st.telegramError, t("presentation.telegram_page.telegram_state"));
  const blocks: Block[] = [];
  if (!s) {
    blocks.push(gap ?? checkingTelegram());
    return blocks;
  }
  if (gap) blocks.push(gap);
  if (s.webhookActive || s.polling.lastErrorCode === "webhook_active") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.telegram_page.this_bot_has_a_webhook"), text: t("presentation.telegram_page.telegram_delivers_a_bot_s_messages"), actions: [{ label: t("presentation.telegram_page.remove_webhook"), icon: "trash", action: "telegram.removeWebhook", danger: true }] });
  }
  const setup = !s.hasCredential || !s.enabled;
  blocks.push(...(setup ? setupSteps(s) : botHealth(s, st.now)), ...preferences(s));
  // Setup already offers these on its steps; removal is only here, away from the everyday actions. The token is only ever asked
  // in a masked dialog.
  const manage: Button[] = [
    ...(setup ? [] : [configureToken(s)]),
    ...(s.hasCredential ? [botFather(), { label: t("common.remove_token"), icon: "trash", action: "telegram.removeToken" as const, danger: true, link: true }] : []),
  ];
  if (manage.length > 0) blocks.push({ t: "disclosure", summary: t("presentation.telegram_page.bot_token_form"), blocks: [{ t: "buttons", label: t("presentation.telegram_page.telegram_actions"), items: manage }] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ pairing

function requestItem(r: PairingRequest, now: number): Item {
  const status: Badge = r.state === "pending" ? fixed(t("common.waiting_for_you"), "warn", "bell") : r.state === "approved" ? fixed(t("presentation.telegram_page.approved"), "ok", "pass") : r.state === "denied" ? fixed(t("presentation.activity_page.denied"), "neutral", "circle-slash") : r.state === "expired" ? fixed(t("presentation.oauth_page.expired_2"), "neutral", "history") : fixed(t("presentation.telegram_page.replaced"), "neutral", "circle-slash");
  return {
    id: `request.${r.requestId}`,
    title: displayName(r.identity),
    subtitle: t("presentation.telegram_page.telegram_user_id", { value: shownText(r.identity.userId, 24) }),
    status,
    meta: [t("presentation.telegram_page.requested_expires", { requested: ago(now - r.createdAtMs), expires: until(r.expiresAtMs, now) })],
    ...(r.state === "pending" ? { actions: [{ label: t("presentation.telegram_page.review"), icon: "eye", action: "telegram.review" as const, target: r.requestId, primary: true }] } : {}),
  };
}

function pairingTab(st: UiState, eph: TelegramEphemeral): Block[] {
  const s = st.telegram;
  const gap = unavailable(st, st.telegramError, t("presentation.telegram_page.telegram_state"));
  if (!s) return [gap ?? checkingTelegram()];
  const blocks: Block[] = gap ? [gap] : [];
  const ready = s.state === "connected" && s.enabled;
  const live = eph.pairing;
  blocks.push({ t: "text", text: t("presentation.telegram_page.pairing_connects_one_telegram_account_to") });
  if (!s.pairingAllowed) blocks.push({ t: "banner", tone: "warn", icon: "lock", title: t("presentation.telegram_page.new_pairing_is_turned_off"), text: t("presentation.telegram_page.no_code_can_be_created_while"), actions: [{ label: t("presentation.telegram_page.allow_new_pairing"), icon: "unlock", action: "telegram.pairing.allow" }] });
  if (live) {
    blocks.push({
      t: "pairing", ...(isPlainQrSvg(live.qrSvg) ? { qr: live.qrSvg } : {}), qrLabel: t("presentation.telegram_page.qr_code_of_the_pairing_link"),
      codeLabel: t("presentation.telegram_page.pairing_code"), code: live.code, linkLabel: t("presentation.telegram_page.pairing_link"), link: live.link,
      countdownLabel: t("presentation.pages.expires_in"), expiresAtMs: live.expiresAtMs,
      open: { label: t("presentation.telegram_page.open_telegram"), icon: "link-external", action: "telegram.pairing.openTelegram", primary: true },
      cancel: { label: t("presentation.telegram_page.cancel_code"), icon: "close", action: "telegram.pairing.cancel", danger: true },
    });
    blocks.push({ t: "text", small: true, text: t("presentation.telegram_page.a_new_code_makes_the_old") });
  } else {
    const why = !ready ? t("presentation.telegram_page.telegram_must_be_connected_first") : !s.pairingAllowed ? t("presentation.telegram_page.new_pairing_is_turned_off_2") : undefined;
    blocks.push({ t: "buttons", label: t("presentation.telegram_page.pairing"), items: [{ label: t("presentation.telegram_page.generate_code"), icon: "add", action: "telegram.pairing.generate", primary: true, ...(why !== undefined ? { disabledReason: why } : {}) }] });
    if (ready && s.pairingAllowed) blocks.push({ t: "text", small: true, text: t("presentation.telegram_page.a_code_works_for_five_minutes") });
  }
  blocks.push({ t: "heading", level: 2, text: t("presentation.telegram_page.requests") });
  const pending = st.telegramPending ?? [];
  blocks.push({ t: "list", label: t("presentation.telegram_page.pairing_requests"), items: pending.map((r) => requestItem(r, st.now)), empty: { title: t("presentation.telegram_page.no_request_is_waiting"), text: t("presentation.telegram_page.when_someone_sends_a_valid_code") } });
  blocks.push({ t: "text", small: true, text: oneAccountNote() });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ accounts

function capabilityRows(a: AccountView, features: FeatureView[]): Row[] {
  return features.map((f): Row => {
    const effective = a.capabilities[f.id] === true;
    const override = a.overrides[f.id];
    const src = override === undefined ? t("presentation.telegram_page.role_default") : t("presentation.telegram_page.set_for_this_account");
    const row: Row = {
      id: `cap.${a.userId}.${f.id}`,
      title: capabilityLabel(f.id),
      text: !f.supported ? plain(reasonLabel(f.id, f.unsupportedReason, t("presentation.telegram_page.not_supported_yet")), 120) : !f.enabled ? t("presentation.telegram_page.the_feature_is_off_in_features", { src }) : src,
      status: !f.supported ? fixed(t("common.unavailable"), "neutral", "circle-slash") : effective ? fixed(t("presentation.telegram_page.allowed"), "ok", "pass") : fixed(t("presentation.telegram_page.not_allowed"), "neutral", "circle-outline"),
    };
    if (!f.supported) return row;
    return { ...row, button: { label: effective ? t("common.deny") : t("common.allow"), icon: effective ? "circle-slash" : "check", action: "telegram.account.toggleCapability", target: `${a.userId}:${f.id}` } };
  });
}

/** One account as a row; its role, permissions and management unfold under it. */
function accountRow(a: AccountView, st: UiState): Row {
  const enabled = a.status === "paired";
  const roleButtons: Button[] = (["owner", "operator", "viewer"] as const).map((r) => ({ label: roleLabel(r), ...(r === a.role ? { icon: "check" } : {}), action: "telegram.account.setRole" as const, target: `${a.userId}:${r}`, pressed: r === a.role, ...(r === a.role ? { disabledReason: t("presentation.telegram_page.current_role") } : {}) }));
  const features = st.telegramFeatures?.features;
  return {
    id: `account.${a.userId}`,
    icon: "person",
    title: displayName(a),
    text: [t("presentation.telegram_page.telegram_user_id", { value: shownText(a.userId, 24) }), roleLabel(a.role)].join(" · "),
    status: enabled ? fixed(t("presentation.telegram_page.paired"), "ok", "pass") : fixed(t("presentation.telegram_page.disabled"), "neutral", "circle-slash"),
    body: [
      { t: "facts", items: [
        { k: t("presentation.telegram_page.paired"), v: ago(st.now - a.pairedAtMs) },
        { k: t("presentation.telegram_page.activity"), v: a.lastSeenAtMs !== undefined ? t("presentation.telegram_page.last_message", { message: ago(st.now - a.lastSeenAtMs) }) : t("presentation.telegram_page.no_message_yet") },
      ] },
      { t: "buttons", label: t("presentation.telegram_page.role_of_value", { value: displayName(a) }), layout: "related", items: roleButtons },
      { t: "text", small: true, text: ROLE_HELP[a.role]() },
      { t: "disclosure", summary: t("presentation.telegram_page.what_may_do", { what: displayName(a) }), blocks: features
        ? [{ t: "rows", label: t("presentation.telegram_page.capabilities_of", { value: displayName(a) }), items: capabilityRows(a, features) }]
        : [{ t: "text", small: true, text: st.telegramFeaturesError !== undefined ? plain(st.telegramFeaturesError, 160) : t("presentation.telegram_page.loading_the_capability_list") }] },
      { t: "buttons", label: t("presentation.telegram_page.account_account", { account: shownText(a.userId, 24) }), items: [
        { label: enabled ? t("common.disable") : t("common.enable"), icon: enabled ? "debug-pause" : "play", action: "telegram.account.toggleEnabled", target: a.userId },
        { label: t("presentation.oauth_page.revoke"), icon: "trash", action: "telegram.account.revoke", target: a.userId, danger: true },
      ] },
    ],
  };
}

function accountsTab(st: UiState): Block[] {
  const gap = unavailable(st, st.telegramAccountsError, t("presentation.telegram_page.telegram_accounts"));
  if (gap) return [gap];
  const accounts = st.telegramAccounts;
  if (!accounts) return [{ t: "banner", tone: "neutral", icon: "loading", title: t("presentation.telegram_page.checking_accounts"), text: t("presentation.telegram_page.the_gateway_has_not_reported_the") }];
  // The role explanations are one help away instead of standing above every account.
  const blocks: Block[] = [{ t: "disclosure", summary: t("presentation.telegram_page.role_permissions"), icon: "question", blocks: [
    { t: "terms", items: (["owner", "operator", "viewer"] as const).map((r) => ({ term: roleLabel(r), text: ROLE_HELP[r]() })) },
    { t: "text", small: true, text: t("presentation.telegram_page.a_role_is_a_ceiling_not") },
    { t: "text", small: true, text: oneAccountNote() },
  ] }];
  blocks.push({ t: "heading", level: 2, text: t("presentation.telegram_page.paired_accounts") });
  if (accounts.length === 0) blocks.push({ t: "list", label: t("presentation.telegram_page.accounts"), items: [], empty: { title: t("presentation.telegram_page.no_account_is_paired"), text: t("presentation.telegram_page.create_a_code_on_the_pairing") } });
  else blocks.push({ t: "rows", label: t("presentation.telegram_page.paired_accounts"), items: accounts.map((a) => accountRow(a, st)) });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ features

function featureRows(list: FeatureView[], roles: Record<Role, string[]>): Row[] {
  return list.map((f): Row => {
    const allowed = (["owner", "operator", "viewer"] as const).filter((r) => roles[r].includes(f.id)).map(roleLabel);
    const who = !f.supported ? plain(reasonLabel(f.id, f.unsupportedReason, t("presentation.telegram_page.not_supported_yet")), 160) : allowed.length > 0 ? t("presentation.telegram_page.roles_roles", { roles: allowed.join(", ") }) : t("presentation.telegram_page.no_role_may_use_it_yet");
    const row: Row = {
      id: `feature.${f.id}`,
      title: capabilityLabel(f.id),
      text: [...(f.command !== undefined ? [plain(f.command, 40)] : []), RISK_WORDS[f.risk](), who].join(" · "),
      status: !f.supported ? fixed(t("common.unavailable"), "neutral", "circle-slash") : f.enabled ? fixed(t("presentation.telegram_page.on"), "ok", "pass") : fixed(t("common.off"), "neutral", "circle-outline"),
    };
    if (!f.supported) return row;
    // Turning on a risky feature is confirmed first, so it stays a button that says so; everything else is a switch.
    if (!f.enabled && f.risk !== "safe") return { ...row, button: { label: t("common.turn_on"), icon: "play", action: "telegram.feature.toggle", target: f.id } };
    return { ...row, toggle: { on: f.enabled, label: capabilityLabel(f.id), action: "telegram.feature.toggle", target: f.id } };
  });
}

function featuresTab(st: UiState): Block[] {
  const blocks: Block[] = [];
  const s = st.telegram;
  if (s) {
    const toggle: Button | undefined = s.enabled ? { label: t("presentation.telegram_page.turn_telegram_off"), icon: "debug-stop", action: "telegram.disable" }
      : s.hasCredential ? { label: t("presentation.telegram_page.turn_telegram_on"), icon: "play", action: "telegram.enable" } : undefined;
    blocks.push({ t: "rows", label: t("presentation.telegram_page.telegram_switches"), items: [
      { id: "switch.telegram", title: t("presentation.pages.telegram"), status: s.enabled ? fixed(t("presentation.telegram_page.on"), "ok", "pass") : fixed(t("common.off"), "neutral", "circle-outline"), ...(toggle ? { button: toggle } : { text: t("presentation.telegram_page.add_the_bot_token_first") }) },
      {
        id: "switch.pairing", title: t("presentation.telegram_page.new_pairing"), status: s.pairingAllowed ? fixed(t("presentation.telegram_page.allowed"), "ok", "pass") : fixed(t("presentation.telegram_page.turned_off"), "neutral", "lock"),
        button: s.pairingAllowed ? { label: t("presentation.telegram_page.stop_new_pairing"), icon: "lock", action: "telegram.pairing.disallow" } : { label: t("presentation.telegram_page.allow_new_pairing"), icon: "unlock", action: "telegram.pairing.allow" },
      },
      { id: "switch.chats", title: t("presentation.telegram_page.chats"), text: t("presentation.telegram_page.private_chats_with_your_bot_only") },
    ] });
  }
  blocks.push({ t: "text", small: true, text: t("presentation.telegram_page.codemcp_only_talks_in_private_chats") });
  const gap = unavailable(st, st.telegramFeaturesError, t("presentation.telegram_page.telegram_features"));
  if (gap) { blocks.push(gap); return blocks; }
  const f = st.telegramFeatures;
  if (!f) { blocks.push({ t: "banner", tone: "neutral", icon: "loading", title: t("presentation.telegram_page.checking_features"), text: t("presentation.telegram_page.the_gateway_has_not_reported_the_3") }); return blocks; }
  blocks.push({ t: "text", small: true, text: t("presentation.telegram_page.a_feature_must_be_on_here") });
  for (const group of ["basic", "monitoring", "remote", "future"] as const) {
    const list = f.features.filter((x) => x.group === group);
    if (list.length === 0) continue;
    blocks.push({ t: "disclosure", open: group !== "future", summary: GROUP_WORDS[group](), blocks: [{ t: "rows", label: GROUP_WORDS[group](), items: featureRows(list, f.roles) }] });
  }
  return blocks;
}

// ------------------------------------------------------------------------------------------------ notifications

function eventRows(accountId: string, st: UiState, events: Record<string, boolean>): Row[] {
  return (st.telegramNotifications?.catalog ?? []).map((c): Row => {
    const on = events[c.id] === true;
    const text = !c.supported ? plain(reasonLabel(c.id, c.unsupportedReason, t("presentation.telegram_page.no_source_for_this_yet")), 160) : c.security ? t("presentation.telegram_page.security_notice") : undefined;
    const row: Row = {
      id: `event.${accountId}.${c.id}`,
      title: eventLabel(c.id),
      ...(text !== undefined ? { text } : {}),
      status: !c.supported ? fixed(t("common.unavailable"), "neutral", "circle-slash") : on ? fixed(t("presentation.telegram_page.on"), "ok", "pass") : fixed(t("common.off"), "neutral", "circle-outline"),
    };
    if (!c.supported) return row;
    return { ...row, toggle: { on, label: eventLabel(c.id), action: "telegram.notify.toggleEvent", target: `${accountId}:${c.id}` } };
  });
}

function notificationsTab(st: UiState): Block[] {
  const gap = unavailable(st, st.telegramNotificationsError, t("presentation.telegram_page.telegram_notifications"));
  if (gap) return [gap];
  const n = st.telegramNotifications;
  if (!n) return [{ t: "banner", tone: "neutral", icon: "loading", title: t("presentation.telegram_page.checking_notifications"), text: t("presentation.telegram_page.the_gateway_has_not_reported_the_4") }];
  const s = st.telegram;
  const blocks: Block[] = [
    { t: "text", text: t("presentation.telegram_page.notifications_are_short_messages_from_your") },
    { t: "buttons", label: t("presentation.telegram_page.notifications"), items: [n.enabled ? { label: t("presentation.telegram_page.turn_notifications_off"), icon: "bell-slash", action: "telegram.notify.toggleGlobal" } : { label: t("presentation.telegram_page.turn_notifications_on"), icon: "bell", action: "telegram.notify.toggleGlobal", primary: true }] },
  ];
  if (s) blocks.push({ t: "facts", items: [{ k: t("presentation.telegram_page.queue"), v: t("presentation.telegram_page.waiting_accepted_by_telegram_failed_unknown", { depth: s.queue.depth, sent: s.queue.sent, failed: s.queue.failed, unknown: s.queue.unknown }) }, { k: t("presentation.telegram_page.delivery"), v: t("presentation.telegram_page.accepted_by_telegram_means_the_telegram") }] });
  const accounts = st.telegramAccounts ?? [];
  if (n.accounts.length === 0) blocks.push({ t: "list", label: t("presentation.telegram_page.notification_settings"), items: [], empty: { title: t("presentation.telegram_page.no_account_to_notify"), text: t("presentation.telegram_page.pair_an_account_first_notification_settings") } });
  const people: Row[] = [];
  for (const entry of n.accounts) {
    const acc = accounts.find((a) => a.userId === entry.userId);
    const who = acc ? displayName(acc) : t("presentation.telegram_page.telegram_user_id", { value: shownText(entry.userId, 24) });
    const p = entry.prefs;
    const q = p.quietHours;
    const off = new Date(st.now).getTimezoneOffset();
    const choice = (label: string, action: "telegram.notify.setLevel" | "telegram.notify.setMode", value: string, current: boolean, why: string): Button =>
      ({ label, ...(current ? { icon: "check" } : {}), action, target: `${entry.userId}:${value}`, pressed: current, ...(current ? { disabledReason: why } : {}) });
    people.push({
      id: `notify.${entry.userId}`, icon: "person", title: who, text: [LEVEL_WORDS[p.level](), MODE_WORDS[p.mode]()].join(" · "), open: n.accounts.length === 1,
      body: [
        { t: "buttons", label: t("presentation.telegram_page.detail_level_of", { who }), layout: "related", items: (["minimal", "standard", "detailed"] as const).map((l) => choice(LEVEL_WORDS[l](), "telegram.notify.setLevel", l, l === p.level, t("presentation.telegram_page.current_level"))) },
        { t: "text", small: true, text: LEVEL_HELP[p.level]() },
        { t: "buttons", label: t("presentation.telegram_page.delivery_of", { who }), layout: "related", items: (["immediate", "batched", "muted"] as const).map((m) => choice(MODE_WORDS[m](), "telegram.notify.setMode", m, m === p.mode, t("presentation.telegram_page.current_mode"))) },
        { t: "buttons", label: t("presentation.telegram_page.quiet_hours_of", { who }), layout: "related", items: [{ label: q !== null && q.enabled ? t("presentation.telegram_page.quiet_hours_change", { hours: clockText(utcToLocalMin(q.startMin, off)), value: clockText(utcToLocalMin(q.endMin, off)) }) : t("presentation.telegram_page.set_quiet_hours"), icon: "clock", action: "telegram.notify.quietHours", target: entry.userId }] },
        { t: "text", small: true, text: t("presentation.telegram_page.quiet_hours_use_this_computer_s") },
        { t: "disclosure", summary: t("presentation.telegram_page.events_for", { who }), blocks: [{ t: "rows", label: t("presentation.telegram_page.events_for", { who }), items: eventRows(entry.userId, st, p.events) }] },
      ],
    });
  }
  if (people.length > 0) blocks.push({ t: "rows", label: t("presentation.telegram_page.notification_settings"), items: people });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ activity

function activityRow(e: ActivityEntry, i: number, st: UiState): Row {
  const accounts = st.telegramAccounts ?? [];
  const who = e.userId !== undefined ? accounts.find((a) => a.userId === e.userId) : undefined;
  const account = e.userId === undefined ? "" : who ? t("presentation.telegram_page.value_id_value2", { value: displayName(who), value2: shownText(e.userId, 24) }) : t("presentation.telegram_page.telegram_user_id", { value: shownText(e.userId, 24) });
  return { id: `activity.${i}`, lead: ago(st.now - e.atMs), title: plain(shownText(e.summary, 200), 200), text: [activityTypeLabel(e.type), account].filter(Boolean).join(" · "), status: activityResult(e.result) };
}

/** The activity types present on the page that was loaded: the only values the type filter accepts besides `all`. */
export function activityTypes(st: UiState): string[] {
  return [...new Set((st.telegramActivity?.entries ?? []).map((e) => e.type))].sort();
}

function activityTab(st: UiState, type: string): Block[] {
  const gap = unavailable(st, st.telegramActivityError, t("presentation.telegram_page.telegram_activity"));
  if (gap) return [gap];
  const page = st.telegramActivity;
  if (!page) return [{ t: "banner", tone: "neutral", icon: "loading", title: t("presentation.telegram_page.checking_activity"), text: t("presentation.telegram_page.the_gateway_has_not_reported_the_2") }];
  const types = activityTypes(st);
  const shown = type === "all" ? page.entries : page.entries.filter((e) => e.type === type);
  const blocks: Block[] = [
    { t: "text", small: true, text: t("presentation.telegram_page.pairing_decisions_account_changes_command_outcomes") },
    { t: "filters", label: t("presentation.telegram_page.filter_by_type"), items: [{ label: t("common.all"), action: "ui.telegram.activityFilter" as const, target: "all", active: type === "all" }, ...types.map((item) => ({ label: activityTypeLabel(item), action: "ui.telegram.activityFilter" as const, target: item.replace(/[^A-Za-z0-9._:-]/g, "_"), active: item === type }))] },
    shown.length > 0
      ? { t: "rows", label: t("presentation.telegram_page.telegram_activity"), items: shown.map((e, i) => activityRow(e, i, st)) }
      : { t: "banner", tone: "neutral", icon: "info", title: t("presentation.telegram_page.no_activity"), text: type === "all" ? t("presentation.telegram_page.nothing_has_happened_with_telegram_yet") : t("presentation.telegram_page.nothing_of_this_type_on_this") },
  ];
  const nav: Button[] = [
    ...(page.before !== undefined ? [{ label: t("presentation.telegram_page.newest"), icon: "arrow-up", action: "ui.telegram.activityPage" as const, target: "newest" }] : []),
    ...(page.nextBefore !== undefined ? [{ label: t("presentation.telegram_page.older"), icon: "arrow-down", action: "ui.telegram.activityPage" as const, target: "older" }] : []),
  ];
  if (nav.length > 0) blocks.push({ t: "buttons", label: t("presentation.telegram_page.activity_pages"), layout: "related", items: nav });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ the page

export function telegramBlocks(st: UiState, tab: TelegramTab, eph: TelegramEphemeral, activityType: string): Block[] {
  const blocks: Block[] = [tabs(tab, st, eph)];
  switch (tab) {
    case "overview": blocks.push(...overviewTab(st)); break;
    case "pairing": blocks.push(...pairingTab(st, eph)); break;
    case "accounts": blocks.push(...accountsTab(st)); break;
    case "features": blocks.push(...featuresTab(st)); break;
    case "notifications": blocks.push(...notificationsTab(st)); break;
    case "activity": blocks.push(...activityTab(st, activityType)); break;
  }
  return blocks;
}

/** The activity filter value a button carries back to the type it stands for (the types are matched after the same character mapping). */
export function activityTypeFor(st: UiState, target: string): string | undefined {
  if (target === "all") return "all";
  return activityTypes(st).find((item) => item.replace(/[^A-Za-z0-9._:-]/g, "_") === target);
}
