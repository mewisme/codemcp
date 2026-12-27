import * as vscode from "vscode";
import { openChangeDiff } from "./change-diff.js";
import { changeKey } from "./presentation/wire-ids.js";
import { terminalManager } from "../workspace/editor.js";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import type { Approvals } from "./approvals.js";
import { cancelAgent, deleteAgent, copyResult, showAgents, type ManagedFlowDeps } from "./managed-flow.js";
import { isManagedAgentId } from "./managed.js";
import { vscodeManagedFlowUi } from "./managed-vscode.js";
import { registerBackendsCommands, vscodeBackendsFlowUi } from "./backends-vscode.js";
import { registerBrowserHubCommands, vscodeBrowserHubUi } from "./browser-hub-vscode.js";
import type { BrowserHubDeps } from "./browser-hub-flow.js";
import type { BackendsFlowDeps } from "./backends-flow.js";
import type { EndpointCredentials } from "./endpoint-credentials.js";
import type { CapabilitySecretFacts } from "./capability-vscode.js";
import { copyUrl, deleteClient, deleteRevokedGrant, disableOAuth, enableOAuth, reviewPending, revokeAll, revokeGrant, setPublicUrl, showClients, switchIngress, testConnection, type OAuthFlowDeps } from "./oauth-flow.js";
import type { OAuthConsent } from "./oauth-consent.js";
import { CLIENT_ID, GRANT_ID } from "./oauth.js";
import { vscodeOAuthFlowUi } from "./oauth-vscode.js";
import { createOAuthClientAdapter } from "./editors/kinds/oauth-client.js";
import { registerFormEditors } from "./editors/vscode.js";
import type { EditorService } from "./editors/service.js";
import { createModelAdapter } from "./editors/kinds/model.js";
import { createGatewayAdapter } from "./editors/kinds/gateway.js";
import { createProfileAdapter } from "./editors/kinds/profile.js";
import { createRoutingAdapter } from "./editors/kinds/routing.js";
import { createNamedAdapter, enableNamedTunnel } from "./editors/kinds/named.js";
import { ControlCenter, CONTROL_CENTER_TYPE, type ControlCenterDeps } from "./control-center.js";
import { TokensFlow } from "./tokens-flow.js";
import { createBearerAdapter } from "./editors/kinds/bearer.js";
import type { TraceFeed } from "./trace-feed.js";
import type { FormHost } from "./forms/host.js";
import { aboutText, diagnosticsText, type AgentRow, type Features, type OperationView, type AccountRow } from "./models.js";
import { pageOf, freshView, topicsFor } from "./presentation/pages.js";
import { isModeId, ROUTES, type ModeId } from "./presentation/actions.js";
import { agentSummary, approvalsWaiting, modeWords, operationRow, operationsView, policyView, taskTitle } from "./presentation/selectors.js";
import { inspectSection, sidebarModel, type SidebarSection } from "./presentation/sidebar.js";
import { SidebarView, SIDEBAR_VIEW_ID } from "./sidebar-view.js";
import { providerName } from "./presentation/copy.js";
import { PresentationStore, TELEGRAM_TOPICS, TOPICS, type Topic } from "./presentation/store.js";
import type { TelegramClient } from "./telegram.js";
import type { TelegramCredential } from "./telegram-credential.js";
import type { PairingFeed } from "./telegram-pairing.js";
import type { TelegramReview } from "./telegram-review.js";
import { registerTelegramCommands, vscodeTelegramFlowUi } from "./telegram-vscode.js";
import type { LocalAssetFacts } from "./camoufox-assets.js";
import { runtimeAction, type LocalAssets, type RuntimesFlowDeps } from "./runtimes-flow.js";
import type { RuntimeAction } from "../workspace/runtimes-facts.js";
import { chooseMode, setMode, stopOperation, type FlowDeps as OpsFlowDeps } from "./operations-flow.js";
import { choosePick, confirmPick, pickItem, vscodeFlowUi } from "./flow-vscode.js";
import { registerLogs } from "./logs.js";
import type { Snapshot } from "./status.js";
import { closeFinishedChats, copyPrompt, openPrivateChat, pasteReply, accountDisconnect, accountDone, accountForget, accountLogin, accountVerify, type FlowDeps, type AccountRef, type TaskRef } from "./task-flow.js";

