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
import { t } from "../i18n.js";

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
  if (!a) throw new Error(t("ui.telegram_flow.that_telegram_account_is_no_longer"));
  return a;
}

async function featureOf(d: TelegramFlowDeps, id: string): Promise<FeatureView> {
  if (!CAPABILITY_ID.test(id)) throw new ProtocolError("InvalidRequest", "that is not a feature");
  await d.refresh(["telegramFeatures"]);
  const f = d.state().telegramFeatures?.features.find((x) => x.id === id);
  if (!f) throw new Error(t("ui.telegram_flow.the_gateway_does_not_list_that"));
  if (!f.supported) throw new Error(f.unsupportedReason !== undefined ? t("ui.telegram_flow.that_feature_is_not_available", { available: shownText(reasonLabel(f.id, f.unsupportedReason, f.unsupportedReason), 160) }) : t("ui.telegram_flow.that_feature_is_not_available_yet"));
  return f;
}

const risky = (f: FeatureView): boolean => f.risk !== "safe";

// ------------------------------------------------------------------------------------------------ token and connection

/** Asks for the token in a hidden Input Box, stores it in secret storage and sends it to the gateway. */
export async function configureToken(d: TelegramFlowDeps): Promise<void> {
  const token = await d.ui.input({
    title: t("ui.telegram_flow.codemcp_telegram_bot_token"),
    prompt: t("ui.telegram_flow.the_token_botfather_gave_you_it"),
    password: true,
    validate: (v) => (v.trim() === "" ? undefined : checkSecret("telegram.botToken", v.trim())),
  });
  if (token === undefined || token.trim() === "") return;
  const status = await d.credential.set(token);
  await d.refresh(["telegram"]);
  if (status === undefined) { d.ui.info(t("ui.telegram_flow.the_token_was_stored_it_is")); return; }
  const b = telegramBadge(status);
  if (status.state === "auth_failed") d.ui.warn(t("ui.telegram_flow.telegram_rejected_that_token_check_it"));
  else if (!status.enabled) d.ui.info(t("ui.telegram_flow.the_token_was_stored_telegram_is", { value: b.label.toLowerCase() }));
  else d.ui.info(t("ui.telegram_flow.the_token_was_stored_telegram_is_2", { value: b.label.toLowerCase() }));
}

export async function removeToken(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.confirm(t("ui.telegram_flow.remove_the_telegram_bot_token"), t("ui.telegram_flow.codemcp_stops_talking_to_telegram_until"), t("common.remove_token")))) return;
  await d.credential.remove();
  await d.refresh(["telegram"]);
  d.ui.info(t("ui.telegram_flow.the_telegram_bot_token_was_removed"));
}

export async function testConnection(d: TelegramFlowDeps): Promise<void> {
  await d.refresh(["telegram"]);
  const s = d.state().telegram;
  if (s?.hasCredential !== true) { d.ui.warn(t("ui.telegram_flow.add_the_bot_token_before_testing")); return; }
  const r = await d.client.test();
  await d.refresh(["telegram"]);
  if (r.ok) d.ui.info(r.bot ? t("ui.telegram_flow.telegram_answered_the_bot_is", { value: shownText(r.bot.username, 64) }) : t("ui.telegram_flow.telegram_answered"));
  else d.ui.warn(t("ui.telegram_flow.the_connection_test_failed", { value: r.reason !== undefined ? shownText(r.reason, 200) : "" }));
  if (r.webhookActive) d.ui.warn(t("ui.telegram_flow.this_bot_has_a_webhook_set"));
}

export async function setEnabled(d: TelegramFlowDeps, enabled: boolean): Promise<void> {
  if (enabled) {
    await d.refresh(["telegram"]);
    if (d.state().telegram?.hasCredential !== true) { d.ui.warn(t("ui.telegram_flow.add_the_bot_token_before_turning")); return; }
  }
  await d.client.configure({ enabled });
  await d.refresh(["telegram"]);
  d.ui.info(enabled ? t("ui.telegram_flow.telegram_is_on_codemcp_now_checks") : t("presentation.telegram_page.telegram_is_off_codemcp_does_not")); 
}

