// The Control Center: one editor tab that shows the same facts as the sidebar, in more room. The page is only a renderer. It is
// created with local assets, a strict CSP and a per-load nonce, it can send a few kinds of message (decoded strictly), and every
// button maps through the allowlist in presentation/actions.ts to an existing extension command, which asks for its own
// confirmation. Nothing here approves, signs in, restarts or deletes by itself.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { displayLanguage } from "./language.js";
import { escapeHtml } from "./approval-detail.js";
import { legacyPageHtml, legacyWebview } from "../webview-legacy/host/page.js";
import { isManagedAgentId } from "./managed.js";
import { ACTIONS, isRoute, type ActionId, type Route } from "./presentation/actions.js";
import type { HostMessage } from "./presentation/blocks.js";
import { freshView, pageOf, shellOf, topicsFor, type ViewState } from "./presentation/pages.js";
import { decodeWebviewMessage } from "./presentation/protocol.js";
import type { PresentationStore } from "./presentation/store.js";
import { applyUi, knownTarget } from "./presentation/targets.js";
import { FORM_OF_TAB, isConnTab } from "./presentation/connections-page.js";
import { isAuthTab } from "./presentation/oauth-page.js";
import { isTelegramTab } from "./presentation/telegram-page.js";
import type { PairingView } from "./telegram.js";
import { SETTINGS_FORMS } from "./presentation/settings-page.js";
import type { FormHost } from "./forms/host.js";
import { isStatusFilter, isTraceTab, type TraceFeed } from "./trace-feed.js";
import type { FormSubmit, ResolvedForm } from "./forms/types.js";

export const CONTROL_CENTER_TYPE = "codemcp.controlCenter";
const TARGET = /^[A-Za-z0-9._:-]{1,80}$/;

export interface ControlCenterDeps {
  store: PresentationStore;
  extensionUri: vscode.Uri;
  log(line: string): void;
  /** Runs an extension command by id (the same ones the sidebar and the Command Palette use). */
  run(command: string, ...args: unknown[]): Thenable<unknown>;
  /** Resolves forms and applies saves; the page never reaches settings or secrets any other way. */
  forms: FormHost;
  /** The live call history the Activity page shows; the page only asks it to select, filter, pause or page. */
  trace: TraceFeed;
  /** The Telegram pairing code, which never enters the shared state: held only while the Pairing section is on screen. */
  telegram: TelegramPairingSource;
}

/** Where the Pairing section gets the live code and its QR picture. */
export interface TelegramPairingSource {
  /** The live session as last fetched, or undefined (none, expired, or nobody is watching). */
  pairing(): PairingView | undefined;
  /** Starts keeping the session fresh; disposing the last hold drops it. */
  watchPairing(): { dispose(): void };
}

