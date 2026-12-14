// What the Control Center says about Telegram, as plain data derived from the gateway's `telegram.*` answers. Telegram is a
// private one-to-one chat with the owner's own bot used to watch CodeMCP; nothing here is a sign-in and nothing claims more
// than the gateway reported: a saved token is not "Connected", a message the Telegram API accepted is not "delivered" or
// "read", and the Bot API tells CodeMCP no device, address or system, so none is ever shown. No bot token exists in this
// data. The pairing code and its QR picture are NOT part of the shared state: they come in only as `eph.pairing`, fetched
// while the Pairing section is on screen and dropped when it is not. Every name from Telegram is neutralised text.
import { tr } from "../../i18n.js";
import type { UiState } from "../models.js";
import {
  clockText, displayName, isPlainQrSvg, shownText, utcToLocalMin,
  type AccountView, type ActivityEntry, type FeatureView, type NotifyLevel, type NotifyMode, type PairingRequest, type PairingView, type Role, type TelegramState, type TelegramStatus,
} from "../telegram.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Cell, Forms, GridRow, Item, Tone } from "./blocks.js";
import { ago, plain } from "./copy.js";
import type { Topic } from "./store.js";

export const TELEGRAM_TABS = ["overview", "pairing", "accounts", "features", "notifications", "activity"] as const;
export type TelegramTab = (typeof TELEGRAM_TABS)[number];
export const isTelegramTab = (v: unknown): v is TelegramTab => typeof v === "string" && (TELEGRAM_TABS as readonly string[]).includes(v);
const tabLabel = (t: TelegramTab): string => {
  switch (t) {
    case "overview": return tr("Overview");
    case "pairing": return tr("Pairing");
    case "accounts": return tr("Accounts");
    case "features": return tr("Features");
    case "notifications": return tr("Notifications");
    case "activity": return tr("Activity");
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
    case "activity": return ["telegram", "telegramActivity"];
  }
}

/** What the page needs that must not live in the shared state. */
export interface TelegramEphemeral { pairing?: PairingView | undefined }

const fixed = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const until = (ms: number, now: number): string => {
  const s = Math.floor((ms - now) / 1000);
  if (s <= 0) return tr("expired");
  if (s < 3600) return tr("in {0} min", Math.max(1, Math.floor(s / 60)));
  if (s < 86400) return tr("in {0} h", Math.floor(s / 3600));
  return tr("in {0} d", Math.floor(s / 86400));
};

// ------------------------------------------------------------------------------------------------ words

const STATE_WORDS: Record<TelegramState, () => { label: string; tone: Tone; icon: string }> = {
  disabled: () => ({ label: tr("Disabled"), tone: "neutral", icon: "circle-slash" }),
  needs_token: () => ({ label: tr("Token needed"), tone: "neutral", icon: "key" }),
  starting: () => ({ label: tr("Starting"), tone: "warn", icon: "sync" }),
  connected: () => ({ label: tr("Connected"), tone: "ok", icon: "pass" }),
  reconnecting: () => ({ label: tr("Reconnecting"), tone: "warn", icon: "sync" }),
  auth_failed: () => ({ label: tr("Auth failed"), tone: "error", icon: "error" }),
  conflict: () => ({ label: tr("Conflict"), tone: "error", icon: "warning" }),
  unavailable: () => ({ label: tr("Unavailable"), tone: "error", icon: "error" }),
};

const POLLING_WORDS: Record<string, () => string> = {
  unauthorized: () => tr("Telegram rejected the bot token."),
  conflict: () => tr("Another program is receiving this bot's messages at the same time."),
  rate_limited: () => tr("Telegram asked CodeMCP to slow down."),
  network: () => tr("Telegram could not be reached."),
  server: () => tr("Telegram answered with a server error."),
  webhook_active: () => tr("A webhook is set for this bot, so Telegram does not deliver messages by polling."),
  bot_changed: () => tr("The token belongs to a different bot than before. Earlier pairings do not carry over."),
};

export function telegramBadge(s: TelegramStatus | undefined): Badge {
  if (!s) return fixed(tr("Not reported"), "neutral", "question");
  const w = STATE_WORDS[s.state]();
  return fixed(w.label, w.tone, w.icon);
}

/** One honest sentence about the state. A saved token alone never reads as connected. */
function stateSentence(s: TelegramStatus): string {
  switch (s.state) {
    case "disabled": return tr("Telegram is off. CodeMCP does not contact Telegram.");
    case "needs_token": return tr("No bot token yet. Create a bot with BotFather, then add its token here.");
    case "starting": return tr("Contacting Telegram to check the bot.");
    case "connected": return s.bot ? tr("Connected as @{0}. CodeMCP checks Telegram for private messages to the bot.", shownText(s.bot.username, 64)) : tr("Connected.");
    case "reconnecting": return tr("The connection to Telegram was lost. CodeMCP keeps trying.");
    case "auth_failed": return tr("Telegram rejected the bot token. Replace it with a valid one.");
    case "conflict": return tr("Telegram reports that something else is receiving this bot's messages.");
    case "unavailable": return s.storage === "unavailable" ? tr("Telegram is unavailable: its private storage cannot be used. The rest of CodeMCP is not affected.") : tr("Telegram is unavailable right now.");
  }
}