/** Sends the stored token to the gateway again and shows what the gateway says. */
export async function reconnect(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.credential.configured())) { d.ui.warn(t("presentation.telegram_page.add_the_bot_token_first")); return; }
  const status = await d.credential.sync(true);
  await d.refresh(["telegram"]);
  if (status === undefined) { d.ui.warn(t("ui.telegram_flow.the_gateway_is_not_attached_so")); return; }
  d.ui.info(t("ui.telegram_flow.telegram_is", { value: telegramBadge(status).label.toLowerCase() }));
}

export async function removeWebhook(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.confirm(t("ui.telegram_flow.remove_this_bot_s_webhook"), t("ui.telegram_flow.telegram_will_stop_sending_this_bot"), t("presentation.telegram_page.remove_webhook")))) return;
  await d.client.deleteWebhook();
  await d.refresh(["telegram"]);
  d.ui.info(t("ui.telegram_flow.the_webhook_was_removed"));
}

export async function openBotFather(d: TelegramFlowDeps): Promise<void> {
  if (!(await d.ui.openExternal(BOTFATHER_URL))) d.ui.warn(t("ui.telegram_flow.could_not_open_telegram_search_for"));
}

export async function setPairingAllowed(d: TelegramFlowDeps, allowed: boolean): Promise<void> {
  await d.client.configure({ pairingAllowed: allowed });
  await d.refresh(["telegram"]);
  d.ui.info(allowed ? t("ui.telegram_flow.new_pairing_is_allowed_create_a") : t("ui.telegram_flow.new_pairing_is_turned_off_codes"));
}

export async function setLanguage(d: TelegramFlowDeps, target: string): Promise<void> {
  if (!isBotLanguage(target)) throw new ProtocolError("InvalidRequest", "that is not a bot language");
  await d.client.configure({ language: target });
  await d.refresh(["telegram"]);
  d.ui.info(target === "vi" ? t("ui.telegram_flow.the_bot_now_speaks_vietnamese") : t("ui.telegram_flow.the_bot_now_speaks_english"));
}

// ------------------------------------------------------------------------------------------------ pairing

async function ready(d: TelegramFlowDeps): Promise<boolean> {
  await d.refresh(["telegram"]);
  const s = d.state().telegram;
  if (s === undefined || s.state !== "connected" || !s.enabled) { d.ui.warn(t("ui.telegram_flow.telegram_must_be_connected_before_a")); return false; }
  if (!s.pairingAllowed) { d.ui.warn(t("ui.telegram_flow.new_pairing_is_turned_off_allow")); return false; }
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
  if (waiting > 0 && !(await d.ui.confirm(t("ui.telegram_flow.create_a_new_pairing_code"), t("ui.telegram_flow.pairing_requests_are_waiting_for_you", { count: waiting }), t("ui.telegram_flow.create_new_code")))) return;
  await shown(d, await d.client.pairingRegenerate());
}

export async function cancelCode(d: TelegramFlowDeps): Promise<void> {
  await d.client.pairingCancel();
  d.pairing.set(undefined);
  await d.refresh(["telegram"]);
  d.ui.info(t("ui.telegram_flow.the_pairing_code_was_cancelled"));
}

export async function openTelegram(d: TelegramFlowDeps): Promise<void> {
  const view = d.pairing.current() ?? (await d.client.pairingCurrent());
  if (view === null || view === undefined) { d.ui.warn(t("ui.telegram_flow.there_is_no_live_pairing_code")); return; }
  if (!isAllowedExternal(view.link)) throw new Error(t("ui.telegram_flow.the_gateway_sent_a_link_this"));
  if (!(await d.ui.openExternal(view.link))) d.ui.warn(t("ui.telegram_flow.could_not_open_telegram_copy_the"));
}

export async function reviewRequest(d: TelegramFlowDeps, requestId: string): Promise<void> {
  await d.refresh(["telegram"]);
  const known = d.state().telegramPending?.some((r) => r.requestId === requestId && r.state === "pending") === true;
  if (!known) { d.ui.warn(t("ui.telegram_flow.that_pairing_request_is_no_longer")); return; }
  await d.review.reviewRequest(requestId);
}

// ------------------------------------------------------------------------------------------------ accounts

