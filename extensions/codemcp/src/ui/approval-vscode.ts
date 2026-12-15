// The editor side of approvals: the trusted detail page (see approval-detail.ts for the rules). The same themed page host also
// serves the OAuth consent page (oauth-vscode.ts).
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ApprovalUi, DetailModel, PageContext } from "./approval-detail.js";
import { detailHtml } from "./approval-detail.js";
import { PREVIEW_SCHEME, type SnapshotRegistry } from "./approval-preview.js";
import { showPreview } from "./approval-preview-vscode.js";
import { t } from "../i18n.js";
import { displayLanguage } from "./language.js";
import { legacyWebview } from "../webview-legacy/host/page.js";

export const APPROVAL_DETAIL_TYPE = "codemcp.approvalDetail";

/**
 * Puts the user back where they were typing, but only if they did not move on by themselves meanwhile: when another editor is
 * active by now (not one of our previews) the user's choice stands.
 */
export function restoreFocus(editor: vscode.TextEditor | undefined): void {
  if (!editor) return;
  const now = vscode.window.activeTextEditor;
  if (now !== undefined && now !== editor && now.document.uri.scheme !== PREVIEW_SCHEME) return;
  void vscode.window.showTextDocument(editor.document, { ...(editor.viewColumn !== undefined ? { viewColumn: editor.viewColumn } : {}), selection: editor.selection, preserveFocus: false });
}

export interface ThemedPage {
  panel: vscode.WebviewPanel;
  /** Identity of the page for the gates; messages carry it. */
  token: object;
  closed: Promise<void>;
}

/**
 * Creates a themed page with local assets, a strict CSP nonce, scripts only (no command URIs, no forms) that is kept alive
 * while hidden. It disposes with `signal`. Throws when the page cannot be created or rendered; the caller denies then.
 */
export function openThemedPage(extensionUri: vscode.Uri, viewType: string, title: string, html: (ctx: PageContext) => string, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): ThemedPage {
  const before = vscode.window.activeTextEditor;
  const panel = vscode.window.createWebviewPanel(viewType, title, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
    enableScripts: true,
    enableCommandUris: false,
    enableForms: false,
    retainContextWhenHidden: true, // the answer must not be lost to a tab switch
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media"), vscode.Uri.joinPath(extensionUri, "dist", legacyWebview() ? "webview" : "app")],
  });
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
  });
  try {
    panel.iconPath = { light: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-light.svg"), dark: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-dark.svg") };
    const asset = (...p: string[]): string => panel.webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...p)).toString();
    // The default build ships the React page; a `--legacy` build the previous hand-written one (same model, same gates).
    panel.webview.html = html({
      cspSource: panel.webview.cspSource,
      css: legacyWebview() ? asset("dist", "webview", "approval-detail.css") : asset("dist", "app", "assets", "approval-detail.css"),
      icons: asset("media", "codicons", "codicon.css"),
      js: legacyWebview() ? asset("dist", "webview", "approval-detail.js") : asset("dist", "app", "approval-detail.js"),
      nonce: randomBytes(16).toString("base64"),
      lang: displayLanguage(),
    });
  } catch (e) {
    panel.dispose();
    throw e;
  }
  if (signal.aborted) panel.dispose();
  return { panel, token, closed };
}

export function vscodeApprovalUi(extensionUri: vscode.Uri, registry: SnapshotRegistry): ApprovalUi {
  return {
    openDetail(model: DetailModel, onMessage, signal) {
      const page = openThemedPage(extensionUri, APPROVAL_DETAIL_TYPE, t("ui.approval_vscode.codemcp_approval"), (ctx) => detailHtml(ctx, model), onMessage, signal);
      return { panel: page.token, closed: page.closed, openPreview: (target) => showPreview(registry, target, page.panel) };
    },

    notify(text: string): void {
      void vscode.window.showWarningMessage(text);
    },
  };
}
