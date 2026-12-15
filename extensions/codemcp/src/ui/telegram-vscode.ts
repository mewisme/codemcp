// The editor side of Telegram: the pairing review page (rules in telegram-review.ts) opened through the shared themed page host,
// the Quick Picks and Input Boxes of the Telegram flows (rules in telegram-flow.ts), and the commands the Control Center
// buttons and the Command Palette reach. The page is created like the approval page: local assets, strict CSP, a fresh nonce,
// scripts only, no command URIs, no forms, and it closes when the request settles.
import * as vscode from "vscode";
import { openThemedPage } from "./approval-vscode.js";
import { confirmPick, vscodeFlowUi } from "./flow-vscode.js";
import {
  cancelCode, configureToken, generateCode, openBotFather, openTelegram, reconnect, regenerateCode, removeToken, removeWebhook, reviewRequest, revokeAccount,
  setEnabled, setLanguage, setLevel, setMode, setPairingAllowed, setQuietHours, setRole, testConnection, toggleCapability, toggleEnabled, toggleEvent, toggleFeature, toggleNotifications,
  failureText, type TelegramFlowDeps, type TelegramFlowUi,
} from "./telegram-flow.js";
import { reviewHtml, type ReviewUi } from "./telegram-review.js";
import { t } from "../i18n.js";

export const TELEGRAM_REVIEW_TYPE = "codemcp.telegramReview";

export function vscodeReviewUi(extensionUri: vscode.Uri): ReviewUi {
  return {
    openDetail(model, onMessage, signal) {
      const page = openThemedPage(extensionUri, TELEGRAM_REVIEW_TYPE, t("ui.telegram_vscode.codemcp_telegram_pairing"), (ctx) => reviewHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed, reveal: () => { page.panel.reveal(undefined, false); } };
    },
    say(level, text) {
      if (level === "warn") void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: text }));
      else void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: text }));
    },
  };
}

export function vscodeTelegramFlowUi(): TelegramFlowUi {
  const flow = vscodeFlowUi();
  return {
    choose: (title, placeholder, items) => flow.choose(title, placeholder, items),
    confirm: (title, detail, button) => confirmPick(title, detail, button),
    async input(o) {
      return vscode.window.showInputBox({ title: o.title, prompt: o.prompt, ...(o.value !== undefined ? { value: o.value } : {}), password: o.password === true, ignoreFocusOut: true, validateInput: (v) => o.validate(v) });
    },
    info: (m) => flow.info(m),
    warn: (m) => flow.warn(m),
    openExternal: async (url) => vscode.env.openExternal(vscode.Uri.parse(url, true)),
  };
}

/** An id passed by a Control Center button (a string); a Command Palette run passes nothing. */
const idOf = (arg: unknown): string | undefined => (typeof arg === "string" ? arg : undefined);

/** Registers every `codemcp.telegram.*` command. Each is reached by a Control Center button (with the id of the thing it is about) or the Command Palette. */
export function registerTelegramCommands(d: TelegramFlowDeps): vscode.Disposable[] {
  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: failureText(e) })); }
  };
  /** A command that needs the id of what it acts on: only the Control Center supplies it, and the flow re-checks it against the gateway's facts. */
  const withId = (what: string, fn: (id: string) => Promise<void>) => (arg?: unknown): Promise<void> => guard(what, async () => {
    const id = idOf(arg);
    if (id === undefined) throw new Error(t("ui.telegram_vscode.choose_it_in_the_control_center"));
    await fn(id);
  })();
  const reg = (id: string, fn: (arg?: unknown) => Promise<void> | void): vscode.Disposable => vscode.commands.registerCommand(`codemcp.telegram.${id}`, fn);
  return [
    reg("configureToken", guard(t("ui.telegram_vscode.set_the_telegram_bot_token"), () => configureToken(d))),
    reg("removeToken", guard(t("ui.telegram_vscode.remove_the_telegram_bot_token"), () => removeToken(d))),
    reg("test", guard(t("ui.telegram_vscode.test_the_telegram_connection"), () => testConnection(d))),
    reg("enable", guard(t("ui.telegram_vscode.turn_telegram_on"), () => setEnabled(d, true))),
    reg("disable", guard(t("ui.telegram_vscode.turn_telegram_off"), () => setEnabled(d, false))),
    reg("reconnect", guard(t("ui.telegram_vscode.reconnect_telegram"), () => reconnect(d))),
    reg("removeWebhook", guard(t("ui.telegram_vscode.remove_the_telegram_webhook"), () => removeWebhook(d))),
    reg("openBotFather", guard(t("ui.telegram_vscode.open_botfather"), () => openBotFather(d))),
    reg("pairing.generate", guard(t("ui.telegram_vscode.create_a_pairing_code"), () => generateCode(d))),
    reg("pairing.regenerate", guard(t("ui.telegram_vscode.create_a_new_pairing_code"), () => regenerateCode(d))),
    reg("pairing.cancel", guard(t("ui.telegram_vscode.cancel_the_pairing_code"), () => cancelCode(d))),
    reg("pairing.openTelegram", guard(t("ui.telegram_vscode.open_telegram"), () => openTelegram(d))),
    reg("language.set", withId(t("ui.telegram_vscode.change_the_bot_language"), (l) => setLanguage(d, l))),
    reg("pairing.allow", guard(t("ui.telegram_vscode.allow_new_pairing"), () => setPairingAllowed(d, true))),
    reg("pairing.disallow", guard(t("ui.telegram_vscode.stop_new_pairing"), () => setPairingAllowed(d, false))),
    reg("review", withId(t("ui.telegram_vscode.review_the_pairing_request"), (id) => reviewRequest(d, id))),
    reg("account.setRole", withId(t("ui.telegram_vscode.change_the_role"), (item) => setRole(d, item))),
    reg("account.toggleEnabled", withId(t("ui.telegram_vscode.change_the_account"), (id) => toggleEnabled(d, id))),
    reg("account.revoke", withId(t("ui.telegram_vscode.revoke_the_account"), (id) => revokeAccount(d, id))),
    reg("account.toggleCapability", withId(t("ui.telegram_vscode.change_the_permission"), (item) => toggleCapability(d, item))),
    reg("feature.toggle", withId(t("ui.telegram_vscode.change_the_feature"), (id) => toggleFeature(d, id))),
    reg("notify.toggleGlobal", guard(t("ui.telegram_vscode.change_telegram_notifications"), () => toggleNotifications(d))),
    reg("notify.toggleEvent", withId(t("ui.telegram_vscode.change_the_notification"), (item) => toggleEvent(d, item))),
    reg("notify.setLevel", withId(t("ui.telegram_vscode.change_the_detail_level"), (item) => setLevel(d, item))),
    reg("notify.setMode", withId(t("ui.telegram_vscode.change_the_delivery_mode"), (item) => setMode(d, item))),
    reg("notify.quietHours", withId(t("ui.telegram_vscode.set_quiet_hours"), (id) => setQuietHours(d, id))),
  ];
}