export function pageHtml(webview: Pick<vscode.Webview, "cspSource" | "asWebviewUri">, uri: (...p: string[]) => vscode.Uri, nonce: string, lang = "en"): string {
  if (legacyWebview()) return legacyPageHtml(webview, uri, nonce, lang);
  const css = webview.asWebviewUri(uri("dist", "app", "assets", "control-center.css"));
  const icons = webview.asWebviewUri(uri("media", "codicons", "codicon.css"));
  const js = webview.asWebviewUri(uri("dist", "app", "control-center.js"));
  // Local assets only: the page needs no network, no eval and no inline script. Style nonce covers the few libraries that add a <style> element.
  const csp = [`default-src 'none'`, `style-src ${webview.cspSource} 'nonce-${nonce}'`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`, `img-src ${webview.cspSource} data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(t("ui.control_center.codemcp_control_center"))}</title><link rel="stylesheet" href="${icons}"><link rel="stylesheet" href="${css}"></head>
<body><div id="app" aria-busy="true"><p>${escapeHtml(t("common.loading"))}</p></div>
<script nonce="${nonce}" type="module" src="${js}"></script></body></html>`;
}

export class ControlCenter implements vscode.Disposable, vscode.WebviewPanelSerializer {
  private panel: vscode.WebviewPanel | undefined;
  private route: Route = "overview";
  private view: ViewState = freshView();
  private seq = 0;
  private lastSig = "";
  private watch: { set(returnType: ReturnType<typeof topicsFor>): void; dispose(): void } | undefined;
  private subs: vscode.Disposable[] = [];
  private pending: ReturnType<typeof setTimeout> | undefined;
  private pairingHold: { dispose(): void } | undefined;
  private dropped = 0;
  private handled = 0;
  /** Posts run one at a time: a form is resolved asynchronously, and two redraws must never cross. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly d: ControlCenterDeps) {}

  /** Opens or reveals the tab. `route` and `target` come from callers outside this class and are validated here. */
  open(route?: unknown, target?: unknown): void {
    if (isRoute(route)) this.route = route;
    if (this.route === "agents" && typeof target === "string") this.selectAgent(target);
    if (this.route === "managed" && typeof target === "string") this.selectManaged(target);
    if (this.route === "connections" && isConnTab(target)) this.view = { ...this.view, connTab: target };
    if (this.route === "authentication" && isAuthTab(target)) this.view = { ...this.view, authTab: target };
    if (this.route === "telegram" && isTelegramTab(target)) this.view = { ...this.view, telegramTab: target };
    if (this.panel) {
      this.panel.reveal(undefined, false);
      this.show();
      return;
    }
    this.attach(vscode.window.createWebviewPanel(CONTROL_CENTER_TYPE, "CodeMCP", { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, this.options()));
  }

  /** Restores the tab after a window reload: only the section is remembered, nothing else is stored in the page. */
  deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Thenable<void> {
    const route: unknown = typeof state === "object" && state !== null ? Reflect.get(state, "route") : undefined;
    if (isRoute(route)) this.route = route;
    if (this.panel) { panel.dispose(); return Promise.resolve(); }
    panel.webview.options = this.options();
    this.attach(panel);
    return Promise.resolve();
  }

  private options(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return { enableScripts: true, enableCommandUris: false, enableForms: false, retainContextWhenHidden: false, localResourceRoots: [vscode.Uri.joinPath(this.d.extensionUri, "media"), vscode.Uri.joinPath(this.d.extensionUri, "dist", legacyWebview() ? "webview" : "app")] };
  }

  private attach(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    panel.title = "CodeMCP";
    // A tab icon is drawn as a plain image (no currentColor), so each theme kind gets its own colour.
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.d.extensionUri, "media", "codemcp-tab-light.svg"),
      dark: vscode.Uri.joinPath(this.d.extensionUri, "media", "codemcp-tab-dark.svg"),
    };
    panel.webview.html = pageHtml(panel.webview, (...p) => vscode.Uri.joinPath(this.d.extensionUri, ...p), randomBytes(16).toString("base64"), displayLanguage());
    this.watch = this.d.store.watch(panel.visible ? topicsFor(this.route, this.view) : []);
    this.syncHold();
    this.subs.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => { void this.onMessage(raw); }),
      panel.onDidChangeViewState(() => { this.watch?.set(panel.visible ? topicsFor(this.route, this.view) : []); this.syncHold(); if (panel.visible) { void this.d.store.fetch(topicsFor(this.route, this.view)); this.post(true); } }),
      panel.onDidDispose(() => this.release()),
      this.d.store.onDidChange(() => this.schedule()),
    );
  }

  private release(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    this.watch?.dispose();
    this.watch = undefined;
    this.pairingHold?.dispose();
    this.pairingHold = undefined;
    for (const s of this.subs) s.dispose();
    this.subs = [];
    this.panel = undefined;
    this.lastSig = "";
  }

  private show(): void {
    this.watch?.set(topicsFor(this.route, this.view));
    this.syncHold();
    void this.d.store.fetch(topicsFor(this.route, this.view));
    this.post(true);
  }

  /** The pairing code is fetched only while the Pairing section is on screen and visible; it is dropped the moment it is not. */
  private syncHold(): void {
    const needed = this.panel?.visible === true && this.route === "telegram" && this.view.telegramTab === "pairing";
    if (needed && this.pairingHold === undefined) this.pairingHold = this.d.telegram.watchPairing();
    else if (!needed && this.pairingHold !== undefined) { this.pairingHold.dispose(); this.pairingHold = undefined; }
  }

  /** Coalesces bursts of changes into one redraw. */
  private schedule(): void {
    if (!this.panel?.visible || this.pending) return;
    this.pending = setTimeout(() => { this.pending = undefined; this.post(false); }, 80);
  }

  private post(force: boolean): void {
    this.chain = this.chain.then(() => this.send(force)).catch((e: unknown) => { this.d.log(`control center: redraw failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`); });
  }

  /** The forms the current page shows, resolved now (values, origins, whether a secret is stored; never a secret value). */
  private async formsFor(route: Route, view: ViewState): Promise<Map<string, ResolvedForm>> {
    const ids: string[] = route === "connections" ? [FORM_OF_TAB[view.connTab]].flatMap((x) => (x ? [x] : [])) : route === "settings" ? [...SETTINGS_FORMS] : route === "browser" ? ["settings.browser"] : route === "managed" ? ["managed.config"] : route === "runtimes" ? ["settings.runtimes"] : route === "providers" ? ["settings.providers"] : route === "telegram" && view.telegramTab === "overview" ? ["telegram.config"] : [];
    const out = new Map<string, ResolvedForm>();
    for (const id of ids) { const f = await this.d.forms.resolve(id, route === "settings" ? view.settingsQuery : ""); if (f) out.set(id, f); }
    return out;
  }

  private async send(force: boolean): Promise<void> {
    if (!this.panel?.visible) return;
    const route = this.route;
    const view = this.view;
    const forms = await this.formsFor(route, view);
    const panel = this.panel;
    if (!panel?.visible) return;
    const st = this.d.store.state();
    const shell = shellOf(st, route);
    const page = pageOf(route, st, view, forms, route === "telegram" && view.telegramTab === "pairing" ? { pairing: this.d.telegram.pairing() } : {});
    const sig = JSON.stringify([shell, page]);
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;
    void panel.webview.postMessage({ type: "state", seq: ++this.seq, shell, page } satisfies HostMessage);
  }

  /** A setting or a secret changed outside this page: forms are re-read on the next redraw (an edited field is never overwritten there). */
  formsChanged(): void { this.schedule(); }

  private notice(level: "info" | "error", text: string): void {
    void this.panel?.webview.postMessage({ type: "notice", level, text: sanitizeDiagnostic(text).slice(0, 300) } satisfies HostMessage);
  }

  private navigate(route: Route): void {
    this.route = route;
    this.show();
  }

  private selectAgent(id: string): void {
    if (!TARGET.test(id)) return;
    this.route = "agents";
    this.view = { ...this.view, selectedAgent: id };
  }

  private selectManaged(id: string): void {
    if (!isManagedAgentId(id)) return;
    this.route = "managed";
    this.view = { ...this.view, selectedManaged: id };
    this.d.store.setManagedSelected(id);
  }

  /** How many page messages were refused and how many were acted on (for tests and diagnostics). */
  counters(): { ccDropped: number; ccHandled: number; ccOpen: number } {
    return { ccDropped: this.dropped, ccHandled: this.handled, ccOpen: this.panel ? 1 : 0 };
  }

  /** The one entry for everything the page sends. */
  receive(raw: unknown): Promise<void> {
    return this.onMessage(raw);
  }

  private async onMessage(raw: unknown): Promise<void> {
    const m = decodeWebviewMessage(raw);
    if (!m) { this.dropped++; this.d.log("control center: a malformed page message was dropped"); return; }
    this.handled++;
    switch (m.type) {
      case "ready": this.show(); return;
      case "navigate": this.navigate(m.route); return;
      case "filter":
        if (this.route === "tools.activity") { this.d.trace.setFilter({ text: m.value }); return; }
        this.view = this.route === "settings" ? { ...this.view, settingsQuery: m.value } : { ...this.view, activityFilter: m.value };
        this.post(false);
        return;
      case "form.submit": await this.submit(m); return;
      case "form.cancel": this.post(true); return;
      case "action": await this.act(m.action, m.target); return;
    }
  }

  private async submit(m: FormSubmit): Promise<void> {
    const result = await this.d.forms.submit(m);
    // The result goes first, so the page settles its draft before the fresh values arrive.
    void this.panel?.webview.postMessage(result satisfies HostMessage);
    await this.d.store.fetch(topicsFor(this.route, this.view)).catch(() => undefined);
    this.post(true);
  }

  /** The Activity explorer's own controls: they change the feed (selection, filter, pause, paging), never the workspace. */
  private traceUi(ui: string, target: string | undefined): boolean {
    const tunnel = this.d.trace;
    const known = (span: string): boolean => { const v = tunnel.view(); return v.rows.some((r) => r.spanId === span) || v.detail?.children.some((r) => r.spanId === span) === true || v.detail?.call.spanId === span; };
    switch (ui) {
      case "select-trace":
        if (target !== undefined && known(target)) tunnel.select(target); else this.notice("error", t("ui.control_center.that_item_is_no_longer_available"));
        return true;
      case "trace-tab": if (isTraceTab(target)) tunnel.setTab(target); return true;
      case "trace-status": if (isStatusFilter(target)) tunnel.setFilter({ status: target }); return true;
      case "trace-scope": if (target === "workspace" || target === "all") tunnel.setFilter({ scope: target }); return true;
      case "trace-live": if (target === "pause") tunnel.pause(); else if (target === "resume") tunnel.resume(); return true;
      case "trace-more": void tunnel.loadMore(); return true;
      default: return false;
    }
  }

  private async act(action: ActionId, target: string | undefined): Promise<void> {
    const spec = ACTIONS[action];
    const st = this.d.store.state();
    if (spec.kind === "ui") {
      if (this.traceUi(spec.ui, target)) return;
      const next = applyUi(spec.ui, target, st, this.view);
      if (next) {
        this.view = next;
        if (spec.ui === "select-agent") this.route = "agents";
        if (spec.ui === "select-managed") { this.d.store.setManagedSelected(next.selectedManaged); await this.d.store.fetch(["managedDetail"]).catch(() => undefined); }
        if (spec.ui === "oauth-page") { this.d.store.setOAuthOffset(next.oauthOffset); await this.d.store.fetch(["oauthGrants"]).catch(() => undefined); }
        if (spec.ui === "telegram-tab") { this.show(); return; }
        if (spec.ui === "telegram-activity-page") {
          const page = st.telegramActivity;
          this.d.store.setTelegramBefore(target === "older" ? page?.nextBefore : undefined);
          await this.d.store.fetch(["telegramActivity"]).catch(() => undefined);
        }
        this.post(true);
      }
      else this.notice("error", t("ui.control_center.that_item_is_no_longer_available"));
      return;
    }
    let arg: string | undefined;
    if ("target" in spec) {
      if (!target || !knownTarget(spec.target, spec.command, target, st)) { this.notice("error", t("ui.control_center.that_item_is_no_longer_available_2")); void this.d.store.fetch(topicsFor(this.route, this.view)); return; }
      arg = target;
    }
    try {
      await (arg === undefined ? this.d.run(spec.command) : this.d.run(spec.command, arg));
    } catch (e) {
      this.notice("error", t("ui.control_center.could_not_complete_that", { detail: e instanceof Error ? e.message : t("common.request_failed") }));
    }
    await this.d.store.fetch(topicsFor(this.route, this.view)).catch(() => undefined);
    this.post(true);
  }

  dispose(): void {
    const p = this.panel;
    this.release();
    p?.dispose();
  }
}
