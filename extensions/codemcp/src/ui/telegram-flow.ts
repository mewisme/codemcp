// What happens when the owner changes the Telegram integration from the Control Center, the sidebar or the Command Palette.
// Free of `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never a modal), the gateway
// is called only after an explicit choice, dismissing does nothing, anything risky is confirmed in the editor first, and no
// message claims more than the gateway reported. A page may name only an account, request, feature, event, role, level or mode
// that the gateway listed; the target is checked against the facts again here, so a stale or forged one reaches nothing. The bot
// token, the pairing code and decision tokens are never read, shown or logged by these functions.
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "./models.js";
import type { Choice } from "./operations-flow.js";
import { checkSecret } from "./forms/registry.js";
import type { Topic } from "./presentation/store.js";
import type { TelegramCredential } from "./telegram-credential.js";
import type { PairingFeed } from "./telegram-pairing.js";
import type { TelegramReview } from "./telegram-review.js";
import {
  BOTFATHER_URL, CAPABILITY_ID, clockText, displayName, localToUtcMin, utcToLocalMin, isAllowedExternal, isBotLanguage, isLevel, isMode, isRole, shownText, telegramError, USER_ID,
  type AccountView, type FeatureView, type NotifyLevel, type NotifyMode, type PairingView, type Role, type TelegramClient,
} from "./telegram.js";
import { roleLabel, telegramBadge, capabilityLabel, eventLabel, reasonLabel } from "./presentation/telegram-page.js";
import { tr } from "../i18n.js";