export async function setRole(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, roleText] = pairOf(target);
  if (!isRole(roleText)) throw new ProtocolError("InvalidRequest", "that is not a role");
  const role: Role = roleText;
  const a = await accountOf(d, userId);
  if (a.role === role) { d.ui.info(t("ui.telegram_flow.already_has_the_role", { value: displayName(a), value2: roleLabel(role) })); return; }
  const raises = role === "owner" || (role === "operator" && a.role === "viewer");
  if (raises && !(await d.ui.confirm(t("ui.telegram_flow.give_the_role", { give: displayName(a), value: roleLabel(role) }), t("ui.telegram_flow.a_role_is_a_ceiling_it"), t("ui.telegram_flow.change_role")))) return;
  await d.client.accountsUpdate(userId, { role });
  await d.refresh(ALL);
  d.ui.info(t("ui.telegram_flow.value_is_now_now", { value: displayName(a), now: roleLabel(role) }));
}

export async function toggleEnabled(d: TelegramFlowDeps, userId: string): Promise<void> {
  const a = await accountOf(d, userId);
  const disable = a.status === "paired";
  await d.client.accountsDisable(userId, disable);
  await d.refresh(ALL);
  d.ui.info(disable ? t("ui.telegram_flow.is_disabled_nothing_is_answered_or", { value: displayName(a) }) : t("ui.telegram_flow.is_enabled_again", { value: displayName(a) }));
}

export async function revokeAccount(d: TelegramFlowDeps, userId: string): Promise<void> {
  const a = await accountOf(d, userId);
  if (!(await d.ui.confirm(t("ui.oauth_flow.revoke_revoke", { revoke: displayName(a) }), t("ui.telegram_flow.telegram_user_id_is_unpaired_now", { value: shownText(a.userId, 24) }), t("ui.telegram_flow.revoke_account")))) return;
  await d.client.accountsRevoke(userId);
  await d.refresh(ALL);
  d.ui.info(t("ui.telegram_flow.was_revoked", { value: displayName(a) }));
}

export async function toggleCapability(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, capability] = pairOf(target);
  const f = await featureOf(d, capability);
  const a = await accountOf(d, userId);
  const allow = a.capabilities[capability] !== true;
  if (allow && risky(f) && !(await d.ui.confirm(t("ui.telegram_flow.allow_for", { allow: capabilityLabel(f.id), value: displayName(a) }), f.risk === "effectful" ? t("ui.telegram_flow.this_lets_that_account_act_on") : t("ui.telegram_flow.this_lets_that_account_see_sensitive"), t("common.allow")))) return;
  const after = await d.client.accountsUpdate(userId, { overrides: { [capability]: allow } });
  await d.refresh(["telegramAccounts"]);
  if (after.capabilities[capability] !== allow) d.ui.warn(allow ? t("ui.telegram_flow.that_is_saved_for_the_account") : t("ui.telegram_flow.that_is_saved_for_the_account_2"));
  else d.ui.info(allow ? t("ui.telegram_flow.may_now_use", { value: displayName(a), use: capabilityLabel(f.id) }) : t("ui.telegram_flow.may_no_longer_use", { value: displayName(a), use: capabilityLabel(f.id) }));
}

// ------------------------------------------------------------------------------------------------ features

export async function toggleFeature(d: TelegramFlowDeps, id: string): Promise<void> {
  const f = await featureOf(d, id);
  const enable = !f.enabled;
  if (enable && risky(f) && !(await d.ui.confirm(t("ui.telegram_flow.turn_on_value", { value: capabilityLabel(f.id) }), f.risk === "effectful" ? t("ui.telegram_flow.this_feature_acts_on_this_machine") : t("ui.telegram_flow.this_feature_shows_sensitive_information_from"), t("common.turn_on")))) return;
  await d.client.featuresSet(f.id, enable, risky(f));
  await d.refresh(["telegramFeatures", "telegramAccounts"]);
  d.ui.info(enable ? t("ui.telegram_flow.value_is_on", { value: capabilityLabel(f.id) }) : t("ui.telegram_flow.value_is_off", { value: capabilityLabel(f.id) }));
}

// ------------------------------------------------------------------------------------------------ notifications

