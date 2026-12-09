// The editor side of OAuth: the consent notification and themed page (rules in oauth-consent.ts) and the Quick Picks and Input
// Boxes of the OAuth commands (rules in oauth-flow.ts). The page is created like the approval page: local assets, strict CSP,
// a fresh nonce, scripts only, no command URIs, no forms, and it closes when the request settles.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { choosePick, confirmPick, vscodeFlowUi } from "./flow-vscode.js";
import { restoreFocus } from "./approval-vscode.js";
import { consentHtml, type ConsentUi } from "./oauth-consent.js";
import type { OAuthFlowUi } from "./oauth-flow.js";
import { tr } from "../i18n.js";

export const OAUTH_CONSENT_TYPE = "codemcp.oauthConsent";

export function vscodeConsentUi(extensionUri: vscode.Uri): ConsentUi {
  return {
    async notify(text) {
      const review = tr("Review");
      const deny = tr("Deny");
      const pick = await vscode.window.showInformationMessage(tr("CodeMCP: {0}", text), review, deny);
      return pick === review ? "review" : pick === deny ? "deny" : undefined;
    },
    openDetail(model, onMessage, signal) {
      const before = vscode.window.activeTextEditor;
      const panel = vscode.window.createWebviewPanel(OAUTH_CONSENT_TYPE, tr("CodeMCP OAuth connection"), { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
        enableScripts: true,
        enableCommandUris: false,
        enableForms: false,
        retainContextWhenHidden: true, // the answer must not be lost to a tab switch
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media"), vscode.Uri.joinPath(extensionUri, "dist", "webview")],
      });
      panel.iconPath = { light: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-light.svg"), dark: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-dark.svg") };
      panel.webview.html = consentHtml({
        cspSource: panel.webview.cspSource,
        css: panel.webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "approval-detail.css")).toString(),
        js: panel.webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview", "approval-detail.js")).toString(),
        nonce: randomBytes(16).toString("base64"),
        lang: vscode.env.language,
      }, model);
      const token = {};
      const closed = new Promise<void>((resolve) => {
        const sub = panel.webview.onDidReceiveMessage((raw: unknown) => onMessage(token, raw));
        const abort = (): void => panel.dispose();
        signal.addEventListener("abort", abort, { once: true });
        panel.onDidDispose(() => {
          sub.dispose();
          signal.removeEventListener("abort", abort);
          restoreFocus(before);
          resolve();
        });
        if (signal.aborted) panel.dispose();
      });
      return { panel: token, closed };
    },
    ask: { choose: (title, detail, buttons) => choosePick(title, detail, buttons), confirm: (title, detail, button) => confirmPick(title, detail, button) },
    inform(text) { void vscode.window.showWarningMessage(tr("CodeMCP: {0}", text)); },
  };
}

export function vscodeOAuthFlowUi(): OAuthFlowUi {
  const flow = vscodeFlowUi();
  return {
    choose: (title, placeholder, items) => flow.choose(title, placeholder, items),
    confirm: (title, detail, button) => confirmPick(title, detail, button),
    async input(o) {
      return vscode.window.showInputBox({ title: o.title, prompt: o.prompt, ...(o.value !== undefined ? { value: o.value } : {}), ignoreFocusOut: true, validateInput: (v) => o.validate(v) });
    },
    info: (m) => flow.info(m),
    warn: (m) => flow.warn(m),
    copy: async (text) => { await vscode.env.clipboard.writeText(text); },
  };
}
