// The editor side of the viewer: one dedicated tab per watched session, never a page of the Control Center. The tab is created only
// by this class for a session id the Browser hub listed, loads local assets under a strict CSP, can send only the shapes decoded in
// browser-viewer.ts, and is the only place a frame is ever sent to. It closes (and unsubscribes) when the person closes it, when
// it is hidden, when the gateway goes away and when the workspace folders change. A frame is never logged or kept.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { t } from "../i18n.js";
import { SESSION_ID } from "./browser-hub.js";
import { decodeViewerMessage, ViewerController, type ViewerHostMessage } from "./browser-viewer.js";
import { viewerHtml, viewerTitle } from "./browser-viewer-page.js";
import { displayLanguage } from "./language.js";
import { legacyWebview } from "../webview-legacy/host/page.js";

export const VIEWER_TYPE = "codemcp.browserViewer";

export interface BrowserViewersDeps {
  extensionUri: vscode.Uri;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
}

interface Open { panel: vscode.WebviewPanel; controller: ViewerController; subs: vscode.Disposable[] }

export class BrowserViewers implements vscode.Disposable {
  private readonly open = new Map<string, Open>();
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly d: BrowserViewersDeps) {
    // Folders of this window changed: whatever a viewer was authorised for is no longer what this window shows.
    this.subs.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { this.closeAll(); }));
  }

  /** Opens (or reveals) the viewer of one session. The caller has checked that the hub listed it. */
  show(sessionId: string): void {
    if (!SESSION_ID.test(sessionId)) return;
    if (legacyWebview()) { void vscode.window.showWarningMessage(t("ui.browser_viewer.the_viewer_is_not_part_of_the_legacy_build")); return; }
    const existing = this.open.get(sessionId);
    if (existing) {
      try { existing.panel.reveal(undefined, false); return; } catch { this.forget(sessionId, existing); }
    }
    const panel = vscode.window.createWebviewPanel(VIEWER_TYPE, viewerTitle(sessionId), { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
      enableScripts: true,
      enableCommandUris: false,
      enableForms: false,
      // A hidden viewer captures nothing: the page is dropped with its frames and drawn again when the tab is shown.
      retainContextWhenHidden: false,
      localResourceRoots: [vscode.Uri.joinPath(this.d.extensionUri, "media"), vscode.Uri.joinPath(this.d.extensionUri, "dist", "app")],
    });
    panel.iconPath = { light: vscode.Uri.joinPath(this.d.extensionUri, "media", "codemcp-tab-light.svg"), dark: vscode.Uri.joinPath(this.d.extensionUri, "media", "codemcp-tab-dark.svg") };
    const asset = (...p: string[]): string => panel.webview.asWebviewUri(vscode.Uri.joinPath(this.d.extensionUri, ...p)).toString();
    // A frame can arrive after the tab went away: it is dropped, the controller is disposed by the dispose handler.
    const post = (m: ViewerHostMessage): void => { try { void panel.webview.postMessage(m); } catch { /* disposed */ } };
    const controller = new ViewerController({ request: this.d.request, log: this.d.log, sink: { state: (state) => { post({ type: "state", state }); }, frame: (f) => { post({ type: "frame", ...f }); } } }, sessionId);
    const subs: vscode.Disposable[] = [];
    const entry: Open = { panel, controller, subs };
    this.open.set(sessionId, entry);
    // Registered first: a tab that dies while it is set up must still leave the map.
    subs.push(panel.onDidDispose(() => { this.forget(sessionId, entry); }));
    try {
      panel.webview.html = viewerHtml({ cspSource: panel.webview.cspSource, css: asset("dist", "app", "assets", "browser-viewer.css"), icons: asset("media", "codicons", "codicon.css"), js: asset("dist", "app", "browser-viewer.js"), nonce: randomBytes(16).toString("base64"), lang: displayLanguage() }, sessionId);
    } catch (e) {
      panel.dispose();
      throw e;
    }
    subs.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => { void this.onMessage(sessionId, raw); }),
      // The page reloads and says "ready" when the tab is shown again; until then nothing is captured.
      panel.onDidChangeViewState(() => { if (!panel.visible) void controller.suspend(); }),
    );
  }

  /** Drops a viewer whose tab is gone; safe to call twice. */
  private forget(sessionId: string, entry: Open): void {
    if (this.open.get(sessionId) !== entry) return;
    this.open.delete(sessionId);
    for (const s of entry.subs) s.dispose();
    void entry.controller.dispose();
  }

  private async onMessage(sessionId: string, raw: unknown): Promise<void> {
    const entry = this.open.get(sessionId);
    const m = decodeViewerMessage(raw);
    if (!entry || !m) { if (!m) this.d.log("viewer: a malformed page message was dropped"); return; }
    const c = entry.controller;
    switch (m.type) {
      // A page that just loaded knows nothing: whatever was in flight for the old page (an unconfirmed frame, held control) is dropped first.
      case "ready": await c.stop(); await c.start(); return;
      case "ack": await c.ack(m.seq); return;
      case "control": await c.control(m.on); return;
      case "input": c.input(m.input); return;
      case "tab": await c.switchTab(m.tab); return;
      case "focus": await c.focusWindow(); return;
      case "close": entry.panel.dispose(); return;
    }
  }

  /** A `viewer.*` event of the gateway: only the viewer of that stream hears it. */
  handleEvent(method: string, payload: Record<string, unknown>): void {
    for (const e of this.open.values()) e.controller.handleEvent(method, payload);
  }

  /** The gateway went away: every stream of it is gone. */
  detached(): void {
    for (const e of this.open.values()) e.controller.detached();
  }

  closeAll(): void {
    for (const e of [...this.open.values()]) e.panel.dispose();
  }

  dispose(): void {
    this.closeAll();
    for (const s of this.subs) s.dispose();
  }
}