const ROLE_WORDS: Record<Role, () => string> = { owner: () => tr("Owner"), operator: () => tr("Operator"), viewer: () => tr("Viewer") };
export const roleLabel = (r: Role): string => ROLE_WORDS[r]();
const ROLE_HELP: Record<Role, () => string> = {
  owner: () => tr("Owner: the highest ceiling. It never lets Telegram change settings."),
  operator: () => tr("Operator: everything a viewer can do, and capabilities that act on this machine once you turn them on."),
  viewer: () => tr("Viewer: read-only monitoring."),
};

const CAPABILITY_WORDS: Record<string, () => string> = {
  "telegram.help": () => tr("Help"),
  "telegram.me": () => tr("Your account and permissions"),
  "telegram.ping": () => tr("Ping"),
  "telegram.notify": () => tr("Pause or resume own notifications"),
  "telegram.accounts": () => tr("Paired accounts (read only)"),
  "monitoring.connections": () => tr("Connection states"),
  "monitoring.recent": () => tr("Recent tool calls (names and outcomes)"),
  "monitoring.usage": () => tr("Usage counts"),
  "monitoring.health": () => tr("Diagnostics"),
  "agents.cancel": () => tr("Cancel an agent"),
  "monitoring.status": () => tr("CodeMCP status"),
  "monitoring.workspace": () => tr("Active workspace"),
  "monitoring.agents": () => tr("Agents and tasks"),
  "monitoring.operations": () => tr("Operations"),
  "monitoring.logs": () => tr("Call history with masked input and output"),
  "monitoring.permissions": () => tr("Permission mode (read only)"),
  "monitoring.browser": () => tr("Browser backends and sessions"),
  "monitoring.providers": () => tr("Provider sign-in states"),
  "approvals.list": () => tr("Pending approvals (names only)"),
  "operations.stop": () => tr("Stop an operation"),
  "browser.control": () => tr("Test the browser and close its sessions"),
  "providers.control": () => tr("Verify or disconnect a provider sign-in"),
  "workspace.release": () => tr("Release the active workspace"),
  "agents.start": () => tr("Start an agent"),
  "tools.execute": () => tr("Run a tool"),
  "approvals.decide": () => tr("Decide approvals (allowed only for requests shown completely)"),
};
export const capabilityLabel = (id: string): string => CAPABILITY_WORDS[id]?.() ?? plain(id, 40);

const EVENT_WORDS: Record<string, () => string> = {
  "approval.pending": () => tr("A tool approval is waiting"),
  "operation.failed": () => tr("An operation failed"),
  "workspace.changed": () => tr("The active workspace changed"),
  "gateway.connection": () => tr("The gateway connected or disconnected"),
  "agent.task": () => tr("A managed agent task changed state"),
  "security.notice": () => tr("Security notices"),
  "ci.result": () => tr("A CI run finished"),
};
export const eventLabel = (id: string): string => EVENT_WORDS[id]?.() ?? plain(id, 40);

// The gateway's reasons are English; the ones it is known to send are shown in the editor's language.
const REASON_WORDS: Record<string, () => string> = {
  "agents.start": () => tr("Starting an agent from a chat message needs an agent adapter that CodeMCP does not have."),
  "tools.execute": () => tr("Remote tool execution needs a full-subject review that a chat message cannot show."),
  "ci.result": () => tr("CodeMCP has no CI event source."),
};
export const reasonLabel = (id: string, reason: string | undefined, fallback: string): string => REASON_WORDS[id]?.() ?? reason ?? fallback;

const GROUP_WORDS: Record<FeatureView["group"], () => string> = {
  basic: () => tr("Basic"),
  monitoring: () => tr("Monitoring"),
  remote: () => tr("Remote operations"),
  future: () => tr("Not available yet"),
};
const RISK_WORDS: Record<FeatureView["risk"], () => string> = { safe: () => tr("Safe"), sensitive: () => tr("Sensitive"), effectful: () => tr("Acts on this machine") };
const LEVEL_WORDS: Record<NotifyLevel, () => string> = { minimal: () => tr("Minimal"), standard: () => tr("Standard"), detailed: () => tr("Detailed") };
const MODE_WORDS: Record<NotifyMode, () => string> = { immediate: () => tr("Immediate"), batched: () => tr("Batched"), muted: () => tr("Muted") };
const LEVEL_HELP: Record<NotifyLevel, () => string> = {
  minimal: () => tr("Only that something happened."),
  standard: () => tr("A short summary: the tool or category and the outcome."),
  detailed: () => tr("More metadata (counts and states). Never file contents, arguments or paths."),
};

