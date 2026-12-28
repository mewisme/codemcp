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
import { brandTabIcon } from "./branding.js";
import { devPageHtml, webviewDevOrigin } from "./webview-dev.js";
import { isRunId } from "./subagent.js";
import { ACTIONS, isDetailRoute, isRoute, type ActionId, type DetailRoute, type Route } from "./presentation/actions.js";
import type { HostMessage } from "./presentation/blocks.js";
import { applyEndpointsNav } from "./presentation/endpoints-page.js";
import { freshView, pageOf, topicsFor, type ViewState } from "./presentation/pages.js";
import { ACTIVITY_TOPICS } from "./presentation/activity-status.js";
import { detailShell, shellOf } from "./presentation/shell.js";
import { decodeWebviewMessage } from "./presentation/protocol.js";
import type { PresentationStore, Topic } from "./presentation/store.js";
import { applyUi, targetArg } from "./presentation/targets.js";
import { FORM_OF_TAB, isConnTab } from "./presentation/connections-page.js";
import { isOpTab } from "./presentation/pages-core.js";
import { channelName, isMcpChannel, type CopyResult, type McpChannel } from "./presentation/mcp-url.js";
import { isAuthTab } from "./presentation/oauth-page.js";
import type { TokensView } from "./presentation/tokens-page.js";
import { tokenErrorText, type TokensActionId, type TokensFlow } from "./tokens-flow.js";
import { saveAuthPolicy, type AuthPolicyDeps, type AuthSaveOutcome } from "./auth-policy-flow.js";
import type { AuthSave } from "./auth-policy-messages.js";
import { isSubagentTab } from "./presentation/subagent-page.js";
import { WORKLOADS, type Workload } from "./model-api.js";
import { isBrowserTab } from "./presentation/browser-page.js";
import { isCapTab } from "./presentation/capabilities-page.js";
import { isTelegramTab } from "./presentation/telegram-page.js";
import { isPlanId } from "./plans.js";
import type { PairingView } from "./telegram.js";
import { SETTINGS_FORMS } from "./presentation/settings-page.js";
import type { FormHost } from "./forms/host.js";
import { isStatusFilter, isTraceTab, type TraceFeed } from "./trace-feed.js";
import type { FormPick, FormSubmit, ResolvedForm } from "./forms/types.js";
import { draftBlocks, placeDrafts } from "./editors/drafts-block.js";
import { savedRow, type SavedObject } from "./presentation/saved-row.js";
import type { EditorService } from "./editors/service.js";
import { pickKindOf, refusedFormId } from "./forms/decode.js";
import { nativeDialogs } from "./flow-vscode.js";
import { askEach, currentSurface, PageDialogs, runWithSurface, type DialogSurface, type FieldsRequest, type InputRequest } from "./page-dialogs.js";

const isWorkload = (v: string | undefined): v is Workload => (WORKLOADS as readonly (string | undefined)[]).includes(v);

export const CONTROL_CENTER_TYPE = "codemcp.controlCenter";
/** The tab that shows the details of one item (a tool call) opened from a table row. Never restored on reload. */
export const DETAIL_TYPE = "codemcp.detail";
const TARGET = /^[A-Za-z0-9._:-]{1,80}$/;

export interface ControlCenterDeps {
  store: PresentationStore;
  extensionUri: vscode.Uri;
  log(line: string): void;
  /** Runs an extension command by id (the same ones the sidebar and the Command Palette use). */
  run(command: string, ...args: unknown[]): Thenable<unknown>;
  /** Opens the details tab for one item chosen in a table (only the Control Center itself uses this). */
  openDetail?(route: DetailRoute, target: string): void;
  /** Opens a page in the Control Center itself (only the details tab uses this: it shows nothing but its item). */
  openMain?(route: Route): void;
  /** Resolves forms and applies saves; the page never reaches settings or secrets any other way. */
  forms: FormHost;
  /** The live call history the Activity page shows; the page only asks it to select, filter, pause or page. */
  trace: TraceFeed;
  /** The Telegram pairing code, which never enters the shared state: held only while the Pairing section is on screen. */
  telegram: TelegramPairingSource;
  /** The form editor tabs: pages list their drafts and resume or discard them. */
  editors: EditorService;
  /** The Bearer tokens tab's buttons. */
  tokens: TokensFlow;
  /** What saving the authentication switches calls; its confirmation is asked on this page. */
  authPolicy: AuthPolicyDeps;
}