export interface TelegramFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A Quick Pick yes/no with Cancel as the default. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** An Input Box; `undefined` when dismissed. `password` hides what is typed. */
  input(opts: { title: string; prompt: string; password?: boolean; value?: string; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  /** Opens a URL in the system browser. Only called with an address that passed `isAllowedExternal`. */
  openExternal(url: string): Promise<boolean>;
}

export interface TelegramFlowDeps {
  client: TelegramClient;
  credential: Pick<TelegramCredential, "set" | "remove" | "sync" | "configured">;
  pairing: Pick<PairingFeed, "set" | "current">;
  review: Pick<TelegramReview, "reviewRequest">;
  ui: TelegramFlowUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches Telegram topics so a decision is made on current facts. */
  refresh(topics?: readonly Topic[]): Promise<void>;
  /** Brings the Pairing section to the front (the live code is shown only there). */
  showPairing(): void;
  now(): number;
}

const ALL: readonly Topic[] = ["telegram", "telegramAccounts", "telegramFeatures", "telegramNotifications"];

/** `userId:thing` as a page target; the id half must be a Telegram user id. */
function pairOf(target: string): [string, string] {
  const i = target.indexOf(":");
  const id = i > 0 ? target.slice(0, i) : "";
  if (!USER_ID.test(id)) throw new ProtocolError("InvalidRequest", "that is not a Telegram account");
  return [id, target.slice(i + 1)];
}

async function accountOf(d: TelegramFlowDeps, userId: string): Promise<AccountView> {
  if (!USER_ID.test(userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram account");
  await d.refresh(["telegramAccounts"]);
  const a = d.state().telegramAccounts?.find((x) => x.userId === userId);
  if (!a) throw new Error(tr("That Telegram account is no longer paired."));
  return a;
}

async function featureOf(d: TelegramFlowDeps, id: string): Promise<FeatureView> {
  if (!CAPABILITY_ID.test(id)) throw new ProtocolError("InvalidRequest", "that is not a feature");
  await d.refresh(["telegramFeatures"]);
  const f = d.state().telegramFeatures?.features.find((x) => x.id === id);
  if (!f) throw new Error(tr("The gateway does not list that feature."));
  if (!f.supported) throw new Error(f.unsupportedReason !== undefined ? tr("That feature is not available: {0}", shownText(reasonLabel(f.id, f.unsupportedReason, f.unsupportedReason), 160)) : tr("That feature is not available yet."));
  return f;
}

const risky = (f: FeatureView): boolean => f.risk !== "safe";

// ------------------------------------------------------------------------------------------------ token and connection

/** Asks for the token in a hidden Input Box, stores it in secret storage and sends it to the gateway. */
export async function configureToken(d: TelegramFlowDeps): Promise<void> {
  const token = await d.ui.input({
    title: tr("CodeMCP: Telegram bot token"),
    prompt: tr("The token BotFather gave you. It is kept in the editor's secret storage and sent only to the local CodeMCP gateway; it is never shown again."),
    password: true,
    validate: (v) => (v.trim() === "" ? undefined : checkSecret("telegram.botToken", v.trim())),
  });
  if (token === undefined || token.trim() === "") return;
  const status = await d.credential.set(token);
  await d.refresh(["telegram"]);
  if (status === undefined) { d.ui.info(tr("The token was stored. It is sent to the gateway as soon as it is attached.")); return; }
  const b = telegramBadge(status);
  if (status.state === "auth_failed") d.ui.warn(tr("Telegram rejected that token. Check it with BotFather and try again."));
  else if (!status.enabled) d.ui.info(tr("The token was stored. Telegram is {0}: turn it on when you are ready.", b.label.toLowerCase()));
  else d.ui.info(tr("The token was stored. Telegram is {0}.", b.label.toLowerCase()));
}

export async function removeToken(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.confirm(tr("Remove the Telegram bot token?"), tr("CodeMCP stops talking to Telegram until you add a token again. Paired accounts are kept, but nothing is sent or received."), tr("Remove token")))) return;
  await d.credential.remove();
  await d.refresh(["telegram"]);
  d.ui.info(tr("The Telegram bot token was removed from the editor and the gateway."));
}

export async function testConnection(d: TelegramFlowDeps): Promise<void> {
  await d.refresh(["telegram"]);
  const s = d.state().telegram;
  if (s?.hasCredential !== true) { d.ui.warn(tr("Add the bot token before testing the connection.")); return; }
  const r = await d.client.test();
  await d.refresh(["telegram"]);
  if (r.ok) d.ui.info(r.bot ? tr("Telegram answered: the bot is @{0}.", shownText(r.bot.username, 64)) : tr("Telegram answered."));
  else d.ui.warn(tr("The connection test failed. {0}", r.reason !== undefined ? shownText(r.reason, 200) : ""));
  if (r.webhookActive) d.ui.warn(tr("This bot has a webhook set, so Telegram does not deliver its messages to CodeMCP. Remove the webhook in the Control Center to fix that."));
}

export async function setEnabled(d: TelegramFlowDeps, enabled: boolean): Promise<void> {
  if (enabled) {
    await d.refresh(["telegram"]);
    if (d.state().telegram?.hasCredential !== true) { d.ui.warn(tr("Add the bot token before turning Telegram on.")); return; }
  }
  await d.client.configure({ enabled });
  await d.refresh(["telegram"]);
  d.ui.info(enabled ? tr("Telegram is on. CodeMCP now checks Telegram for private messages to your bot.") : tr("Telegram is off. CodeMCP does not contact Telegram.")); 
}

/** Sends the stored token to the gateway again and shows what the gateway says. */
export async function reconnect(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.credential.configured())) { d.ui.warn(tr("Add the bot token first.")); return; }
  const status = await d.credential.sync(true);
  await d.refresh(["telegram"]);
  if (status === undefined) { d.ui.warn(tr("The gateway is not attached, so nothing was sent. The token is sent when it is.")); return; }
  d.ui.info(tr("Telegram is {0}.", telegramBadge(status).label.toLowerCase()));
}

export async function removeWebhook(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.confirm(tr("Remove this bot's webhook?"), tr("Telegram will stop sending this bot's messages to the webhook address. That includes any other program that relies on it. CodeMCP asks Telegram for messages instead. Nothing else about the bot changes."), tr("Remove webhook")))) return;
  await d.client.deleteWebhook();
  await d.refresh(["telegram"]);
  d.ui.info(tr("The webhook was removed."));
}