const ACTIVITY_TYPES: Record<string, () => string> = {
  bot: () => tr("Bot"),
  pairing: () => tr("Pairing"),
  account: () => tr("Account"),
  feature: () => tr("Feature"),
  command: () => tr("Command"),
  notification: () => tr("Notification"),
};
const ACTIVITY_RESULTS: Record<string, () => { label: string; tone: Tone; icon: string }> = {
  accepted: () => ({ label: tr("Accepted by the Telegram API"), tone: "ok", icon: "pass" }),
  sent: () => ({ label: tr("Accepted by the Telegram API"), tone: "ok", icon: "pass" }),
  queued: () => ({ label: tr("Queued"), tone: "neutral", icon: "clock" }),
  failed: () => ({ label: tr("Failed"), tone: "error", icon: "error" }),
  unknown: () => ({ label: tr("Outcome unknown"), tone: "warn", icon: "question" }),
  denied: () => ({ label: tr("Denied"), tone: "warn", icon: "circle-slash" }),
  approved: () => ({ label: tr("Approved"), tone: "ok", icon: "pass" }),
  ok: () => ({ label: tr("Done"), tone: "ok", icon: "pass" }),
  dropped: () => ({ label: tr("Not sent"), tone: "neutral", icon: "circle-slash" }),
  enabled: () => ({ label: tr("Enabled"), tone: "neutral", icon: "circle-filled" }),
  disabled: () => ({ label: tr("Disabled"), tone: "neutral", icon: "circle-slash" }),
  requested: () => ({ label: tr("Waiting for approval"), tone: "warn", icon: "bell" }),
  code_created: () => ({ label: tr("Code created"), tone: "neutral", icon: "add" }),
  cancelled: () => ({ label: tr("Cancelled"), tone: "neutral", icon: "close" }),
  updated: () => ({ label: tr("Updated"), tone: "neutral", icon: "edit" }),
  revoked: () => ({ label: tr("Revoked"), tone: "warn", icon: "trash" }),
  blocked: () => ({ label: tr("Blocked"), tone: "warn", icon: "circle-slash" }),
  changed: () => ({ label: tr("Changed"), tone: "warn", icon: "warning" }),
  webhook_removed: () => ({ label: tr("Webhook removed"), tone: "neutral", icon: "trash" }),
  auth_failed: () => ({ label: tr("Token rejected"), tone: "error", icon: "error" }),
};
export const activityTypeLabel = (t: string): string => ACTIVITY_TYPES[t]?.() ?? plain(t.replace(/[._-]+/g, " "), 40);
function activityResult(r: string): Badge {
  const w = ACTIVITY_RESULTS[r]?.();
  return w ? fixed(w.label, w.tone, w.icon) : fixed(plain(r.replace(/[._-]+/g, " "), 40), "neutral", "circle-outline");
}

// ------------------------------------------------------------------------------------------------ shared pieces

const attached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";

function tabs(tab: TelegramTab, st: UiState): Block {
  return { t: "filters", label: tr("Telegram sections"), items: TELEGRAM_TABS.map((id) => ({ label: tabLabel(id), ...(id === "pairing" && (st.telegram?.counts.pending ?? 0) > 0 ? { count: st.telegram?.counts.pending ?? 0 } : id === "accounts" && st.telegram ? { count: st.telegram.counts.accounts } : {}), action: "ui.telegram.tab" as const, target: id, active: id === tab })) };
}

/** What is wrong with reading Telegram facts at all (no gateway, or an answer this editor could not read). */
function unavailable(st: UiState, error: string | undefined, what: string): Block | undefined {
  if (!attached(st)) return { t: "banner", tone: "warn", icon: "warning", title: tr("The gateway is not attached"), text: tr("Telegram is run by the gateway. Reconnect it from Diagnostics, then this page shows its state.") };
  if (error !== undefined) return { t: "banner", tone: "warn", icon: "warning", title: tr("{0} unavailable", what), text: plain(error, 200) };
  return undefined;
}

/** The explanation that the same Telegram account on several devices is one account. */
const oneAccountNote = (): string => tr("A Telegram account is the same account on every device (phone, desktop, web). CodeMCP sees only the numeric Telegram user ID, and the Telegram Bot API tells it nothing about the device, address or system, so none is shown.");

// ------------------------------------------------------------------------------------------------ overview

function pollingText(s: TelegramStatus, now: number): string {
  const p = s.polling;
  const bits: string[] = [];
  if (p.lastSuccessAtMs !== undefined) bits.push(tr("last success {0}", ago(now - p.lastSuccessAtMs))); else bits.push(tr("no success yet"));
  if (p.lastErrorCode !== undefined) bits.push(POLLING_WORDS[p.lastErrorCode]?.() ?? plain(p.lastErrorCode, 40));
  if (p.retryAtMs !== undefined && p.retryAtMs > now) bits.push(tr("next try {0}", until(p.retryAtMs, now)));
  return bits.join(" · ");
}

