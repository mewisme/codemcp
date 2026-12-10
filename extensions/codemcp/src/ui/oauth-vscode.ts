// The editor side of OAuth: the consent page, opened directly (rules in oauth-consent.ts), and the Quick Picks and Input Boxes of
// the OAuth setup commands (rules in oauth-flow.ts). The page is created like the approval page: local assets, strict CSP, a
// fresh nonce, scripts only, no command URIs, no forms, and it closes when the request settles.
import * as vscode from "vscode";
import { confirmPick, vscodeFlowUi } from "./flow-vscode.js";
import { openThemedPage } from "./approval-vscode.js";
import { consentHtml, type ConsentUi } from "./oauth-consent.js";
import type { OAuthFlowUi } from "./oauth-flow.js";
import { tr } from "../i18n.js";

export const OAUTH_CONSENT_TYPE = "codemcp.oauthConsent";

export function vscodeConsentUi(extensionUri: vscode.Uri): ConsentUi {
  return {
    openDetail(model, onMessage, signal) {
      const page = openThemedPage(extensionUri, OAUTH_CONSENT_TYPE, tr("CodeMCP OAuth connection"), (ctx) => consentHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed, reveal: () => { page.panel.reveal(undefined, false); } };
    },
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