export async function openBotFather(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.openExternal(BOTFATHER_URL))) d.ui.warn(tr("Could not open Telegram. Search for @BotFather in Telegram."));
}

export async function setPairingAllowed(d: TelegramFlowDeps, allowed: boolean): Promise<void> {
  await d.client.configure({ pairingAllowed: allowed });
  await d.refresh(["telegram"]);
  d.ui.info(allowed ? tr("New pairing is allowed. Create a code on the Pairing page.") : tr("New pairing is turned off. Codes that were already created stop working."));
}

export async function setLanguage(d: TelegramFlowDeps, target: string): Promise<void> {
  if (!isBotLanguage(target)) throw new ProtocolError("InvalidRequest", "that is not a bot language");
  await d.client.configure({ language: target });
  await d.refresh(["telegram"]);
  d.ui.info(target === "vi" ? tr("The bot now speaks Vietnamese.") : tr("The bot now speaks English."));
}

// ------------------------------------------------------------------------------------------------ pairing

async function ready(d: TelegramFlowDeps): Promise<boolean> {
  await d.refresh(["telegram"]);
  const s = d.state().telegram;
  if (s === undefined || s.state !== "connected" || !s.enabled) { d.ui.warn(tr("Telegram must be connected before a pairing code can be created.")); return false; }
  if (!s.pairingAllowed) { d.ui.warn(tr("New pairing is turned off. Allow it first.")); return false; }
  return true;
}

async function shown(d: TelegramFlowDeps, view: PairingView): Promise<void> {
  d.showPairing();
  d.pairing.set(view);
  await d.refresh(["telegram"]);
}

export async function generateCode(d: TelegramFlowDeps): Promise<void> {
  if (!(await ready(d))) return;
  await shown(d, await d.client.pairingCreate());
}

/** Replaces the live code. Anyone waiting on the old one loses their request, so that is said first when someone is waiting. */
export async function regenerateCode(d: TelegramFlowDeps): Promise<void> {
  if (!(await ready(d))) return;
  const waiting = d.state().telegram?.counts.pending ?? 0;
  if (waiting > 0 && !(await d.ui.confirm(tr("Create a new pairing code?"), waiting === 1 ? tr("1 pairing request is waiting for you. A new code cancels it, and that person must ask again with the new code.") : tr("{0} pairing requests are waiting for you. A new code cancels them, and those people must ask again with the new code.", waiting), tr("Create new code")))) return;
  await shown(d, await d.client.pairingRegenerate());
}

export async function cancelCode(d: TelegramFlowDeps): Promise<void> {
  await d.client.pairingCancel();
  d.pairing.set(undefined);
  await d.refresh(["telegram"]);
  d.ui.info(tr("The pairing code was cancelled."));
}

export async function openTelegram(d: TelegramFlowDeps): Promise<void> {
  const view = d.pairing.current() ?? (await d.client.pairingCurrent());
  if (view === null || view === undefined) { d.ui.warn(tr("There is no live pairing code. Create one first.")); return; }
  if (!isAllowedExternal(view.link)) throw new Error(tr("The gateway sent a link this editor will not open."));
  if (!(await d.ui.openExternal(view.link))) d.ui.warn(tr("Could not open Telegram. Copy the link and open it yourself."));
}

export async function reviewRequest(d: TelegramFlowDeps, requestId: string): Promise<void> {
  await d.refresh(["telegram"]);
  const known = d.state().telegramPending?.some((r) => r.requestId === requestId && r.state === "pending") === true;
  if (!known) { d.ui.warn(tr("That pairing request is no longer waiting.")); return; }
  await d.review.reviewRequest(requestId);
}

// ------------------------------------------------------------------------------------------------ accounts

