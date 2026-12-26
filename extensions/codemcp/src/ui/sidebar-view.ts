// The sidebar Webview view. It renders the model of presentation/sidebar.ts and nothing else: the page reports ready or a key,
// the host looks the key up in the model it posted last and runs that command. Local assets, strict CSP, a nonce per load.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { escapeHtml } from "./approval-detail.js";
import { displayLanguage } from "./language.js";
import { resolveSidebarAction, type SidebarCommand, type SidebarModel } from "./presentation/sidebar.js";
import { decodeSidebarMessage, type SidebarHostMessage } from "./presentation/sidebar-protocol.js";
import { devPageHtml, webviewDevOrigin } from "./webview-dev.js";

export const SIDEBAR_VIEW_ID = "codemcp.sidebar";

export function sidebarHtml(webview: Pick<vscode.Webview, "cspSource" | "asWebviewUri">, uri: (...p: string[]) => vscode.Uri, nonce: string, lang = "en"): string {
  // The skeleton stands in until the first model arrives.
  const body = `<div id="app" aria-busy="true"><div class="sb-skeleton" role="status" aria-label="${escapeHtml(t("common.loading"))}"><i></i><i></i><i></i><i></i><i></i></div></div>`;
  const dev = webviewDevOrigin();
  if (dev !== undefined) return devPageHtml({ origin: dev, nonce, lang, title: "CodeMCP", entry: "/src/webview/sidebar.tsx", body });
  const css = webview.asWebviewUri(uri("dist", "app", "assets", "sidebar.css"));
  const js = webview.asWebviewUri(uri("dist", "app", "sidebar.js"));
  const csp = [`default-src 'none'`, `style-src ${webview.cspSource} 'nonce-${nonce}'`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`, `img-src ${webview.cspSource} data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>CodeMCP</title><link rel="stylesheet" href="${css}"></head>
<body>${body}
<script nonce="${nonce}" type="module" src="${js}"></script></body></html>`;
}

export interface SidebarViewDeps {
  extensionUri: vscode.Uri;
  model(): SidebarModel;
  run(command: SidebarCommand): Thenable<unknown>;
  /** The view became visible or stopped being so: facts are only watched while it is visible. */
  visible(visible: boolean): void;
  log(line: string): void;
}

export class SidebarView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private posted: SidebarModel | undefined;
  private sig = "";
  private subs: vscode.Disposable[] = [];
  /** Model changes drawn, counted for the idle-refresh measurement. */
  redraws = 0;
  constructor(private readonly d: SidebarViewDeps) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.release();
    this.view = view;
    const root = this.d.extensionUri;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(root, "dist", "app"), vscode.Uri.joinPath(root, "media")] };
    this.subs = [
      view.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      view.onDidChangeVisibility(() => { this.d.visible(view.visible); this.refresh(); }),
      view.onDidDispose(() => { this.release(); this.d.visible(false); }),
    ];
    view.webview.html = sidebarHtml(view.webview, (...p) => vscode.Uri.joinPath(root, ...p), randomBytes(16).toString("base64"), displayLanguage());
    this.d.visible(view.visible);
  }

  /** Posts the model when it differs from the one posted last, or when a freshly loaded page asked for it. */
  refresh(load = false): void {
    if (!this.view?.visible) return;
    const next = this.d.model();
    const sig = JSON.stringify(next.view);
    const changed = sig !== this.sig;
    if (!changed && !load) return;
    this.sig = sig;
    this.posted = next;
    if (changed) this.redraws++;
    void this.view.webview.postMessage({ type: "model", view: next.view } satisfies SidebarHostMessage);
  }

  private receive(raw: unknown): void {
    if (decodeSidebarMessage(raw)?.type === "ready") { this.refresh(true); return; }
    const command = resolveSidebarAction(this.posted, raw);
    if (command) void this.d.run(command).then(undefined, (e: unknown) => this.d.log(`sidebar ${command.command} failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : String(e))}`));
  }

  private release(): void {
    for (const s of this.subs) s.dispose();
    this.subs = [];
    this.view = undefined;
    this.posted = undefined;
  }

  dispose(): void {
    this.release();
  }
}
