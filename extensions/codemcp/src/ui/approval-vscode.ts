// The editor side of approvals: a native Quick Pick and the trusted detail page (see approval-detail.ts for the rules).
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ApprovalUi, DetailModel, QuickPickSpec } from "./approval-detail.js";
import { detailHtml } from "./approval-detail.js";
import type { Decision } from "./approvals.js";
import { tr } from "../i18n.js";

export const APPROVAL_DETAIL_TYPE = "codemcp.approvalDetail";

/** Puts the user back where they were typing; the editor does this itself for a Quick Pick, not for a tab we opened. */
export function restoreFocus(editor: vscode.TextEditor | undefined): void {
  if (editor) void vscode.window.showTextDocument(editor.document, { ...(editor.viewColumn !== undefined ? { viewColumn: editor.viewColumn } : {}), selection: editor.selection, preserveFocus: false });
}

export function vscodeApprovalUi(extensionUri: vscode.Uri): ApprovalUi {
  return {
    quickPick(spec: QuickPickSpec, signal: AbortSignal): Promise<Decision | undefined> {
      return new Promise((resolve) => {
        const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { choice?: Decision }>();
        qp.title = spec.title;
        qp.placeholder = spec.placeholder.length > 0 ? spec.placeholder : tr("Choose how to answer");
        qp.ignoreFocusOut = true; // a stray click must not decide; only an explicit dismissal (Escape) denies
        qp.matchOnDetail = false;
        qp.items = [
          ...spec.context.map((label): vscode.QuickPickItem => ({ label, kind: vscode.QuickPickItemKind.Separator })),
          ...spec.items.map((i) => ({ label: i.label, ...(i.description !== undefined ? { description: i.description } : {}), detail: i.detail, choice: i.choice })),
        ];
        const first = qp.items.find((i) => i.choice !== undefined);
        if (first) qp.activeItems = [first];
        let answer: Decision | undefined;
        const onAbort = (): void => qp.hide();
        signal.addEventListener("abort", onAbort, { once: true });
        qp.onDidAccept(() => {
          answer = qp.selectedItems[0]?.choice ?? qp.activeItems[0]?.choice;
          qp.hide();
        });
        qp.onDidHide(() => {
          signal.removeEventListener("abort", onAbort);
          qp.dispose();
          resolve(signal.aborted ? undefined : answer);
        });
        if (signal.aborted) { qp.dispose(); resolve(undefined); return; }
        qp.show();
      });
    },

    openDetail(model: DetailModel, onMessage, signal) {
      const before = vscode.window.activeTextEditor;
      const panel = vscode.window.createWebviewPanel(APPROVAL_DETAIL_TYPE, tr("CodeMCP approval"), { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
        enableScripts: true,
        enableCommandUris: false,
        enableForms: false,
        retainContextWhenHidden: true, // the answer must not be lost to a tab switch
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media"), vscode.Uri.joinPath(extensionUri, "dist", "webview")],
      });
      panel.iconPath = { light: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-light.svg"), dark: vscode.Uri.joinPath(extensionUri, "media", "codemcp-tab-dark.svg") };
      panel.webview.html = detailHtml({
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

    notify(text: string): void {
      void vscode.window.showWarningMessage(text);
    },
  };
}
