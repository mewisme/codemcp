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
import { tr } from "../i18n.js";

export const TELEGRAM_REVIEW_TYPE = "codemcp.telegramReview";

export function vscodeReviewUi(extensionUri: vscode.Uri): ReviewUi {
  return {
    openDetail(model, onMessage, signal) {
      const page = openThemedPage(extensionUri, TELEGRAM_REVIEW_TYPE, tr("CodeMCP Telegram pairing"), (ctx) => reviewHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed, reveal: () => { page.panel.reveal(undefined, false); } };
    },
    say(level, text) {
      if (level === "warn") void vscode.window.showWarningMessage(tr("CodeMCP: {0}", text));
      else void vscode.window.showInformationMessage(tr("CodeMCP: {0}", text));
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
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(tr("CodeMCP: could not {0}: {1}", what, failureText(e))); }
  };
  /** A command that needs the id of what it acts on: only the Control Center supplies it, and the flow re-checks it against the gateway's facts. */
  const withId = (what: string, fn: (id: string) => Promise<void>) => (arg?: unknown): Promise<void> => guard(what, async () => {
    const id = idOf(arg);
    if (id === undefined) throw new Error(tr("choose it in the Control Center under Telegram"));
    await fn(id);
  })();
  const reg = (id: string, fn: (arg?: unknown) => Promise<void> | void): vscode.Disposable => vscode.commands.registerCommand(`codemcp.telegram.${id}`, fn);
  return [
    reg("configureToken", guard(tr("set the Telegram bot token"), () => configureToken(d))),
    reg("removeToken", guard(tr("remove the Telegram bot token"), () => removeToken(d))),
    reg("test", guard(tr("test the Telegram connection"), () => testConnection(d))),
    reg("enable", guard(tr("turn Telegram on"), () => setEnabled(d, true))),
    reg("disable", guard(tr("turn Telegram off"), () => setEnabled(d, false))),
    reg("reconnect", guard(tr("reconnect Telegram"), () => reconnect(d))),
    reg("removeWebhook", guard(tr("remove the Telegram webhook"), () => removeWebhook(d))),
    reg("openBotFather", guard(tr("open BotFather"), () => openBotFather(d))),
    reg("pairing.generate", guard(tr("create a pairing code"), () => generateCode(d))),
    reg("pairing.regenerate", guard(tr("create a new pairing code"), () => regenerateCode(d))),
    reg("pairing.cancel", guard(tr("cancel the pairing code"), () => cancelCode(d))),
    reg("pairing.openTelegram", guard(tr("open Telegram"), () => openTelegram(d))),
    reg("language.set", withId(tr("change the bot language"), (l) => setLanguage(d, l))),
    reg("pairing.allow", guard(tr("allow new pairing"), () => setPairingAllowed(d, true))),
    reg("pairing.disallow", guard(tr("stop new pairing"), () => setPairingAllowed(d, false))),
    reg("review", withId(tr("review the pairing request"), (id) => reviewRequest(d, id))),
    reg("account.setRole", withId(tr("change the role"), (t) => setRole(d, t))),
    reg("account.toggleEnabled", withId(tr("change the account"), (id) => toggleEnabled(d, id))),
    reg("account.revoke", withId(tr("revoke the account"), (id) => revokeAccount(d, id))),
    reg("account.toggleCapability", withId(tr("change the permission"), (t) => toggleCapability(d, t))),
    reg("feature.toggle", withId(tr("change the feature"), (id) => toggleFeature(d, id))),
    reg("notify.toggleGlobal", guard(tr("change Telegram notifications"), () => toggleNotifications(d))),
    reg("notify.toggleEvent", withId(tr("change the notification"), (t) => toggleEvent(d, t))),
    reg("notify.setLevel", withId(tr("change the detail level"), (t) => setLevel(d, t))),
    reg("notify.setMode", withId(tr("change the delivery mode"), (t) => setMode(d, t))),
    reg("notify.quietHours", withId(tr("set quiet hours"), (id) => setQuietHours(d, id))),
  ];
}