function overviewTab(st: UiState, forms: Forms): Block[] {
  const s = st.telegram;
  const gap = unavailable(st, st.telegramError, tr("Telegram state"));
  const blocks: Block[] = [];
  if (!s) {
    blocks.push(gap ?? { t: "banner", tone: "neutral", icon: "loading", title: tr("Checking Telegram…"), text: tr("The gateway has not reported the Telegram state yet.") });
    return blocks;
  }
  if (gap) blocks.push(gap);
  const b = telegramBadge(s);
  blocks.push({ t: "banner", tone: b.tone, icon: b.icon, title: tr("Telegram: {0}", b.label), text: stateSentence(s) });
  if (s.webhookActive || s.polling.lastErrorCode === "webhook_active") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("This bot has a webhook"), text: tr("Telegram delivers a bot's messages either to a webhook or to a program that asks for them, never both. CodeMCP asks for them, so the webhook must be removed first. This changes only the webhook of this bot and only when you press the button."), actions: [{ label: tr("Remove webhook"), icon: "trash", action: "telegram.removeWebhook", danger: true }] });
  }
  blocks.push({ t: "facts", items: [
    { k: tr("Bot"), v: s.bot ? `@${shownText(s.bot.username, 64)} (${shownText(s.bot.name, 64)})` : tr("Not verified yet") },
    { k: tr("Bot token"), v: s.hasCredential ? tr("Added (the token itself is never shown)") : tr("Not added") },
    { k: tr("Polling"), v: s.state === "connected" || s.state === "reconnecting" ? pollingText(s, st.now) : tr("Not polling") },
    { k: tr("Bot language"), v: s.language === "vi" ? tr("Vietnamese") : s.language === "en" ? tr("English") : tr("Not chosen yet (the person's Telegram language is used)") },
    { k: tr("Paired accounts"), v: String(s.counts.accounts) },
    { k: tr("Pairing requests waiting"), v: String(s.counts.pending) },
    { k: tr("Notification queue"), v: tr("{0} waiting · {1} accepted by Telegram · {2} failed · {3} unknown", s.queue.depth, s.queue.sent, s.queue.failed, s.queue.unknown) },
    { k: tr("Private storage"), v: s.storage === "ok" ? tr("Working") : tr("Unavailable") },
  ] });
  const on = s.enabled;
  const noToken = !s.hasCredential ? tr("Add the bot token first.") : undefined;
  blocks.push({ t: "buttons", label: tr("Telegram actions"), items: [
    { label: s.hasCredential ? tr("Replace token") : tr("Configure token"), icon: "key", action: "telegram.configureToken", primary: !s.hasCredential },
    { label: tr("Test connection"), icon: "beaker", action: "telegram.test", ...(noToken !== undefined ? { disabledReason: noToken } : {}) },
    on ? { label: tr("Disable"), icon: "debug-stop", action: "telegram.disable" } : { label: tr("Enable"), icon: "play", action: "telegram.enable", primary: s.hasCredential, ...(noToken !== undefined ? { disabledReason: noToken } : {}) },
    { label: tr("Reconnect"), icon: "debug-restart", action: "telegram.reconnect", ...(noToken !== undefined ? { disabledReason: noToken } : on ? {} : { disabledReason: tr("Turn Telegram on first.") }) },
    { label: tr("Remove token"), icon: "trash", action: "telegram.removeToken", danger: true, ...(noToken !== undefined ? { disabledReason: tr("There is no token to remove.") } : {}) },
  ] });
  blocks.push({ t: "buttons", label: tr("Bot language"), layout: "related", items: (["en", "vi"] as const).map((l): Button => ({ label: l === "vi" ? "Tiếng Việt" : "English", icon: s.language === l ? "check" : "globe", action: "telegram.language.set", target: l, ...(s.language === l ? { primary: true, disabledReason: tr("Current language") } : {}) })) });
  blocks.push({ t: "text", small: true, text: tr("Create a bot and get its token from BotFather in Telegram. The token is kept in the editor's secret storage, sent only to the local gateway, held there in memory, and never written to settings, files or logs.") });
  blocks.push({ t: "buttons", label: tr("Help"), items: [{ label: tr("Open BotFather in Telegram"), icon: "link-external", action: "telegram.openBotFather" } satisfies Button] });
  const form = forms.get("telegram.config");
  if (form) blocks.push({ t: "disclosure", summary: tr("Bot token form"), blocks: [{ t: "form", form }] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ pairing

function requestItem(r: PairingRequest, now: number): Item {
  const status: Badge = r.state === "pending" ? fixed(tr("Waiting for you"), "warn", "bell") : r.state === "approved" ? fixed(tr("Approved"), "ok", "pass") : r.state === "denied" ? fixed(tr("Denied"), "neutral", "circle-slash") : r.state === "expired" ? fixed(tr("Expired"), "neutral", "history") : fixed(tr("Replaced"), "neutral", "circle-slash");
  return {
    id: `request.${r.requestId}`,
    title: displayName(r.identity),
    subtitle: tr("Telegram user ID {0}", shownText(r.identity.userId, 24)),
    status,
    meta: [tr("Requested {0} · expires {1}", ago(now - r.createdAtMs), until(r.expiresAtMs, now))],
    ...(r.state === "pending" ? { actions: [{ label: tr("Review"), icon: "eye", action: "telegram.review" as const, target: r.requestId, primary: true }] } : {}),
  };
}

function pairingTab(st: UiState, eph: TelegramEphemeral): Block[] {
  const s = st.telegram;
  const gap = unavailable(st, st.telegramError, tr("Telegram state"));
  const blocks: Block[] = [];
  if (gap) blocks.push(gap);
  if (!s) return blocks;
  const ready = s.state === "connected" && s.enabled;
  const live = eph.pairing;
  blocks.push({ t: "text", text: tr("Pairing connects one Telegram account to CodeMCP. You create a code here, the person sends it to your bot in a private chat, and then you decide in the editor. Scanning the code or opening the link authorizes nothing by itself: Telegram may ask the person to press Start, and nobody is paired until you press Approve.") });
  if (!s.pairingAllowed) blocks.push({ t: "banner", tone: "warn", icon: "lock", title: tr("New pairing is turned off"), text: tr("No code can be created while it is off."), actions: [{ label: tr("Allow new pairing"), icon: "unlock", action: "telegram.pairing.allow" }] });
  if (live) {
    blocks.push({ t: "heading", level: 2, text: tr("Pairing code") });
    blocks.push({ t: "countdown", label: tr("Expires in"), expiresAtMs: live.expiresAtMs });
    if (isPlainQrSvg(live.qrSvg)) blocks.push({ t: "qr", label: tr("QR code of the pairing link. Scanning it opens your bot in Telegram."), svg: live.qrSvg });
    blocks.push({ t: "copy", label: tr("Pairing code"), text: live.code, concealed: true });
    blocks.push({ t: "copy", label: tr("Pairing link"), text: live.link });
    blocks.push({ t: "buttons", label: tr("Pairing code actions"), layout: "related", items: [
      { label: tr("Open Telegram"), icon: "link-external", action: "telegram.pairing.openTelegram", primary: true },
      { label: tr("Regenerate"), icon: "refresh", action: "telegram.pairing.regenerate" },
      { label: tr("Cancel code"), icon: "close", action: "telegram.pairing.cancel", danger: true },
    ] });
    blocks.push({ t: "text", small: true, text: tr("A new code makes the old one stop working, together with the requests that were waiting on it. The code is shown only on this page and is dropped when you leave it.") });
  } else {
    const why = !ready ? tr("Telegram must be connected first.") : !s.pairingAllowed ? tr("New pairing is turned off.") : undefined;
    blocks.push({ t: "buttons", label: tr("Pairing"), items: [{ label: tr("Generate code"), icon: "add", action: "telegram.pairing.generate", primary: true, ...(why !== undefined ? { disabledReason: why } : {}) }] });
    if (ready && s.pairingAllowed) blocks.push({ t: "text", small: true, text: tr("A code works for five minutes and for one account. It is not stored anywhere readable: if the gateway restarts, create a new one.") });
  }
  blocks.push({ t: "heading", level: 2, text: tr("Requests") });
  const pending = st.telegramPending ?? [];
  blocks.push({ t: "list", label: tr("Pairing requests"), items: pending.map((r) => requestItem(r, st.now)), empty: { title: tr("No request is waiting"), text: tr("When someone sends a valid code to your bot, the request appears here and a review page opens in one CodeMCP window.") } });
  blocks.push({ t: "text", small: true, text: oneAccountNote() });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ accounts

function capabilityRows(a: AccountView, features: FeatureView[]): GridRow[] {
  return features.map((f): GridRow => {
    const effective = a.capabilities[f.id] === true;
    const override = a.overrides[f.id];
    const src = override === undefined ? tr("Role default") : tr("Set for this account");
    const cells = [
      { text: capabilityLabel(f.id), strong: true },
      !f.supported ? { text: tr("Unavailable"), icon: "circle-slash", tone: "neutral" as const } : effective ? { text: tr("Allowed"), icon: "pass", tone: "ok" as const } : { text: tr("Not allowed"), icon: "circle-outline", tone: "neutral" as const },
      { text: !f.supported ? plain(reasonLabel(f.id, f.unsupportedReason, tr("Not supported yet.")), 120) : !f.enabled ? tr("{0} · the feature is off in Features", src) : src },
    ];
    if (!f.supported) return { id: `cap.${a.userId}.${f.id}`, cells };
    return { id: `cap.${a.userId}.${f.id}`, cells, actions: [{ label: effective ? tr("Deny") : tr("Allow"), icon: effective ? "circle-slash" : "check", action: "telegram.account.toggleCapability", target: `${a.userId}:${f.id}` }] };
  });
}

function accountBlocks(a: AccountView, st: UiState): Block[] {
  const enabled = a.status === "paired";
  const roleButtons: Button[] = (["owner", "operator", "viewer"] as const).map((r) => ({ label: roleLabel(r), icon: r === a.role ? "check" : "person", action: "telegram.account.setRole" as const, target: `${a.userId}:${r}`, ...(r === a.role ? { primary: true, disabledReason: tr("Current role") } : {}) }));
  const item: Item = {
    id: `account.${a.userId}`,
    title: displayName(a),
    subtitle: tr("Telegram user ID {0}", shownText(a.userId, 24)),
    status: enabled ? fixed(tr("Paired"), "ok", "pass") : fixed(tr("Disabled"), "neutral", "circle-slash"),
    meta: [tr("Role: {0}", roleLabel(a.role)), tr("Paired {0}", ago(st.now - a.pairedAtMs)), a.lastSeenAtMs !== undefined ? tr("Last message {0}", ago(st.now - a.lastSeenAtMs)) : tr("No message yet")],
    actions: [
      { label: enabled ? tr("Disable") : tr("Enable"), icon: enabled ? "debug-pause" : "play", action: "telegram.account.toggleEnabled", target: a.userId },
      { label: tr("Revoke"), icon: "trash", action: "telegram.account.revoke", target: a.userId, danger: true },
    ],
  };
  const features = st.telegramFeatures?.features;
  return [
    { t: "list", label: tr("Account {0}", shownText(a.userId, 24)), items: [item] },
    { t: "buttons", label: tr("Role of {0}", displayName(a)), layout: "related", items: roleButtons },
    { t: "disclosure", summary: tr("What {0} may do", displayName(a)), blocks: features
      ? [{ t: "grid", label: tr("Capabilities of {0}", displayName(a)), head: [tr("Capability"), tr("Now"), tr("Why")], rows: capabilityRows(a, features), compact: true }]
      : [{ t: "text", small: true, text: st.telegramFeaturesError !== undefined ? plain(st.telegramFeaturesError, 160) : tr("Loading the capability list…") }] },
  ];
}

function accountsTab(st: UiState): Block[] {
  const gap = unavailable(st, st.telegramAccountsError, tr("Telegram accounts"));
  if (gap) return [gap];
  const accounts = st.telegramAccounts;
  if (!accounts) return [{ t: "banner", tone: "neutral", icon: "loading", title: tr("Checking accounts…"), text: tr("The gateway has not reported the accounts yet.") }];
  const blocks: Block[] = [{ t: "text", small: true, text: oneAccountNote() }];
  blocks.push({ t: "terms", items: (["owner", "operator", "viewer"] as const).map((r) => ({ term: roleLabel(r), text: ROLE_HELP[r]() })) });
  blocks.push({ t: "text", small: true, text: tr("A role is a ceiling, not a grant: each capability still needs its feature turned on, and an account setting can only allow what the role permits. Revoking or disabling an account takes effect at once, also for messages that were queued.") });
  if (accounts.length === 0) blocks.push({ t: "list", label: tr("Accounts"), items: [], empty: { title: tr("No account is paired"), text: tr("Create a code on the Pairing page to pair your first account.") } });
  for (const a of accounts) blocks.push(...accountBlocks(a, st));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ features

function featureRows(list: FeatureView[], roles: Record<Role, string[]>): GridRow[] {
  return list.map((f): GridRow => {
    const allowed = (["owner", "operator", "viewer"] as const).filter((r) => roles[r].includes(f.id)).map(roleLabel);
    const cells = [
      { text: capabilityLabel(f.id), strong: true },
      { text: f.command !== undefined ? plain(f.command, 40) : tr("none") },
      { text: RISK_WORDS[f.risk](), tone: f.risk === "safe" ? "neutral" as const : "warn" as const },
      !f.supported ? { text: tr("Unavailable"), icon: "circle-slash", tone: "neutral" as const } : f.enabled ? { text: tr("On"), icon: "pass", tone: "ok" as const } : { text: tr("Off"), icon: "circle-outline", tone: "neutral" as const },
      { text: !f.supported ? plain(reasonLabel(f.id, f.unsupportedReason, tr("Not supported yet.")), 160) : allowed.length > 0 ? tr("Roles: {0}", allowed.join(", ")) : tr("No role may use it yet") },
    ];
    if (!f.supported) return { id: `feature.${f.id}`, cells };
    return { id: `feature.${f.id}`, cells, actions: [{ label: f.enabled ? tr("Turn off") : tr("Turn on"), icon: f.enabled ? "debug-stop" : "play", action: "telegram.feature.toggle", target: f.id }] };
  });
}

function featuresTab(st: UiState): Block[] {
  const blocks: Block[] = [];
  const s = st.telegram;
  if (s) {
    blocks.push({ t: "facts", items: [
      { k: tr("Telegram"), v: s.enabled ? tr("On") : tr("Off") },
      { k: tr("New pairing"), v: s.pairingAllowed ? tr("Allowed") : tr("Turned off") },
      { k: tr("Chats"), v: tr("Private chats with your bot only") },
    ] });
    blocks.push({ t: "buttons", label: tr("Telegram switches"), layout: "related", items: [
      s.enabled ? { label: tr("Turn Telegram off"), icon: "debug-stop", action: "telegram.disable" } : { label: tr("Turn Telegram on"), icon: "play", action: "telegram.enable", ...(!s.hasCredential ? { disabledReason: tr("Add the bot token first.") } : {}) },
      s.pairingAllowed ? { label: tr("Stop new pairing"), icon: "lock", action: "telegram.pairing.disallow" } : { label: tr("Allow new pairing"), icon: "unlock", action: "telegram.pairing.allow" },
    ] });
  }
  blocks.push({ t: "text", small: true, text: tr("CodeMCP only talks in private chats with your bot. Group chats are not supported and there is no switch for them.") });
  const gap = unavailable(st, st.telegramFeaturesError, tr("Telegram features"));
  if (gap) { blocks.push(gap); return blocks; }
  const f = st.telegramFeatures;
  if (!f) { blocks.push({ t: "banner", tone: "neutral", icon: "loading", title: tr("Checking features…"), text: tr("The gateway has not reported the features yet.") }); return blocks; }
  blocks.push({ t: "text", small: true, text: tr("A feature must be on here AND allowed for the account and its role. Turning on a sensitive feature, or one that acts on this machine, asks you to confirm in the editor. A feature that is not available yet is listed with the reason and cannot be switched.") });
  for (const group of ["basic", "monitoring", "remote", "future"] as const) {
    const list = f.features.filter((x) => x.group === group);
    if (list.length === 0) continue;
    blocks.push({ t: "disclosure", open: group !== "future", summary: GROUP_WORDS[group](), blocks: [{ t: "grid", label: GROUP_WORDS[group](), head: [tr("Feature"), tr("Command"), tr("Risk"), tr("State"), tr("Details")], rows: featureRows(list, f.roles), compact: true }] });
  }
  return blocks;
}

// ------------------------------------------------------------------------------------------------ notifications

function eventRows(accountId: string, st: UiState, events: Record<string, boolean>): GridRow[] {
  return (st.telegramNotifications?.catalog ?? []).map((c): GridRow => {
    const on = events[c.id] === true;
    const cells = [
      { text: eventLabel(c.id), strong: true },
      !c.supported ? { text: tr("Unavailable"), icon: "circle-slash", tone: "neutral" as const } : on ? { text: tr("On"), icon: "pass", tone: "ok" as const } : { text: tr("Off"), icon: "circle-outline", tone: "neutral" as const },
      { text: !c.supported ? plain(reasonLabel(c.id, c.unsupportedReason, tr("No source for this yet.")), 160) : c.security ? tr("Security notice") : "" },
    ];
    if (!c.supported) return { id: `event.${accountId}.${c.id}`, cells };
    return { id: `event.${accountId}.${c.id}`, cells, actions: [{ label: on ? tr("Turn off") : tr("Turn on"), icon: on ? "bell-slash" : "bell", action: "telegram.notify.toggleEvent", target: `${accountId}:${c.id}` }] };
  });
}

function notificationsTab(st: UiState): Block[] {
  const gap = unavailable(st, st.telegramNotificationsError, tr("Telegram notifications"));
  if (gap) return [gap];
  const n = st.telegramNotifications;
  if (!n) return [{ t: "banner", tone: "neutral", icon: "loading", title: tr("Checking notifications…"), text: tr("The gateway has not reported the notification settings yet.") }];
  const s = st.telegram;
  const blocks: Block[] = [
    { t: "text", text: tr("Notifications are short messages from your bot about CodeMCP. They carry names and states only: never file contents, command arguments, logs, approval details or the pairing code.") },
    { t: "buttons", label: tr("Notifications"), items: [n.enabled ? { label: tr("Turn notifications off"), icon: "bell-slash", action: "telegram.notify.toggleGlobal" } : { label: tr("Turn notifications on"), icon: "bell", action: "telegram.notify.toggleGlobal", primary: true }] },
  ];
  if (s) blocks.push({ t: "facts", items: [{ k: tr("Queue"), v: tr("{0} waiting · {1} accepted by Telegram · {2} failed · {3} unknown", s.queue.depth, s.queue.sent, s.queue.failed, s.queue.unknown) }, { k: tr("Delivery"), v: tr("\"Accepted by Telegram\" means the Telegram API accepted the message. Telegram does not report whether it was delivered or read.") }] });
  const accounts = st.telegramAccounts ?? [];
  if (n.accounts.length === 0) blocks.push({ t: "list", label: tr("Notification settings"), items: [], empty: { title: tr("No account to notify"), text: tr("Pair an account first; notification settings are kept per account.") } });
  for (const entry of n.accounts) {
    const acc = accounts.find((a) => a.userId === entry.userId);
    const who = acc ? displayName(acc) : tr("Telegram user ID {0}", shownText(entry.userId, 24));
    const p = entry.prefs;
    const q = p.quietHours;
    const off = new Date(st.now).getTimezoneOffset();
    blocks.push({ t: "heading", level: 3, text: who });
    blocks.push({ t: "buttons", label: tr("Detail level of {0}", who), layout: "related", items: (["minimal", "standard", "detailed"] as const).map((l): Button => ({ label: LEVEL_WORDS[l](), icon: l === p.level ? "check" : "circle-outline", action: "telegram.notify.setLevel", target: `${entry.userId}:${l}`, ...(l === p.level ? { primary: true, disabledReason: tr("Current level") } : {}) })) });
    blocks.push({ t: "text", small: true, text: LEVEL_HELP[p.level]() });
    blocks.push({ t: "buttons", label: tr("Delivery of {0}", who), layout: "related", items: (["immediate", "batched", "muted"] as const).map((m): Button => ({ label: MODE_WORDS[m](), icon: m === p.mode ? "check" : "circle-outline", action: "telegram.notify.setMode", target: `${entry.userId}:${m}`, ...(m === p.mode ? { primary: true, disabledReason: tr("Current mode") } : {}) })) });
    blocks.push({ t: "buttons", label: tr("Quiet hours of {0}", who), layout: "related", items: [{ label: q !== null && q.enabled ? tr("Quiet hours {0}–{1}: change", clockText(utcToLocalMin(q.startMin, off)), clockText(utcToLocalMin(q.endMin, off))) : tr("Set quiet hours"), icon: "clock", action: "telegram.notify.quietHours", target: entry.userId }] });
    blocks.push({ t: "text", small: true, text: tr("Quiet hours use this computer's local time. The gateway keeps them in UTC, so a daylight-saving change shifts them by an hour until you set them again.") });
    blocks.push({ t: "disclosure", summary: tr("Events for {0}", who), blocks: [{ t: "grid", label: tr("Events for {0}", who), head: [tr("Event"), tr("State"), tr("Details")], rows: eventRows(entry.userId, st, p.events), compact: true }] });
  }
  return blocks;
}

// ------------------------------------------------------------------------------------------------ activity

function activityRow(e: ActivityEntry, st: UiState): (string | Cell)[] {
  const accounts = st.telegramAccounts ?? [];
  const who = e.userId !== undefined ? accounts.find((a) => a.userId === e.userId) : undefined;
  const r = activityResult(e.result);
  const account = e.userId === undefined ? "" : who ? tr("{0} (ID {1})", displayName(who), shownText(e.userId, 24)) : tr("Telegram user ID {0}", shownText(e.userId, 24));
  return [ago(st.now - e.atMs), activityTypeLabel(e.type), { text: r.label, tone: r.tone, icon: r.icon }, account, plain(shownText(e.summary, 200), 200)];
}

/** The activity types present on the page that was loaded: the only values the type filter accepts besides `all`. */
export function activityTypes(st: UiState): string[] {
  return [...new Set((st.telegramActivity?.entries ?? []).map((e) => e.type))].sort();
}

function activityTab(st: UiState, type: string): Block[] {
  const gap = unavailable(st, st.telegramActivityError, tr("Telegram activity"));
  if (gap) return [gap];
  const page = st.telegramActivity;
  if (!page) return [{ t: "banner", tone: "neutral", icon: "loading", title: tr("Checking activity…"), text: tr("The gateway has not reported the activity yet.") }];
  const types = activityTypes(st);
  const shown = type === "all" ? page.entries : page.entries.filter((e) => e.type === type);
  const blocks: Block[] = [
    { t: "text", small: true, text: tr("Pairing decisions, account changes, command outcomes and notifications. \"Accepted by the Telegram API\" means Telegram took the message; CodeMCP cannot know whether it was delivered or read. Nothing here holds message text, tokens or codes.") },
    { t: "filters", label: tr("Filter by type"), items: [{ label: tr("All"), action: "ui.telegram.activityFilter" as const, target: "all", active: type === "all" }, ...types.map((t) => ({ label: activityTypeLabel(t), action: "ui.telegram.activityFilter" as const, target: t.replace(/[^A-Za-z0-9._:-]/g, "_"), active: t === type }))] },
    shown.length > 0
      ? { t: "table", label: tr("Telegram activity"), head: [tr("Time"), tr("Type"), tr("Result"), tr("Account"), tr("What happened")], rows: shown.map((e) => activityRow(e, st)) }
      : { t: "banner", tone: "neutral", icon: "info", title: tr("No activity"), text: type === "all" ? tr("Nothing has happened with Telegram yet.") : tr("Nothing of this type on this page.") },
  ];
  const nav: Button[] = [
    ...(page.before !== undefined ? [{ label: tr("Newest"), icon: "arrow-up", action: "ui.telegram.activityPage" as const, target: "newest" }] : []),
    ...(page.nextBefore !== undefined ? [{ label: tr("Older"), icon: "arrow-down", action: "ui.telegram.activityPage" as const, target: "older" }] : []),
  ];
  if (nav.length > 0) blocks.push({ t: "buttons", label: tr("Activity pages"), layout: "related", items: nav });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ the page

export function telegramBlocks(st: UiState, tab: TelegramTab, forms: Forms, eph: TelegramEphemeral, activityType: string): Block[] {
  const blocks: Block[] = [tabs(tab, st)];
  switch (tab) {
    case "overview": blocks.push(...overviewTab(st, forms)); break;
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
  return activityTypes(st).find((t) => t.replace(/[^A-Za-z0-9._:-]/g, "_") === target);
}
