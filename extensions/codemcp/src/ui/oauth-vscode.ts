// The editor side of OAuth: the consent page, opened directly (rules in oauth-consent.ts), and the Quick Picks and Input Boxes of
// the OAuth setup commands (rules in oauth-flow.ts). The page is created like the approval page: local assets, strict CSP, a
// fresh nonce, scripts only, no command URIs, no forms, and it closes when the request settles.
import * as vscode from "vscode";
import { confirmPick, vscodeFlowUi } from "./flow-vscode.js";
import { openThemedPage } from "./approval-vscode.js";
import { consentHtml, type ConsentUi } from "./oauth-consent.js";
import { rebindHtml, type RebindUi } from "./oauth-rebind.js";
import type { OAuthFlowUi } from "./oauth-flow.js";
import { t } from "../i18n.js";

export const OAUTH_CONSENT_TYPE = "codemcp.oauthConsent";
export const OAUTH_REBIND_TYPE = "codemcp.oauthRebind";

export function vscodeRebindUi(extensionUri: vscode.Uri): RebindUi {
  return {
    openDetail(model, onMessage, signal) {
      const page = openThemedPage(extensionUri, OAUTH_REBIND_TYPE, t("ui.oauth_vscode.codemcp_oauth_connection"), (ctx) => rebindHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed };
    },
    inform(level, text) {
      if (level === "warn") void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: text }));
      else void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: text }));
    },
  };
}

export function vscodeConsentUi(extensionUri: vscode.Uri): ConsentUi {
  return {
    openDetail(model, onMessage, signal) {
      const page = openThemedPage(extensionUri, OAUTH_CONSENT_TYPE, t("ui.oauth_vscode.codemcp_oauth_connection"), (ctx) => consentHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed, reveal: () => { page.panel.reveal(undefined, false); } };
    },
    inform(text) { void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: text })); },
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
    async reveal(title, note, copies) {
      // A native Quick Pick that stays open (it is shown again after each copy) until dismissed, so both values can be copied.
      const items = copies.map((c, i) => ({ label: c.label, detail: c.text, value: i }));
      for (;;) {
        const picked = await flow.choose<number>(title, note, items);
        const copy = picked === undefined ? undefined : copies[picked];
        if (!copy) return;
        await vscode.env.clipboard.writeText(copy.text);
      }
    },
  };
}