export interface PanelDeps {
  snapshot(): Snapshot;
  /** Request to the gateway over this window's IPC link. */
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Request to this window's workspace host. */
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The Camoufox program this half downloads: its row on the Runtimes page and the buttons of that row. */
  camoufox: LocalAssets & { facts(): Promise<LocalAssetFacts> };
  identity(): string | undefined;
  approvals(): Approvals | undefined;
  /** The consent requests waiting in this window. */
  oauthConsent: OAuthConsent;
  features(): Features;
  /** Telegram: the gateway client, the bot token, the live pairing code and the review pages of this window. */
  telegram: { client: TelegramClient; credential: TelegramCredential; pairing: PairingFeed; review: TelegramReview };
  /** The API keys and header values of model endpoints (secret storage here, gateway memory there). */
  endpointCredentials: EndpointCredentials;
  /** Which upstream servers have a stored credential (names only). */
  capabilities: { secretFacts(): CapabilitySecretFacts; registerForms(editors: EditorService, select: (alias: string) => void): void };
  log(line: string): void;
  extensionUri: vscode.Uri;
  /** The viewer tab of a browser session (created only by it, for a session the Browser hub listed). */
  viewer: { show(sessionId: string): void };
  /** The editable forms of the Control Center (settings and secrets behind trusted ports). */
  forms: FormHost;
  /** The live call history of the Activity page. */
  trace: TraceFeed;
  /** Called when a fact the status bar shows (mode, operations, approvals) may have changed. */
  onFacts?(): void;
}


/** Tasks whose chat tab was already closed after they ended. */
const closedChats = new Set<string>();

const err = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));

/** An id passed by a sidebar action or a button (a string), by a row with a `ref`, or by nobody (a Command Palette run). */
function idOf(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (typeof arg === "object" && arg !== null) {
    const ref: unknown = Reflect.get(arg, "ref");
    if (typeof ref === "string") return ref;
  }
  return undefined;
}