export async function toggleNotifications(d: TelegramFlowDeps): Promise<void> {
  await d.refresh(["telegramNotifications"]);
  const n = d.state().telegramNotifications;
  if (!n) throw new Error(t("presentation.telegram_page.the_gateway_has_not_reported_the_4"));
  await d.client.notificationsSet({ enabled: !n.enabled });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(!n.enabled ? t("ui.telegram_flow.telegram_notifications_are_on") : t("ui.telegram_flow.telegram_notifications_are_off"));
}

export async function toggleEvent(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, event] = pairOf(target);
  await d.refresh(["telegramNotifications"]);
  const n = d.state().telegramNotifications;
  const entry = n?.accounts.find((a) => a.userId === userId);
  const c = n?.catalog.find((x) => x.id === event);
  if (!entry || !c) throw new Error(t("ui.telegram_flow.that_notification_is_no_longer_listed"));
  if (!c.supported) throw new Error(t("ui.telegram_flow.that_notification_has_no_source_yet"));
  const on = entry.prefs.events[event] !== true;
  await d.client.notificationsSet({ userId, events: { [event]: on } });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(on ? t("ui.telegram_flow.you_will_get_notifications", { value: eventLabel(event) }) : t("ui.telegram_flow.notifications_are_off", { value: eventLabel(event) }));
}

async function setPref(d: TelegramFlowDeps, userId: string, patch: { level?: NotifyLevel; mode?: NotifyMode }): Promise<void> {
  await d.refresh(["telegramNotifications"]);
  if (d.state().telegramNotifications?.accounts.some((a) => a.userId === userId) !== true) throw new Error(t("ui.telegram_flow.that_account_has_no_notification_settings"));
  await d.client.notificationsSet({ userId, ...patch });
  await d.refresh(["telegramNotifications"]);
}

export async function setLevel(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, level] = pairOf(target);
  if (!isLevel(level)) throw new ProtocolError("InvalidRequest", "that is not a detail level");
  await setPref(d, userId, { level });
  d.ui.info(t("ui.telegram_flow.the_detail_level_was_changed"));
}

export async function setMode(d: TelegramFlowDeps, target: string): Promise<void> {
  const [userId, mode] = pairOf(target);
  if (!isMode(mode)) throw new ProtocolError("InvalidRequest", "that is not a delivery mode");
  await setPref(d, userId, { mode });
  d.ui.info(t("ui.telegram_flow.the_delivery_mode_was_changed"));
}

const MINUTE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
/** "22:00-07:00" as minutes since midnight, or `off`. `undefined` when it is neither. */
export function parseQuietHours(text: string): { startMin: number; endMin: number } | "off" | undefined {
  const item = text.trim().toLowerCase();
  if (item === "off" || item === "") return "off";
  const parts = item.split(/\s*[-–]\s*/);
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
  if (!entry) throw new Error(t("ui.telegram_flow.that_account_has_no_notification_settings"));
  const cur = entry.prefs.quietHours;
  const off = new Date(d.now()).getTimezoneOffset();
  const text = await d.ui.input({
    title: t("ui.telegram_flow.codemcp_telegram_quiet_hours"),
    prompt: t("ui.telegram_flow.hours_when_notifications_are_held_back"),
    value: cur !== null && cur.enabled ? `${clockText(utcToLocalMin(cur.startMin, off))}-${clockText(utcToLocalMin(cur.endMin, off))}` : "",
    validate: (v) => (parseQuietHours(v) === undefined ? t("ui.telegram_flow.use_start_end_like_22_00") : undefined),
  });
  if (text === undefined) return;
  const parsed = parseQuietHours(text);
  if (parsed === undefined) return;
  await d.client.notificationsSet({ userId, quietHours: parsed === "off" ? { enabled: false, startMin: cur?.startMin ?? 0, endMin: cur?.endMin ?? 0 } : { enabled: true, startMin: localToUtcMin(parsed.startMin, off), endMin: localToUtcMin(parsed.endMin, off) } });
  await d.refresh(["telegramNotifications"]);
  d.ui.info(parsed === "off" ? t("ui.telegram_flow.quiet_hours_are_off") : t("ui.telegram_flow.quiet_hours_are_set"));
}

/** The text of a failed command, safe to show. */
export const failureText = (e: unknown): string => telegramError(e);