export async function setRole(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, roleText] = pairOf(target);
  if (!isRole(roleText)) throw new ProtocolError("InvalidRequest", "that is not a role");
  const role: Role = roleText;
  const a = await accountOf(d, userId);
  if (a.role === role) { d.ui.info(tr("{0} already has the {1} role.", displayName(a), roleLabel(role))); return; }
  const raises = role === "owner" || (role === "operator" && a.role === "viewer");
  if (raises && !(await d.ui.confirm(tr("Give {0} the {1} role?", displayName(a), roleLabel(role)), tr("A role is a ceiling: it allows more capabilities, but each one still needs its feature turned on. Telegram can never change settings."), tr("Change role")))) return;
  await d.client.accountsUpdate(userId, { role });
  await d.refresh(ALL);
  d.ui.info(tr("{0} is now {1}.", displayName(a), roleLabel(role)));
}

export async function toggleEnabled(d: TelegramFlowDeps, userId: string): Promise<void> {
  const a = await accountOf(d, userId);
  const disable = a.status === "paired";
  await d.client.accountsDisable(userId, disable);
  await d.refresh(ALL);
  d.ui.info(disable ? tr("{0} is disabled: nothing is answered or sent to them.", displayName(a)) : tr("{0} is enabled again.", displayName(a)));
}

export async function revokeAccount(d: TelegramFlowDeps, userId: string): Promise<void> {
  const a = await accountOf(d, userId);
  if (!(await d.ui.confirm(tr("Revoke {0}?", displayName(a)), tr("Telegram user ID {0} is unpaired now: queued messages are dropped and nothing is sent to them. They can ask to pair again with a new code.", shownText(a.userId, 24)), tr("Revoke account")))) return;
  await d.client.accountsRevoke(userId);
  await d.refresh(ALL);
  d.ui.info(tr("{0} was revoked.", displayName(a)));
}

export async function toggleCapability(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, capability] = pairOf(target);
  const f = await featureOf(d, capability);
  const a = await accountOf(d, userId);
  const allow = a.capabilities[capability] !== true;
  if (allow && risky(f) && !(await d.ui.confirm(tr("Allow {0} for {1}?", capabilityLabel(f.id), displayName(a)), f.risk === "effectful" ? tr("This lets that account act on this machine from Telegram, within the limits of the feature and the role.") : tr("This lets that account see sensitive information from CodeMCP in Telegram."), tr("Allow")))) return;
  const after = await d.client.accountsUpdate(userId, { overrides: { [capability]: allow } });
  await d.refresh(["telegramAccounts"]);
  if (after.capabilities[capability] !== allow) d.ui.warn(allow ? tr("That is saved for the account, but it has no effect yet: the feature is off or the role does not allow it.") : tr("That is saved for the account, but it is still allowed through another setting."));
  else d.ui.info(allow ? tr("{0} may now use {1}.", displayName(a), capabilityLabel(f.id)) : tr("{0} may no longer use {1}.", displayName(a), capabilityLabel(f.id)));
}

// ------------------------------------------------------------------------------------------------ features

export async function toggleFeature(d: TelegramFlowDeps, id: string): Promise<void> {
  const f = await featureOf(d, id);
  const enable = !f.enabled;
  if (enable && risky(f) && !(await d.ui.confirm(tr("Turn on {0}?", capabilityLabel(f.id)), f.risk === "effectful" ? tr("This feature acts on this machine when a paired account uses it. It still needs the account and its role to allow it, and it is checked again right before it runs.") : tr("This feature shows sensitive information from CodeMCP to the accounts you allow it for."), tr("Turn on")))) return;
  await d.client.featuresSet(f.id, enable, risky(f));
  await d.refresh(["telegramFeatures", "telegramAccounts"]);
  d.ui.info(enable ? tr("{0} is on.", capabilityLabel(f.id)) : tr("{0} is off.", capabilityLabel(f.id)));
}

// ------------------------------------------------------------------------------------------------ notifications

export async function toggleNotifications(d: TelegramFlowDeps): Promise<void> {
  await d.refresh(["telegramNotifications"]);
  const n = d.state().telegramNotifications;
  if (!n) throw new Error(tr("The gateway has not reported the notification settings yet."));
  await d.client.notificationsSet({ enabled: !n.enabled });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(!n.enabled ? tr("Telegram notifications are on.") : tr("Telegram notifications are off."));
}