/** Registers the sidebar view, the Control Center and the commands behind both. */
export function registerPanels(context: vscode.ExtensionContext, d: PanelDeps): { refresh(): void; model(name: string): Promise<unknown>; stats(): Record<string, number>; message(raw: unknown): Promise<unknown>; force: PresentationStore["force"]; ops: OpsFlowDeps; statusLines(): string[]; formsChanged(): void; telegramChanged(): void; pairingChanged(): void; endpointSecretsChanged(): void; capabilitiesChanged(): void; refreshPlans(): Promise<void> } {
  let pageHold: { dispose(): void } | undefined;
  const store = new PresentationStore({
    snapshot: d.snapshot,
    gateway: d.gateway,
    host: d.host,
    localAssets: () => d.camoufox.facts(),
    identity: d.identity,
    approvals: () => ({ pending: d.approvals()?.pendingList() ?? [], history: d.approvals()?.history ?? [] }),
    features: d.features,
    oauthPending: () => d.oauthConsent.pending(),
    endpointSecrets: () => ({ saved: [...d.endpointCredentials.saved()], issues: d.endpointCredentials.issues(), orphans: d.endpointCredentials.orphans() }),
    capabilitySecrets: () => d.capabilities.secretFacts(),
    trace: () => d.trace.view(),
    traceVisible: (visible) => { if (visible) pageHold ??= d.trace.acquire(); else { pageHold?.dispose(); pageHold = undefined; } },
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log: d.log,
  });
  const SHOWS: Record<SidebarSection, Topic[]> = { workspace: ["operations", "policy", "approvals", "info", "oauth", "authPolicy", "managed"], agents: ["agents"], accounts: ["accounts"] };
  const sidebarTopics = Object.values(SHOWS).flat();
  const watch = store.watch([]);
  const sidebar = new SidebarView({
    extensionUri: d.extensionUri,
    model: () => sidebarModel(store.state()),
    run: (c) => vscode.commands.executeCommand(c.command, ...c.args),
    visible: (visible) => { watch.set(visible ? sidebarTopics : []); },
    log: d.log,
  });

  const editors = registerFormEditors({ extensionUri: d.extensionUri, log: d.log, reveal: (route, tab, id) => center.reveal(route, tab, id), changed: () => center.formsChanged() });
  d.capabilities.registerForms(editors.service, (alias) => center?.selectCapServer(alias));
  editors.service.register(createRoutingAdapter({ gateway: d.gateway, refresh: () => store.fetch(["endpoints"]) }));
  const setNamedToken = async (): Promise<void> => { await vscode.commands.executeCommand("codemcp.cloudflare.setNamedToken"); };
  editors.service.register(createNamedAdapter({
    forms: d.forms,
    setToken: setNamedToken,
    watch: (listener) => vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("codemcp.cloudflare.named")) listener(); }),
  }));
  editors.service.register(createBearerAdapter({ gateway: d.gateway, refresh: () => store.fetch(["tokens"]), now: () => Date.now(), watch: (listener) => store.onDidChange((changed) => { if (changed.has("tokens")) listener(); }) }));
  const watchEndpoints = (listener: () => void): { dispose(): void } => store.onDidChange((changed) => { if (changed.has("endpoints")) listener(); });
  const tokens = new TokensFlow({ gateway: d.gateway, confirm: confirmPick, open: (id) => editors.service.open("bearer", id === undefined ? {} : { id }), list: () => store.state().tokens });
  const centerDeps: ControlCenterDeps = { editors: editors.service, store, extensionUri: d.extensionUri, log: d.log, forms: d.forms, trace: d.trace, tokens, authPolicy: { gateway: d.gateway, confirm: confirmPick, refresh: () => store.fetch(["authPolicy", "info", "oauth", "oauthGrants", "tokens"]) }, telegram: { pairing: () => d.telegram.pairing.current(), watchPairing: () => d.telegram.pairing.watch() }, run: (command, ...args) => vscode.commands.executeCommand(command, ...args) };
  const detail = new ControlCenter(centerDeps, "detail");
  const center = new ControlCenter({ ...centerDeps, openDetail: (route, target) => detail.open(route, target) });
  const redraw = (changed: ReadonlySet<Topic | "snapshot">): void => {
    if (changed.has("snapshot") || sidebarTopics.some((item) => changed.has(item))) sidebar.refresh();
    if (changed.has("agents")) { const rows = store.state().agents; if (rows) void closeFinishedChats({ gateway: d.gateway }, rows, closedChats); }
    if (changed.has("snapshot") || changed.has("policy") || changed.has("operations") || changed.has("approvals")) d.onFacts?.();
  };
  const ops: OpsFlowDeps = {
    gateway: d.gateway,
    ui: vscodeFlowUi(),
    now: () => Date.now(),
    openOperations: () => center.open("operations"),
    refresh: () => store.fetch(["operations", "approvals", "policy"]),
  };
  let policyFor = "";

  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: err(e) })); }
  };
  const flow: FlowDeps = {
    gateway: d.gateway,
    host: d.host,
    identity: d.identity,
    ui: {
      confirm: (message, detail, button) => confirmPick(message, detail, button),
      choose: (message, detail, buttons) => choosePick(message, detail, buttons),
      paste: (title, prompt) => center.askText({ title, prompt, multiline: true, submit: t("ui.panels.send_reply") }),
      copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      info: (m) => { void vscode.window.showInformationMessage(m); },
      warn: (m) => { void vscode.window.showWarningMessage(m); },
    },
  };

  /** The task a command is about: the argument, or (from the Command Palette) the one that fits, or the user's pick. */
  const pickTask = async (arg: unknown, fits: (r: AgentRow) => boolean, title: string): Promise<AgentRow | undefined> => {
    await store.fetch(["agents"]);
    const rows = store.state().agents ?? [];
    const id = idOf(arg);
    if (id !== undefined) {
      const row = rows.find((r) => r.agentId === id);
      if (!row) throw new Error(t("ui.panels.that_chat_task_no_longer_exists"));
      return row;
    }
    const eligible = rows.filter(fits);
    if (eligible.length === 0) { void vscode.window.showInformationMessage(t("ui.panels.codemcp_no_chat_task_needs_that")); return undefined; }
    if (eligible.length === 1) return eligible[0];
    const now = Date.now();
    const pick = await pickItem(eligible.map((r) => { const s = agentSummary(r, now); return { label: s.purpose, description: `${s.status} · ${s.providerName}`, row: r }; }), { title, placeHolder: t("ui.panels.choose_a_chat_task") });
    return pick?.row;
  };
  const taskRef = (r: AgentRow): TaskRef => ({ agentId: r.agentId, provider: r.provider, attempt: r.attempt ?? 1 });
  const pickAccount = async (arg: unknown, title: string): Promise<AccountRef | undefined> => {
    await store.fetch(["accounts"]);
    const rows: AccountRow[] = store.state().accounts ?? [];
    const id = idOf(arg);
    if (id !== undefined) {
      const row = rows.find((r) => r.id === id);
      return row ? { id: row.id, name: row.name } : undefined;
    }
    if (rows.length === 0) throw new Error(t("ui.panels.the_gateway_has_not_reported_any"));
    const pick = await pickItem(rows.map((r) => ({ label: providerName(r.id), description: r.status.replace(/_/g, " "), ref: { id: r.id, name: r.name } })), { title, placeHolder: t("ui.panels.choose_an_account") });
    return pick?.ref;
  };
  const oauthFlow: OAuthFlowDeps = {
    gateway: d.gateway,
    ui: vscodeOAuthFlowUi(),
    state: () => store.state(),
    refresh: () => store.fetch(["oauth", "oauthGrants", "oauthClients", "info", "authPolicy"]),
    setTest: (r) => store.setOAuthTest(r),
    consents: d.oauthConsent,
    now: () => Date.now(),
  };
  editors.service.register(createOAuthClientAdapter({ ...oauthFlow, openSetup: () => center.open("authentication", "methods") }));
  const backendsFlow: BackendsFlowDeps = {
    gateway: d.gateway,
    ui: { ...vscodeBackendsFlowUi(), fields: (o) => center.askFields(o) },
    state: () => store.state(),
    refresh: () => store.fetch(["managed", "endpoints"]),
    credentials: d.endpointCredentials,
    openEditor: (kind, target) => editors.service.open(kind, target),
  };
  editors.service.register(createModelAdapter({ ...backendsFlow, watch: watchEndpoints }));
  editors.service.register(createProfileAdapter({ ...backendsFlow, watch: watchEndpoints, openGateway: (origin) => editors.service.open("gateway", {}, { origin }) }));
  editors.service.register(createGatewayAdapter({ ...backendsFlow, watch: watchEndpoints }));
  const browserHubFlow: BrowserHubDeps = {
    gateway: d.gateway,
    ui: vscodeBrowserHubUi(),
    state: () => store.state(),
    refresh: () => store.fetch(["browserHub"]),
    // The callers the editor has seen: recent tool calls and the owners of open sessions (a profile is shared with one of them).
    principals: () => {
      const seen = new Map<string, string>();
      for (const c of d.trace.view().rows) if (c.principal !== "") seen.set(c.principal, c.clientName ?? c.principal);
      for (const s of store.state().browserHub?.sessions ?? []) if (!seen.has(s.owner)) seen.set(s.owner, s.owner);
      return [...seen].map(([id, label]) => ({ id, label }));
    },
    setting: <T>(key: string) => vscode.workspace.getConfiguration("codemcp").get<T>(key),
    update: (key, value) => Promise.resolve(vscode.workspace.getConfiguration("codemcp").update(key, value, vscode.ConfigurationTarget.Global)),
    openViewer: (sessionId) => { d.viewer.show(sessionId); return Promise.resolve(); },
  };
  const managedFlow: ManagedFlowDeps = {
    gateway: d.gateway,
    ui: vscodeManagedFlowUi(),
    state: () => store.state(),
    refresh: () => store.fetch(["managed", "managedDetail"]),
    openAgent: (id) => detail.open("managed.detail", id),
    now: () => Date.now(),
  };
  /** The agent id a command was run with: a Control Center button's target, a sidebar row's ref, or nothing (a Command Palette run). */
  const managedId = (arg: unknown): string | undefined => { const id = idOf(arg); return id !== undefined && isManagedAgentId(id) ? id : undefined; };
  const runtimesFlow: RuntimesFlowDeps = {
    host: d.host,
    local: d.camoufox,
    ui: { confirm: (message, detail, button) => confirmPick(message, detail, button), info: (m) => { void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: m })); }, warn: (m) => { void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: m })); } },
    facts: () => store.state().runtimes,
    refresh: () => store.fetch(["runtimes", "operations"]),
  };
  /** A Runtimes & Assets command: the target is a button's id (Bun for a Command Palette run); the flow checks it against the page's facts before asking the host. */
  const runtimesCommand = (action: RuntimeAction, defaultTarget: string | undefined) => (arg?: unknown) => guard(t("ui.panels.change_the_runtimes"), async () => {
    const target = idOf(arg) ?? defaultTarget;
    if (target === undefined) throw new Error(t("ui.panels.choose_a_kernel_on_the_runtimes"));
    await runtimeAction(runtimesFlow, action, target);
  })();
  const after = (item: Topic[]) => async (): Promise<void> => { await store.fetch(item); };

  const confirmCancel = async (row: AgentRow): Promise<void> => {
    const ok = await confirmPick(t("ui.panels.cancel_the_chat_task_2", { value: taskTitle(row) }), t("ui.panels.it_stops_waiting_for_you_and"), t("common.cancel_task"));
    const identity = d.identity();
    if (ok && identity) {
      await d.host("agents.monitor", { identity, cancel: row.agentId });
      await after(["agents"])();
    }
  };
  const active = (r: AgentRow): boolean => ["queued", "starting", "working", "awaiting_login", "needs_user_action"].includes(r.state);

  registerLogs(context, { host: d.host, ui: ops.ui, refresh: () => store.fetch(["logs"]) });
  context.subscriptions.push(
    store,
    watch,
    store.onDidChange(redraw),
    center,
    detail,
    d.trace.onDidChange(() => store.noteTrace()),
    { dispose: () => { pageHold?.dispose(); pageHold = undefined; } },
    editors.disposable,
    vscode.window.registerWebviewPanelSerializer(CONTROL_CENTER_TYPE, center),
    ...registerBackendsCommands(backendsFlow, guard),
    ...registerBrowserHubCommands(browserHubFlow, guard),
    ...registerTelegramCommands({
      client: d.telegram.client,
      credential: d.telegram.credential,
      pairing: d.telegram.pairing,
      review: d.telegram.review,
      ui: vscodeTelegramFlowUi(),
      state: () => store.state(),
      refresh: (topics = TELEGRAM_TOPICS) => store.fetch(topics),
      showPairing: () => center.open("telegram", "pairing"),
      now: () => Date.now(),
    }),
    sidebar,
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebar),
    vscode.commands.registerCommand("codemcp.controlCenter.open", (route?: unknown, target?: unknown) => center.open(route, target)),
    vscode.commands.registerCommand("codemcp.views.refresh", guard(t("ui.panels.refresh"), async () => { await store.fetch([...store.watchedTopics()]); sidebar.refresh(); })),
    vscode.commands.registerCommand("codemcp.diagnostics.copy", guard(t("ui.panels.copy_diagnostics"), async () => {
      await store.fetch(["info", "accounts"]);
      await vscode.env.clipboard.writeText(diagnosticsText(store.state()));
      void vscode.window.showInformationMessage(t("ui.panels.codemcp_diagnostics_copied_no_tokens_keys"));
    })),
    vscode.commands.registerCommand("codemcp.about.show", () => center.open("about")),
    vscode.commands.registerCommand("codemcp.plans.show", () => center.open("plans")),
    vscode.commands.registerCommand("codemcp.about.copy", guard(t("ui.panels.copy_about_info"), async () => {
      await store.fetch(["info"]);
      await vscode.env.clipboard.writeText(aboutText(store.state()));
      void vscode.window.showInformationMessage(t("ui.panels.codemcp_about_info_copied_version_commit"));
    })),
    vscode.commands.registerCommand("codemcp.settings.open", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:mewisme.codemcp")),
    vscode.commands.registerCommand("codemcp.agent.cancel", (arg?: unknown) => guard(t("ui.panels.cancel_the_chat_task"), async () => { const r = await pickTask(arg, active, t("ui.panels.cancel_a_chat_task")); if (r) await confirmCancel(r); })()),
    vscode.commands.registerCommand("codemcp.agent.revive", (arg?: unknown) => guard(t("ui.panels.start_the_chat_task_again"), async () => {
      const identity = d.identity();
      const r = await pickTask(arg, (x) => x.resumable === true, t("ui.panels.start_a_chat_task_again"));
      if (!r || !identity) return;
      const message = await center.askText({ title: t("ui.panels.start_again_as_a_new_conversation", { value: taskTitle(r) }), prompt: t("ui.panels.a_new_attempt_opens_a_new"), multiline: true, submit: t("ui.panels.start_attempt") });
      if (message === undefined || message.trim() === "") return;
      await d.host("agents.monitor", { identity, revive: r.agentId, message });
      await after(["agents"])();
    })()),
    vscode.commands.registerCommand("codemcp.agent.openChat", (arg?: unknown) => guard(t("ui.panels.open_the_chat"), async () => {
      const r = await pickTask(arg, (x) => x.state === "needs_user_action" || x.state === "awaiting_login", t("ui.panels.open_the_chat_of_a_task"));
      if (r) { const item = taskRef(r); if (await openPrivateChat(flow, item)) await copyPrompt(flow, item); await after(["agents"])(); }
    })()),
    vscode.commands.registerCommand("codemcp.agent.copyPrompt", (arg?: unknown) => guard(t("ui.panels.copy_the_prompt"), async () => { const r = await pickTask(arg, (x) => x.state === "needs_user_action", t("ui.panels.copy_the_prompt_of_a_task")); if (r) await copyPrompt(flow, taskRef(r)); })()),
    vscode.commands.registerCommand("codemcp.agent.pasteReply", (arg?: unknown) => guard(t("ui.panels.hand_back_the_reply"), async () => { const r = await pickTask(arg, (x) => x.state === "needs_user_action" || x.state === "idle", t("ui.panels.hand_back_the_reply_of_a")); if (r) { await pasteReply(flow, taskRef(r)); await after(["agents"])(); } })()),
    vscode.commands.registerCommand("codemcp.agent.viewResult", (arg?: unknown) => guard(t("ui.panels.show_the_reply"), async () => {
      const r = await pickTask(arg, (x) => x.result !== undefined && x.result !== null, t("ui.panels.show_the_reply_of_a_task"));
      if (!r) return;
      const body = r.resultJson !== undefined && r.resultJson !== null ? JSON.stringify(r.resultJson, null, 2) : (r.result ?? "");
      if (body === "") { void vscode.window.showInformationMessage(t("ui.panels.codemcp_this_task_has_no_stored")); return; }
      const doc = await vscode.workspace.openTextDocument({ content: `<!-- ${t("ui.panels.reply_you_handed_back_for_untrusted", { value: taskTitle(r) })} -->\n\n${body}`, language: "markdown" });
      await vscode.window.showTextDocument(doc, { preview: true });
    })()),
    vscode.commands.registerCommand("codemcp.account.login", (arg?: unknown) => guard(t("ui.panels.open_the_sign_in_tab"), async () => { const r = await pickAccount(arg, t("ui.panels.sign_in_to_an_account")); if (r) { await accountLogin(flow, r); await after(["accounts"])(); } })()),
    vscode.commands.registerCommand("codemcp.account.done", (arg?: unknown) => guard(t("ui.panels.finish_signing_in"), async () => { const r = await pickAccount(arg, t("ui.panels.finish_signing_in_2")); if (r) { const s = await accountDone(flow, r); void vscode.window.showInformationMessage(t("ui.panels.codemcp_name_detail", { name: r.name, detail: s })); await after(["accounts"])(); } })()),
    vscode.commands.registerCommand("codemcp.account.verify", (arg?: unknown) => guard(t("ui.panels.check_the_sign_in"), async () => { const r = await pickAccount(arg, t("ui.panels.check_a_sign_in")); if (r) { const s = await accountVerify(flow, r); void vscode.window.showInformationMessage(t("ui.panels.codemcp_name_detail", { name: r.name, detail: s })); await after(["accounts"])(); } })()),
    vscode.commands.registerCommand("codemcp.account.disconnect", (arg?: unknown) => guard(t("ui.panels.disconnect"), async () => { const r = await pickAccount(arg, t("ui.panels.disconnect_an_account")); if (r) { await accountDisconnect(flow, r); await after(["accounts"])(); } })()),
    vscode.commands.registerCommand("codemcp.account.forget", (arg?: unknown) => guard(t("ui.panels.forget_the_sign_in_data"), async () => { const r = await pickAccount(arg, t("ui.panels.forget_an_account_s_sign_in")); if (r) { await accountForget(flow, r); await after(["accounts"])(); } })()),
    vscode.commands.registerCommand("codemcp.browser.closeAll", guard(t("ui.panels.close_browser_sessions"), async () => {
      const ok = await confirmPick(t("ui.panels.close_every_codemcp_browser_session"), t("ui.panels.open_pages_are_discarded_nothing_is"), t("ui.panels.close_sessions"));
      if (ok) { await d.gateway("browser.closeAll", {}); await after(["accounts"])(); }
    })),
    // Operations: the Stop button, the sidebar and the Command Palette all end up here; the gateway is asked only after the confirmation dialog.
    vscode.commands.registerCommand("codemcp.operations.stop", (arg?: unknown) => guard(t("ui.panels.stop_the_operation"), async () => {
      await store.fetch(["operations"]);
      const facts = store.state().operations;
      const all = [...(facts?.items ?? []), ...(facts?.blockers ?? [])];
      const id = idOf(arg);
      let op: OperationView | undefined;
      if (id !== undefined) {
        op = all.find((o) => o.id === id);
        if (!op) throw new Error(t("ui.panels.that_operation_no_longer_exists"));
      } else {
        const stoppable = (facts?.items ?? []).filter((o) => operationRow(o, Date.now()).canStop);
        if (stoppable.length === 0) { void vscode.window.showInformationMessage(t("ui.panels.codemcp_no_running_operation_can_be")); return; }
        const chosen = await ops.ui.choose<string>(t("ui.panels.stop_an_operation"), t("ui.panels.choose_what_to_stop_you_are"), stoppable.map((o) => { const r = operationRow(o, Date.now()); return { label: `${r.kindLabel}: ${r.title}`, description: t("ui.panels.caller_running", { caller: r.caller, duration: r.duration }), value: o.id }; }));
        op = stoppable.find((o) => o.id === chosen);
      }
      if (op) await stopOperation(ops, op);
    })()),
    vscode.commands.registerCommand("codemcp.operations.show", () => center.open("operations")),
    // Terminals are displays of runs. Showing or cleaning them never stops, cancels or changes a run, so neither asks first.
    vscode.commands.registerCommand("codemcp.terminals.open", (arg?: unknown) => guard(t("ui.panels.open_the_terminal"), async () => {
      const id = idOf(arg);
      if (id === undefined) { void vscode.window.showInformationMessage(t("ui.panels.codemcp_choose_an_operation_in_the")); return; }
      await store.fetch(["operations"]);
      const facts = store.state().operations;
      const op = [...(facts?.items ?? []), ...(facts?.blockers ?? [])].find((o) => o.id === id);
      if (!terminalManager()?.reveal(id, op?.parentId ?? undefined)) void vscode.window.showInformationMessage(t("ui.panels.codemcp_no_terminal_is_open_for"));
    })()),
    vscode.commands.registerCommand("codemcp.terminals.cleanup", guard(t("ui.panels.clean_up_terminals"), async () => {
      const r = terminalManager()?.cleanup() ?? { closed: 0, kept: 0 };
      void vscode.window.showInformationMessage(r.closed === 0 && r.kept === 0 ? t("ui.panels.codemcp_no_finished_terminal_to_clean") : t("ui.panels.codemcp_closed_finished_terminals_kept_the", { closed: r.closed, kept: r.kept }));
    })),
    vscode.commands.registerCommand("codemcp.runtimes.retry", runtimesCommand("retry", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.reinstall", runtimesCommand("reinstall", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.cleanup", runtimesCommand("cleanup", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.cancelInstall", runtimesCommand("cancelInstall", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.stopKernel", runtimesCommand("stopKernel", undefined)),
    vscode.commands.registerCommand("codemcp.runtimes.resetKernel", runtimesCommand("resetKernel", undefined)),
    // Opens the editor's own diff of a recorded change. Reached only from the Changes page, which names a file it listed.
    vscode.commands.registerCommand("codemcp.changes.openDiff", (arg?: unknown) => guard(t("ui.panels.open_the_comparison"), async () => {
      const ref = idOf(arg);
      if (ref === undefined) throw new Error(t("ui.panels.choose_a_change_in_the_control"));
      await store.fetch(["changes"]);
      if (!(store.state().changes?.recent ?? []).some((r) => r.files.some((f) => changeKey(f) === ref))) throw new Error(t("ui.panels.that_change_is_no_longer_listed"));
      await openChangeDiff(ref);
    })()),
    vscode.commands.registerCommand("codemcp.permissions.setMode", (arg?: unknown) => guard(t("ui.panels.change_the_permission_mode"), async () => {
      if (arg !== undefined && !isModeId(arg)) throw new Error(t("ui.panels.that_is_not_a_permission_mode"));
      let mode: ModeId | undefined = arg;
      if (mode === undefined) { await store.fetch(["policy"]); mode = await chooseMode(ops, store.state().policy?.mode); }
      if (mode !== undefined) await setMode(ops, mode);
    })()),
    vscode.commands.registerCommand("codemcp.permissions.reset", guard(t("ui.panels.reset_the_permission_mode"), async () => { await setMode(ops, "ask"); })),
    // OAuth: every question is a native Quick Pick or Input Box; the gateway is called after an explicit answer (see oauth-flow.ts).
    d.oauthConsent.onDidChange(() => { void store.fetch(["oauth"]).catch(() => undefined); }),
    vscode.commands.registerCommand("codemcp.oauth.reviewPending", guard(t("ui.panels.review_the_pending_connection"), () => reviewPending(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.showClients", guard(t("ui.panels.list_the_authorized_clients"), () => showClients(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.copyUrl", guard(t("ui.panels.copy_the_oauth_mcp_url"), () => copyUrl(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.enable", guard(t("ui.panels.turn_oauth_on"), () => enableOAuth(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.disable", guard(t("ui.panels.turn_oauth_off"), async () => { await disableOAuth(oauthFlow); })),
    vscode.commands.registerCommand("codemcp.oauth.switchIngress", guard(t("ui.panels.switch_the_oauth_address"), () => switchIngress(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.setPublicUrl", guard(t("ui.panels.set_the_oauth_public_url"), () => setPublicUrl(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.test", guard(t("ui.panels.test_oauth"), () => testConnection(oauthFlow))),
    // The switches live on the page: the command opens them, and nothing changes without Save and a confirmation.
    vscode.commands.registerCommand("codemcp.oauth.setMode", () => center.open("authentication", "methods")),
    vscode.commands.registerCommand("codemcp.oauth.revoke", (arg?: unknown) => guard(t("ui.panels.revoke_the_client"), async () => {
      if (typeof arg === "string" && GRANT_ID.test(arg)) await revokeGrant(oauthFlow, arg);
      else await showClients(oauthFlow);
    })()),
    vscode.commands.registerCommand("codemcp.oauth.revokeAll", guard(t("ui.panels.revoke_the_clients"), () => revokeAll(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.deleteRevoked", (arg?: unknown) => guard(t("ui.panels.delete_a_revoked_client"), () => deleteRevokedGrant(oauthFlow, typeof arg === "string" ? arg : ""))()),
    vscode.commands.registerCommand("codemcp.oauth.client.create", guard(t("ui.panels.create_the_connector_client"), () => editors.service.open("oauth-client"))),
    vscode.commands.registerCommand("codemcp.cloudflare.named.enable", guard(t("ui.activate.enable_named_tunnel"), () => enableNamedTunnel(d.forms, {
      setToken: setNamedToken,
      edit: (field) => editors.service.open("named", { id: "named", field }),
      warn: (message) => { void vscode.window.showWarningMessage(message); },
    }))),
    vscode.commands.registerCommand("codemcp.oauth.client.delete", (arg?: unknown) => guard(t("ui.panels.delete_the_connector_client"), () => deleteClient(oauthFlow, typeof arg === "string" && CLIENT_ID.test(arg) ? arg : undefined))()),
    // Managed agents: native Quick Picks and Input Boxes; the gateway is called only after an explicit answer (see managed-flow.ts).
    vscode.commands.registerCommand("codemcp.managed.showAgents", guard(t("ui.panels.list_the_managed_agents"), () => showAgents(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.cancel", (arg?: unknown) => guard(t("ui.panels.cancel_the_managed_agent"), () => cancelAgent(managedFlow, managedId(arg)))()),
    vscode.commands.registerCommand("codemcp.managed.delete", (arg?: unknown) => guard(t("ui.panels.delete_the_managed_agent"), () => deleteAgent(managedFlow, managedId(arg)))()),
    vscode.commands.registerCommand("codemcp.managed.copyResult", (arg?: unknown) => guard(t("ui.panels.copy_the_managed_agent_s_result"), () => copyResult(managedFlow, managedId(arg)))()),
  );
  return {
    refresh: () => {
      store.noteSnapshot();
      // The status bar names the permission mode even while no view is open: ask once per gateway, never poll.
      const s = d.snapshot();
      const key = s.companion.state === "connected" && s.link.state === "attached" ? String(s.link.pid) : "";
      if (key !== policyFor) { policyFor = key; if (key !== "") void store.fetch(["policy"]).catch(() => undefined); }
    },
    // Test hooks (non-production only): what a view or page would show, after asking for exactly the facts it needs.
    model: async (name: string): Promise<unknown> => {
      if (name in SHOWS) { await store.fetch(SHOWS[name as SidebarSection]); return inspectSection(sidebarModel(store.state()), name as SidebarSection); }
      const route = (ROUTES as readonly string[]).includes(name) ? (name as (typeof ROUTES)[number]) : undefined;
      if (!route) return [];
      await store.fetch(topicsFor(route));
      // The call history is a live feed, not a polled topic: hold it until its first page has loaded.
      const hold = route === "tools.activity" ? d.trace.acquire() : undefined;
      try {
        for (let i = 0; hold !== undefined && i < 50 && !d.trace.view().loaded; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        return pageOf(route, store.state(), freshView());
      } finally { hold?.dispose(); }
    },
    stats: () => ({ watched: store.watchedTopics().size, ...Object.fromEntries(Object.entries(store.stats.byTopic).map(([k, v]) => [`fetched_${k}`, v])), fetches: store.stats.fetches, changes: store.stats.changes, redraws: sidebar.redraws, topics: TOPICS.length, ...center.counters() }),
    message: (raw: unknown) => center.receive(raw),
    formsChanged: () => center.formsChanged(),
    /** The gateway said Telegram facts changed, or the live code did: refetch what is on screen and redraw. */
    telegramChanged: () => { const shown = [...store.watchedTopics()].filter((item) => TELEGRAM_TOPICS.includes(item)); if (shown.length > 0) void store.fetch(shown).catch(() => undefined); },
    pairingChanged: () => store.notePairing(),
    endpointSecretsChanged: () => store.noteEndpointSecrets(),
    capabilitiesChanged: () => store.noteCapabilities(),
    refreshPlans: () => store.fetch(["plans", "planDetail", "planSessions"]),
    force: (patch) => store.force(patch),
    ops,
    statusLines: () => {
      const s = store.state();
      const pv = policyView(s);
      const ov = operationsView(s);
      const waiting = approvalsWaiting(s);
      return [t("ui.panels.permission_mode", { mode: modeWords(pv) }), ...(ov.state === "ready" ? [t("ui.panels.running_operations", { count: ov.running })] : []), ...(waiting > 0 ? [t("common.approvals_waiting", { count: waiting })] : [])];
    },
  };
}