/** Where the Pairing section gets the live code and its QR picture. */
export interface TelegramPairingSource {
  /** The live session as last fetched, or undefined (none, expired, or nobody is watching). */
  pairing(): PairingView | undefined;
  /** Starts keeping the session fresh; disposing the last hold drops it. */
  watchPairing(): { dispose(): void };
}

/** The page marks its own loading view as busy; the shell must not, or everything drawn into it later would stay in a busy tree. */
export function pageHtml(webview: Pick<vscode.Webview, "cspSource" | "asWebviewUri">, uri: (...p: string[]) => vscode.Uri, nonce: string, lang = "en"): string {
  const dev = webviewDevOrigin();
  if (dev !== undefined) return devPageHtml({ origin: dev, nonce, lang, title: t("ui.control_center.codemcp_control_center"), entry: "/src/webview/control-center.tsx", body: `<div id="app"><p>${escapeHtml(t("common.loading"))}</p></div>` });
  const css = webview.asWebviewUri(uri("dist", "app", "assets", "control-center.css"));
  const js = webview.asWebviewUri(uri("dist", "app", "control-center.js"));
  // Local assets only: the page needs no network, no eval and no inline script. Style nonce covers the few libraries that add a <style> element.
  const csp = [`default-src 'none'`, `style-src ${webview.cspSource} 'nonce-${nonce}'`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`, `img-src ${webview.cspSource} data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(t("ui.control_center.codemcp_control_center"))}</title><link rel="stylesheet" href="${css}"></head>
<body><div id="app"><p>${escapeHtml(t("common.loading"))}</p></div>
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
  /** The questions of the commands and saves this page starts are asked on the page while it is visible. */
  private readonly dialogs = new PageDialogs({
    post: (m) => { try { void this.panel?.webview.postMessage(m satisfies HostMessage); } catch { /* the tab was disposed under a running command: the dialog falls back to the native one */ } },
    visible: () => this.isVisible(),
    native: nativeDialogs,
    copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
    keepText: true,
  });
  /** Settles when the page next reports ready (or the tab goes away). */
  private waitingForPage: (() => void)[] = [];

  /** `main` is the Control Center; `detail` is the tab of one item, which shows one detail route and nothing else. */
  constructor(private readonly d: ControlCenterDeps, private readonly kind: "main" | "detail" = "main") {
    if (kind === "detail") this.route = "tools.call";
  }

  private savingAuth = false;

  /** What a form editor just saved, until the person does something else here or leaves the tab that showed it. */
  private saved: (SavedObject & { seq: number; row?: string; sent?: true }) | undefined;
  private savedSeq = 0;

  /** Counts the times a page was asked for, also the one already shown: the page leaves "Find a page" for each. */
  private visits = 0;

  /** Shows what an editor saved and moves focus to its row. The person's filters are left as they are. */
  reveal(route: Route, tab?: string, id?: string): void {
    if (id !== undefined && this.kind === "main") this.saved = { route, ...(tab !== undefined ? { tab } : {}), id, seq: ++this.savedSeq };
    this.view = { ...this.view, draftsPage: undefined };
    this.open(route, tab);
  }

  /** Finds the saved object's row once the page's facts hold it, and opens what lists it. */
  private locateSaved(): { row: string; seq: number } | undefined {
    const saved = this.saved;
    if (!saved || saved.route !== this.route) return undefined;
    if (saved.row === undefined) {
      const found = savedRow(saved, this.d.store.state(), this.view);
      if (!found) return undefined;
      saved.row = found.row;
      if (found.view) this.view = { ...this.view, ...found.view };
    }
    saved.sent = true;
    return { row: saved.row, seq: saved.seq };
  }

  /** The server the Capabilities page shows open the next time it is drawn. */
  selectCapServer(alias: string): void {
    this.view = { ...this.view, capSelected: alias };
  }

  /** Opens or reveals the tab. `route` and `target` come from callers outside this class and are validated here. */
  open(route?: unknown, target?: unknown): void {
    if (this.kind === "detail") {
      if (!isDetailRoute(route) || typeof target !== "string") return;
      if (!TARGET.test(target)) return;
      this.d.trace.open(target);
      this.route = route;
    } else {
      // A detail route is only ever shown by the details tab.
      if (isRoute(route) && !isDetailRoute(route)) {
        if (route !== this.route || (isAuthTab(target) && target !== this.view.authTab)) this.forgetSavedToken();
        this.route = route;
        this.visits++;
      }
    }
    if (this.route === "connections" && isConnTab(target)) this.view = { ...this.view, connTab: target };
    if (this.route === "operations" && isOpTab(target)) this.view = { ...this.view, opTab: target };
    if (this.route === "subagent" && isSubagentTab(target)) this.view = { ...this.view, subagentTab: target };
    else if (this.route === "subagent" && isRunId(target)) this.selectRun(target);
    // What a form editor just saved (a profile or a saved gateway), in the same words as the page's own links.
    else if (this.route === "subagent" && typeof target === "string") this.view = { ...this.view, ...applyEndpointsNav(target, this.d.store.state()) };
    if (this.route === "browser" && isBrowserTab(target)) this.view = { ...this.view, browserTab: target };
    if (this.route === "authentication" && isAuthTab(target)) this.view = { ...this.view, authTab: target };
    if (this.route === "telegram" && isTelegramTab(target)) this.view = { ...this.view, telegramTab: target };
    if (this.route === "plans" && isPlanId(target)) this.selectPlan(target);
    if (this.route === "capabilities" && isCapTab(target)) this.view = { ...this.view, capTab: target };
    if (typeof target === "string") this.view = { ...this.view, reveal: (this.view.reveal ?? 0) + 1 };
    if (this.panel) {
      try { this.panel.reveal(undefined, false); this.show(); return; } catch { this.release(); }
    }
    this.attach(vscode.window.createWebviewPanel(this.kind === "detail" ? DETAIL_TYPE : CONTROL_CENTER_TYPE, "CodeMCP", { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, this.options()));
  }

  /** Restores the tab after a window reload: only the section is remembered, nothing else is stored in the page. */
  deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Thenable<void> {
    // A tab opened since then stays as it is: the old one's section must not replace what it shows.
    if (this.panel) { panel.dispose(); return Promise.resolve(); }
    const route: unknown = typeof state === "object" && state !== null ? Reflect.get(state, "route") : undefined;
    if (isRoute(route) && !isDetailRoute(route)) this.route = route;
    try {
      panel.webview.options = this.options();
      this.attach(panel);
    } catch { this.release(); }
    return Promise.resolve();
  }

  private options(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return { enableScripts: true, enableCommandUris: false, enableForms: false, retainContextWhenHidden: false, localResourceRoots: [vscode.Uri.joinPath(this.d.extensionUri, "media"), vscode.Uri.joinPath(this.d.extensionUri, "dist", "app")] };
  }

  private attach(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    // Registered first: a panel that dies while it is being set up must still clear `this.panel`.
    this.subs.push(panel.onDidDispose(() => this.release()));
    panel.title = "CodeMCP";
    brandTabIcon(panel, this.d.extensionUri);
    panel.webview.html = pageHtml(panel.webview, (...p) => vscode.Uri.joinPath(this.d.extensionUri, ...p), randomBytes(16).toString("base64"), displayLanguage());
    this.watch = this.d.store.watch(panel.visible ? this.watched() : []);
    this.syncHold();
    this.subs.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => { void this.onMessage(raw); }),
      panel.onDidChangeViewState(() => { if (!panel.visible) { this.dialogs.hide(); if (this.saved?.sent) this.saved = undefined; } this.watch?.set(panel.visible ? this.watched() : []); this.syncHold(); if (panel.visible) { void this.d.store.fetch(topicsFor(this.route, this.view)); this.post(true); } }),
      this.d.store.onDidChange(() => this.schedule()),
    );
  }

  private pageArrived(): void {
    for (const done of this.waitingForPage.splice(0)) done();
  }

  /**
   * A question for text of several lines. The editor's own input box has a single line, so a command run from anywhere else
   * (the Command Palette, the sidebar) opens this tab and asks on it; the typed text survives switching away and back.
   */
  async askText(o: InputRequest): Promise<string | undefined> {
    return (currentSurface() ?? await this.pageSurface()).input(o);
  }

  /** Several ordinary fields of one question: one dialog here, wherever the command was run from. */
  async askFields(o: FieldsRequest): Promise<string[] | undefined> {
    const surface = currentSurface() ?? await this.pageSurface();
    return surface.fields?.(o) ?? askEach(surface, o);
  }

  /** The dialogs of this tab, opened first when it is not on screen. */
  private async pageSurface(): Promise<DialogSurface> {
    if (!this.isVisible()) {
      const arrived = new Promise<void>((resolve) => { this.waitingForPage.push(resolve); });
      this.open();
      await arrived;
    }
    return this.dialogs.surface;
  }

  /** Whether the tab is on screen. A tab disposed under a running task reads as not visible (the getter throws). */
  private isVisible(): boolean {
    try { return this.panel?.visible === true; } catch { return false; }
  }

  private release(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    this.watch?.dispose();
    this.watch = undefined;
    this.pairingHold?.dispose();
    this.pairingHold = undefined;
    this.dialogs.closeAll();
    this.pageArrived();
    for (const s of this.subs) s.dispose();
    this.subs = [];
    if (this.kind === "detail" && this.route === "tools.call") this.d.trace.select(undefined);
    this.panel = undefined;
    this.lastSig = "";
  }

  /** What is polled while the tab is on screen: the page's topics, plus the header's status on every page but a details tab. */
  private watched(): Topic[] {
    const page = topicsFor(this.route, this.view);
    return this.kind === "detail" ? page : [...new Set([...page, ...ACTIVITY_TOPICS])];
  }

  private show(): void {
    this.watch?.set(this.watched());
    this.syncHold();
    void this.d.store.fetch(topicsFor(this.route, this.view));
    this.post(true);
  }

  /** The pairing code is fetched only while the Pairing section is on screen and visible; it is dropped the moment it is not. */
  private syncHold(): void {
    const needed = this.isVisible() && this.route === "telegram" && this.view.telegramTab === "pairing";
    if (needed && this.pairingHold === undefined) this.pairingHold = this.d.telegram.watchPairing();
    else if (!needed && this.pairingHold !== undefined) { this.pairingHold.dispose(); this.pairingHold = undefined; }
  }

  /** Coalesces bursts of changes into one redraw. */
  private schedule(): void {
    if (!this.isVisible() || this.pending) return;
    this.pending = setTimeout(() => { this.pending = undefined; this.post(false); }, 80);
  }

  private post(force: boolean): void {
    this.chain = this.chain.then(() => this.send(force)).catch((e: unknown) => { this.d.log(`control center: redraw failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`); });
  }

  /** The forms the current page shows, resolved now (values, origins, whether a secret is stored; never a secret value). */
  private async formsFor(route: Route, view: ViewState): Promise<Map<string, ResolvedForm>> {
    const ids: string[] = route === "connections" ? [FORM_OF_TAB[view.connTab]].flatMap((x) => (x ? [x] : [])) : route === "settings" ? [...SETTINGS_FORMS] : route === "runtimes" ? ["settings.runtimes"] : route === "browser" ? (view.browserTab === "settings" ? ["settings.camoufox"] : []) : [];
    const out = new Map<string, ResolvedForm>();
    // Settings summarises the Named Tunnel from its saved values, whatever is searched for.
    if (route === "settings") ids.push("connection.named");
    for (const id of ids) { const f = await this.d.forms.resolve(id, route === "settings" && id !== "connection.named" ? view.settingsQuery : ""); if (f) out.set(id, f); }
    return out;
  }

  private async send(force: boolean): Promise<void> {
    if (!this.isVisible()) return;
    const route = this.route;
    const focus = this.locateSaved();
    const view = this.view;
    const forms = await this.formsFor(route, view);
    const panel = this.panel;
    if (!panel || !this.isVisible()) return;
    const st = this.d.store.state();
    const shell = this.kind === "detail" ? detailShell() : shellOf(st, route);
    const page = pageOf(route, st, view, forms, route === "telegram" && view.telegramTab === "pairing" ? { pairing: this.d.telegram.pairing() } : {});
    const tab = route === "connections" ? view.connTab : route === "authentication" ? view.authTab : route === "subagent" ? view.subagentTab : route === "capabilities" ? view.capTab : undefined;
    if (this.kind === "main") placeDrafts(page.blocks, draftBlocks(this.d.editors.draftsFor(route, tab), this.d.editors.allDrafts(), Date.now(), view.draftsPage));
    if (focus) page.focus = focus;
    page.visit = this.visits;
    const sig = JSON.stringify([shell, page]);
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;
    if (this.kind === "detail") panel.title = `CodeMCP: ${page.title}`.slice(0, 80);
    void panel.webview.postMessage({ type: "state", seq: ++this.seq, shell, page } satisfies HostMessage);
  }

  /** A setting or a secret changed outside this page: forms are re-read on the next redraw (an edited field is never overwritten there). */
  formsChanged(): void { this.schedule(); }

  private notice(level: "info" | "error", text: string): void {
    void this.panel?.webview.postMessage({ type: "notice", level, text: sanitizeDiagnostic(text).slice(0, 300) } satisfies HostMessage);
  }

  /** A token an editor saved is listed past the filter only until its tab is left. */
  private forgetSavedToken(): void {
    if (this.view.tokens.saved) this.view = { ...this.view, tokens: { filter: this.view.tokens.filter } };
  }

  private navigate(route: Route): void {
    if (isDetailRoute(route)) return;
    if (this.kind === "detail") { this.d.openMain?.(route); return; }
    this.route = route;
    this.visits++;
    this.forgetSavedToken();
    this.view = { ...this.view, draftsPage: undefined };
    this.show();
  }

  private selectRun(id: string | undefined): void {
    this.view = { ...this.view, selectedRun: id, ...(id !== undefined ? { subagentTab: "runs" as const } : {}) };
    this.d.store.setRunSelected(id);
  }

  private selectPlan(id: string | undefined): void {
    this.view = { ...this.view, selectedPlan: id, planTab: "draft" };
    this.d.store.setPlanSelected(id);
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
    if (!m) {
      this.dropped++;
      this.d.log("control center: a malformed page message was dropped");
      // The form waits for an answer to its save; without one it stays locked.
      const formId = refusedFormId(raw);
      if (formId !== undefined) void this.panel?.webview.postMessage({ type: "form.result", formId, ok: false, message: t("forms.host.could_not_save_something_went_wrong"), applied: [], failed: {}, conflicts: [], fieldErrors: {} } satisfies HostMessage);
      return;
    }
    this.handled++;
    // Something the person did: the just-saved row is no longer what they are after.
    if (m.type === "navigate" || m.type === "filter" || m.type === "action" || m.type === "form.submit") this.saved = undefined;
    switch (m.type) {
      case "ready": this.dialogs.resume(); this.show(); this.pageArrived(); return;
      case "navigate": this.navigate(m.route); return;
      case "filter":
        if (this.route === "tools.activity") { this.d.trace.setFilter({ text: m.value }); return; }
        this.view = this.route === "settings" ? { ...this.view, settingsQuery: m.value } : this.route === "capabilities" ? { ...this.view, capQuery: m.value } : this.route === "subagent" ? { ...this.view, runQuery: m.value } : this.view;
        this.post(false);
        return;
      case "form.submit": await this.submit(m); return;
      case "auth.save": await this.saveAuth(m); return;
      case "form.cancel": this.post(true); return;
      case "form.pick": await this.pick(m); return;
      case "action": await this.act(m.action, m.target); return;
      case "dialog.confirm":
      case "dialog.input":
      case "dialog.fields":
      case "dialog.edit":
      case "dialog.pick":
      case "dialog.copy": this.dialogs.answer(m); return;
    }
  }

  /** Opens the editor's own file or folder dialog for a path field; only a path the person chose goes back, and it is still checked at save. */
  private async pick(m: FormPick): Promise<void> {
    const kind = pickKindOf(m.formId, m.fieldId);
    if (kind === undefined) return;
    const chosen = await vscode.window.showOpenDialog({ canSelectFiles: kind === "file", canSelectFolders: kind === "folder", canSelectMany: false, openLabel: t("ui.control_center.select") });
    const uri = chosen?.[0];
    if (uri === undefined) return;
    void this.panel?.webview.postMessage({ type: "form.picked", formId: m.formId, fieldId: m.fieldId, value: uri.scheme === "file" ? uri.fsPath : uri.path } satisfies HostMessage);
  }

  private async submit(m: FormSubmit): Promise<void> {
    const result = await runWithSurface(this.dialogs.surface, () => this.d.forms.submit(m));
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
        if (target !== undefined && known(target)) { if (this.kind === "main") this.d.openDetail?.("tools.call", target); else tunnel.select(target); } else this.notice("error", t("ui.control_center.that_item_is_no_longer_available"));
        return true;
      case "trace-tab": if (isTraceTab(target)) tunnel.setTab(target); return true;
      case "trace-status": if (isStatusFilter(target)) tunnel.setFilter({ status: target }); return true;
      case "trace-scope": if (target === "workspace" || target === "all") tunnel.setFilter({ scope: target }); return true;
      case "trace-live": if (target === "pause") tunnel.pause(); else if (target === "resume") tunnel.resume(); return true;
      case "trace-more": void (target === "newest" ? tunnel.loadNewest() : tunnel.loadMore()); return true;
      default: return false;
    }
  }

  /** Saves the authentication switches: preview, the person's confirmation, then apply; the page hears how it ended. */
  private async saveAuth(m: AuthSave): Promise<void> {
    if (this.savingAuth) return;
    this.savingAuth = true;
    let outcome: AuthSaveOutcome;
    try {
      outcome = await runWithSurface(this.dialogs.surface, () => saveAuthPolicy(this.d.authPolicy, m, m.revision));
    } finally { this.savingAuth = false; }
    this.view = { ...this.view, authForm: {
      attempt: (this.view.authForm?.attempt ?? 0) + 1,
      ...(outcome.status === "declined" ? { declined: true as const } : {}),
      ...(outcome.status === "failed" ? { error: outcome.error } : {}),
    } };
    this.post(true);
  }

  /** Runs one operation of the tokens tab (its questions are asked on this page) and redraws with what the gateway now says. */
  private async runTokens(run: () => Promise<TokensView | undefined>): Promise<void> {
    try {
      const next = await runWithSurface(this.dialogs.surface, run);
      if (next) this.view = { ...this.view, tokens: next };
      else this.notice("error", t("ui.control_center.that_item_is_no_longer_available"));
    } catch (e) {
      this.notice("error", tokenErrorText(e));
    }
    await this.d.store.fetch(["tokens"]).catch(() => undefined);
    this.post(true);
  }

  /** The host resolves the address at this moment; the page only names the channel and hears whether it was written. */
  private async copyUrl(channel: McpChannel): Promise<void> {
    try {
      const r = (await this.d.run("_codemcp.copyMcpUrl", channel)) as CopyResult;
      if (r.ok) this.notice("info", t("ui.control_center.copied_the_mcp_url", { channel: channelName(channel) }));
      else this.notice("error", t("ui.control_center.the_url_was_not_copied", { channel: channelName(channel), reason: r.reason }));
    } catch (e) {
      this.notice("error", t("ui.control_center.could_not_complete_that", { detail: e instanceof Error ? e.message : t("common.request_failed") }));
    }
    this.post(true);
  }

  private async act(action: ActionId, target: string | undefined): Promise<void> {
    const spec = ACTIONS[action];
    const st = this.d.store.state();
    if (spec.kind === "ui") {
      if (this.traceUi(spec.ui, target)) return;
      if (spec.ui === "copy-mcp-url") { if (isMcpChannel(target)) await this.copyUrl(target); return; }
      if (spec.ui === "editor") {
        if (action === "ui.named.edit") {
          await runWithSurface(this.dialogs.surface, () => this.d.editors.open("named", { id: "named", ...(target !== undefined ? { field: target } : {}) }));
          return;
        }
        if (target !== undefined && action === "ui.editor.resume") await runWithSurface(this.dialogs.surface, () => this.d.editors.resume(target));
        else if (action === "ui.editor.routing") { if (isWorkload(target)) await runWithSurface(this.dialogs.surface, () => this.d.editors.open("routing", { id: target, scope: target })); }
        else if (action === "ui.editor.drafts") this.view = { ...this.view, draftsPage: target === "here" ? undefined : Number(target) || 0 };
        else if (target !== undefined) await runWithSurface(this.dialogs.surface, () => this.d.editors.discard(target));
        this.post(true);
        return;
      }
      if (spec.ui === "tokens") {
        // Listed once on request: ask the page to move to it again now that it can be.
        const once = action === "ui.tokens.showSaved" ? this.view.tokens.saved?.id : undefined;
        if (once !== undefined) this.saved = { route: "authentication", tab: "tokens", id: once, row: `token.${once}`, seq: ++this.savedSeq };
        await this.runTokens(() => this.d.tokens.act(action as TokensActionId, target, this.view.tokens));
        return;
      }
      const next = applyUi(spec.ui, target, st, this.view);
      if (next) {
        const leftAuthTab = next.authTab !== this.view.authTab;
        const before = topicsFor(this.route, this.view);
        this.view = next;
        if (leftAuthTab) this.forgetSavedToken();
        // Choosing a tab from elsewhere (a diagnostics row, the activity panel) also opens its page.
        const tabRoute = spec.ui === "operation-tab" ? "operations" : spec.ui === "subagent-tab" ? "subagent" : spec.ui === "connections-tab" ? "connections" : undefined;
        if (tabRoute !== undefined && this.route !== tabRoute) { this.route = tabRoute; this.show(); return; }
        if (spec.ui === "subagent-run") { this.route = "subagent"; this.d.store.setRunSelected(next.selectedRun); this.show(); return; }
        if (spec.ui === "select-plan") { this.d.store.setPlanSelected(next.selectedPlan); this.show(); return; }
        if (spec.ui === "oauth-page") { this.d.store.setOAuthOffset(next.oauthOffset); await this.d.store.fetch(["oauthGrants"]).catch(() => undefined); }
        if (spec.ui === "telegram-tab" || spec.ui === "subagent-tab" || spec.ui === "endpoints-nav" || spec.ui === "browser-tab" || spec.ui === "capabilities-tab") { this.show(); return; }
        // Any other choice that needs other facts (a server or a definition opened from another section) loads and watches them.
        const needed = topicsFor(this.route, next);
        if (needed.length !== before.length || needed.some((item) => !before.includes(item))) { this.show(); return; }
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
      arg = target ? targetArg(spec.target, spec.command, target, st) : undefined;
      if (arg === undefined) { this.notice("error", t("ui.control_center.that_item_is_no_longer_available_2")); void this.d.store.fetch(topicsFor(this.route, this.view)); return; }
    }
    try {
      await runWithSurface(this.dialogs.surface, () => (arg === undefined ? this.d.run(spec.command) : this.d.run(spec.command, arg)));
    } catch (e) {
      this.notice("error", t("ui.control_center.could_not_complete_that", { detail: e instanceof Error ? e.message : t("common.request_failed") }));
    }
    await this.d.store.fetch(topicsFor(this.route, this.view)).catch(() => undefined);
    // A plan that was just deleted is no longer open.
    if (action === "plans.delete" && arg !== undefined && this.view.selectedPlan === arg && this.d.store.state().plans?.some((p) => p.planId === arg) === false) { this.selectPlan(undefined); this.show(); return; }
    this.post(true);
  }

  dispose(): void {
    const p = this.panel;
    this.release();
    p?.dispose();
  }
}

/** The Control Center and the details tab, each able to open the other. */
export function controlCenters(d: Omit<ControlCenterDeps, "openDetail" | "openMain">): { center: ControlCenter; detail: ControlCenter } {
  const center: ControlCenter = new ControlCenter({ ...d, openDetail: (route, target) => { detail.open(route, target); } });
  const detail: ControlCenter = new ControlCenter({ ...d, openMain: (route) => { center.open(route); } }, "detail");
  return { center, detail };
}