export async function toggleEvent(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, event] = pairOf(target);
  await d.refresh(["telegramNotifications"]);
  const n = d.state().telegramNotifications;
  const entry = n?.accounts.find((a) => a.userId === userId);
  const c = n?.catalog.find((x) => x.id === event);
  if (!entry || !c) throw new Error(tr("That notification is no longer listed."));
  if (!c.supported) throw new Error(tr("That notification has no source yet."));
  const on = entry.prefs.events[event] !== true;
  await d.client.notificationsSet({ userId, events: { [event]: on } });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(on ? tr("You will get “{0}” notifications.", eventLabel(event)) : tr("“{0}” notifications are off.", eventLabel(event)));
}

async function setPref(d: TelegramFlowDeps, userId: string, patch: { level?: NotifyLevel; mode?: NotifyMode }): Promise<void> {
  await d.refresh(["telegramNotifications"]);
  if (d.state().telegramNotifications?.accounts.some((a) => a.userId === userId) !== true) throw new Error(tr("That account has no notification settings."));
  await d.client.notificationsSet({ userId, ...patch });
  await d.refresh(["telegramNotifications"]);
}

export async function setLevel(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, level] = pairOf(target);
  if (!isLevel(level)) throw new ProtocolError("InvalidRequest", "that is not a detail level");
  await setPref(d, userId, { level });
  d.ui.info(tr("The detail level was changed."));
}

export async function setMode(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, mode] = pairOf(target);
  if (!isMode(mode)) throw new ProtocolError("InvalidRequest", "that is not a delivery mode");
  await setPref(d, userId, { mode });
  d.ui.info(tr("The delivery mode was changed."));
}

const MINUTE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
/** "22:00-07:00" as minutes since midnight, or `off`. `undefined` when it is neither. */
export function parseQuietHours(text: string): { startMin: number; endMin: number } | "off" | undefined {
  const t = text.trim().toLowerCase();
  if (t === "off" || t === "") return "off";
  const parts = t.split(/\s*[-–]\s*/);
  if (parts.length !== 2) return undefined;
  const [a, b] = parts.map((p) => MINUTE.exec(p ?? ""));
  if (!a || !b) return undefined;
  const startMin = Number(a[1]) * 60 + Number(a[2]);
  const endMin = Number(b[1]) * 60 + Number(b[2]);
  return startMin === endMin ? undefined : { startMin, endMin };
}

export async function setQuietHours(d: TelegramFlowDeps, userId: string): Promise<void> {
  if (!USER_ID.test(userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram account");
  await d.refresh(["telegramNotifications"]);
  const entry = d.state().telegramNotifications?.accounts.find((a) => a.userId === userId);
  if (!entry) throw new Error(tr("That account has no notification settings."));
  const cur = entry.prefs.quietHours;
  const off = new Date(d.now()).getTimezoneOffset();
  const text = await d.ui.input({
    title: tr("CodeMCP: Telegram quiet hours"),
    prompt: tr("Hours when notifications are held back, as start-end in 24-hour time (for example 22:00-07:00), or off. The time is this computer's local time; the gateway keeps it in UTC, so a daylight-saving change shifts it by an hour."),
    value: cur !== null && cur.enabled ? `${clockText(utcToLocalMin(cur.startMin, off))}-${clockText(utcToLocalMin(cur.endMin, off))}` : "",
    validate: (v) => (parseQuietHours(v) === undefined ? tr("Use start-end like 22:00-07:00, or off.") : undefined),
  });
  if (text === undefined) return;
  const parsed = parseQuietHours(text);
  if (parsed === undefined) return;
  await d.client.notificationsSet({ userId, quietHours: parsed === "off" ? { enabled: false, startMin: cur?.startMin ?? 0, endMin: cur?.endMin ?? 0 } : { enabled: true, startMin: localToUtcMin(parsed.startMin, off), endMin: localToUtcMin(parsed.endMin, off) } });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(parsed === "off" ? tr("Quiet hours are off.") : tr("Quiet hours are set."));
}

/** The text of a failed command, safe to show. */
export const failureText = (e: unknown): string => telegramError(e);
