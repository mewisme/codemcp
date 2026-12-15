import * as vscode from "vscode";
import { openChangeDiff } from "./change-diff.js";
import { terminalManager } from "../workspace/editor.js";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { tr } from "../i18n.js";
import type { Approvals } from "./approvals.js";
import { cancelAgent, checkReadiness, chooseBrowser, configureConnector, copyResult, disableManaged, enableManaged, setMaxAgents, setProfileFolder, showAgents, type ManagedFlowDeps } from "./managed-flow.js";
import { isManagedAgentId, type ManagedConfig } from "./managed.js";
import { vscodeManagedFlowUi } from "./managed-vscode.js";
import { copyUrl, createClient, deleteClient, deleteRevokedGrant, disableOAuth, enableOAuth, reviewPending, revokeAll, revokeGrant, setMode as setAuthMode, setPublicUrl, showClients, switchIngress, testConnection, type OAuthFlowDeps } from "./oauth-flow.js";
import type { OAuthConsent } from "./oauth-consent.js";
import { AUTH_MODES, CLIENT_ID, GRANT_ID, isAuthMode, MODE_LABELS, type AuthMode } from "./oauth.js";
import { vscodeOAuthFlowUi } from "./oauth-vscode.js";
import { ControlCenter, CONTROL_CENTER_TYPE } from "./control-center.js";
import type { TraceFeed } from "./trace-feed.js";
import type { FormHost } from "./forms/host.js";
import { aboutText, diagnosticsText, type AgentRow, type Features, type OperationView, type ProviderRow } from "./models.js";
import { pageOf, freshView, topicsFor } from "./presentation/pages.js";
import { isModeId, ROUTES, type ModeId } from "./presentation/actions.js";
import { agentSummary, approvalsWaiting, modeWords, operationRow, operationsView, policyView, taskTitle } from "./presentation/selectors.js";
import { agentRows, providerRows, workspaceRows, type Node } from "./presentation/sidebar.js";
import { providerName } from "./presentation/copy.js";
import { PresentationStore, TELEGRAM_TOPICS, TOPICS, type Topic } from "./presentation/store.js";
import type { TelegramClient } from "./telegram.js";
import type { TelegramCredential } from "./telegram-credential.js";
import type { PairingFeed } from "./telegram-pairing.js";
import type { TelegramReview } from "./telegram-review.js";
import { registerTelegramCommands, vscodeTelegramFlowUi } from "./telegram-vscode.js";
import { runtimeAction, type RuntimesFlowDeps } from "./runtimes-flow.js";
import type { RuntimeAction } from "../workspace/runtimes-facts.js";
import { chooseMode, setMode, stopOperation, type Choice, type FlowDeps as OpsFlowDeps } from "./operations-flow.js";
import { choosePick, confirmPick, vscodeFlowUi } from "./flow-vscode.js";
import { registerLogs } from "./logs.js";
import type { Snapshot } from "./status.js";
import { closeFinishedChats, copyPrompt, openPrivateChat, pasteReply, providerDisconnect, providerDone, providerForget, providerLogin, providerVerify, type FlowDeps, type ProviderRef, type TaskRef } from "./task-flow.js";

export interface PanelDeps {
  snapshot(): Snapshot;
  /** Request to the gateway over this window's IPC link. */
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Request to this window's workspace host. */
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  identity(): string | undefined;
  approvals(): Approvals | undefined;
  /** The consent requests waiting in this window. */
  oauthConsent: OAuthConsent;
  features(): Features;
  /** Telegram: the gateway client, the bot token, the live pairing code and the review pages of this window. */
  telegram: { client: TelegramClient; credential: TelegramCredential; pairing: PairingFeed; review: TelegramReview };
  log(line: string): void;
  extensionUri: vscode.Uri;
  /** The editable forms of the Control Center (settings and secrets behind trusted ports). */
  forms: FormHost;
  /** The live call history of the Activity page. */
  trace: TraceFeed;
  /** Called when a fact the status bar shows (mode, operations, approvals) may have changed. */
  onFacts?(): void;
}

/** Tree over view-model nodes. Items carry accessibility labels and theme-token colors only. */
export class NodeTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private shown = "";
  /** Redraws counted for the idle-refresh measurement. */
  redraws = 0;
  constructor(private readonly build: () => Node[]) {}

  /** Redraws only when what would be drawn differs from what is: expansion, selection and focus survive refreshes. */
  refresh(): void {
    const next = JSON.stringify(this.build());
    if (next === this.shown) return;
    this.shown = next;
    this.redraws++;
    this.emitter.fire(undefined);
  }

  current(): Node[] {
    return this.build();
  }

  getChildren(el?: Node): Node[] {
    return el ? (el.children ?? []) : this.build();
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const state = n.children?.length ? (n.expanded === true ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(n.label, state);
    item.id = n.id;
    if (n.description) item.description = n.description;
    item.tooltip = n.tooltip ?? (n.description ? `${n.label}: ${n.description}` : n.label);
    item.iconPath = new vscode.ThemeIcon(n.icon, n.color ? new vscode.ThemeColor(n.color) : undefined);
    if (n.context) item.contextValue = n.context;
    if (n.command) item.command = { title: n.label, command: n.command.command, arguments: n.command.args ?? [] };
    item.accessibilityInformation = { label: `${n.label}${n.description ? `, ${n.description}` : ""}`, role: "treeitem" };
    return item;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

const modeChoices = (): Choice<AuthMode>[] => AUTH_MODES.map((m) => ({ label: MODE_LABELS[m].label, detail: MODE_LABELS[m].text, value: m }));

/** Tasks whose chat tab was already closed after they ended. */
const closedChats = new Set<string>();

const err = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : tr("request failed"));

/** An id passed by a sidebar row (a node), a button (a string) or nobody (a Command Palette run). */
function idOf(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (typeof arg === "object" && arg !== null) {
    const ref: unknown = Reflect.get(arg, "ref");
    if (typeof ref === "string") return ref;
  }
  return undefined;
}

/** Registers the three sidebar views, the Control Center and the commands behind both. */
export function registerPanels(context: vscode.ExtensionContext, d: PanelDeps): { refresh(): void; model(name: string): Promise<unknown>; stats(): Record<string, number>; message(raw: unknown): Promise<unknown>; force: PresentationStore["force"]; ops: OpsFlowDeps; statusLines(): string[]; formsChanged(): void; telegramChanged(): void; pairingChanged(): void; managedSettings(): ManagedConfig | undefined; refreshManaged(): Promise<void> } {
  let pageHold: { dispose(): void } | undefined;
  const store = new PresentationStore({
    snapshot: d.snapshot,
    gateway: d.gateway,
    host: d.host,
    identity: d.identity,
    approvals: () => ({ pending: d.approvals()?.pendingList() ?? [], history: d.approvals()?.history ?? [] }),
    features: d.features,
    trace: () => d.trace.view(),
    traceVisible: (visible) => { if (visible) pageHold ??= d.trace.acquire(); else { pageHold?.dispose(); pageHold = undefined; } },
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log: d.log,
  });
  const trees = {
    workspace: new NodeTree(() => workspaceRows(store.state())),
    agents: new NodeTree(() => agentRows(store.state())),
    providers: new NodeTree(() => providerRows(store.state())),
  } as const;
  type Name = keyof typeof trees;
  const views = Object.fromEntries(Object.entries(trees).map(([k, t]) => [k, vscode.window.createTreeView(`codemcp.${k}`, { treeDataProvider: t })])) as Record<Name, vscode.TreeView<Node>>;
  const SHOWS: Record<Name, Topic[]> = { workspace: ["operations", "policy", "approvals", "info", "oauth", "managed"], agents: ["agents"], providers: ["providers"] };
  const watch = store.watch([]);
  const syncWatch = (): void => { watch.set((Object.keys(trees) as Name[]).filter((n) => views[n].visible).flatMap((n) => SHOWS[n])); };

  const center = new ControlCenter({ store, extensionUri: d.extensionUri, log: d.log, forms: d.forms, trace: d.trace, telegram: { pairing: () => d.telegram.pairing.current(), watchPairing: () => d.telegram.pairing.watch() }, run: (command, ...args) => vscode.commands.executeCommand(command, ...args) });
  const redraw = (changed: ReadonlySet<Topic | "snapshot">): void => {
    for (const n of Object.keys(trees) as Name[]) if (changed.has("snapshot") || SHOWS[n].some((t) => changed.has(t))) trees[n].refresh();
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
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(tr("CodeMCP: could not {0}: {1}", what, err(e))); }
  };
  const flow: FlowDeps = {
    gateway: d.gateway,
    host: d.host,
    identity: d.identity,
    ui: {
      confirm: (message, detail, button) => confirmPick(message, detail, button),
      choose: (message, detail, buttons) => choosePick(message, detail, buttons),
      paste: (title, prompt) => Promise.resolve(vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true })),
      copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      info: (m) => { void vscode.window.showInformationMessage(m); },
      warn: (m) => { void vscode.window.showWarningMessage(m); },
    },
  };

  /** The task a command is about: the argument, or (from the Command Palette) the one that fits, or the user's pick. */
  const pickTask = async (arg: unknown, fits: (r: AgentRow) => boolean, title: string): Promise<AgentRow | undefined> => {
    await store.fetch(["agents"]);
    const rows = store.state().agents ?? [];
    const id = idOf(arg) ?? (arg === undefined ? views.agents.selection[0]?.ref : undefined);
    if (id !== undefined) {
      const row = rows.find((r) => r.agentId === id);
      if (!row) throw new Error(tr("that chat task no longer exists"));
      return row;
    }
    const eligible = rows.filter(fits);
    if (eligible.length === 0) { void vscode.window.showInformationMessage(tr("CodeMCP: no chat task needs that right now.")); return undefined; }
    if (eligible.length === 1) return eligible[0];
    const now = Date.now();
    const pick = await vscode.window.showQuickPick(eligible.map((r) => { const s = agentSummary(r, now); return { label: s.purpose, description: `${s.status} · ${s.providerName}`, row: r }; }), { title, placeHolder: tr("Choose a chat task") });
    return pick?.row;
  };
  const taskRef = (r: AgentRow): TaskRef => ({ agentId: r.agentId, provider: r.provider, attempt: r.attempt ?? 1 });
  const pickProvider = async (arg: unknown, title: string): Promise<ProviderRef | undefined> => {
    await store.fetch(["providers"]);
    const rows: ProviderRow[] = store.state().providers ?? [];
    const id = idOf(arg);
    if (id !== undefined) {
      const row = rows.find((r) => r.id === id);
      return row ? { id: row.id, name: row.name } : undefined;
    }
    if (rows.length === 0) throw new Error(tr("the gateway has not reported any provider yet"));
    const pick = await vscode.window.showQuickPick(rows.map((r) => ({ label: providerName(r.id), description: r.status.replace(/_/g, " "), ref: { id: r.id, name: r.name } })), { title, placeHolder: tr("Choose a provider") });
    return pick?.ref;
  };
  const oauthFlow: OAuthFlowDeps = {
    gateway: d.gateway,
    ui: vscodeOAuthFlowUi(),
    state: () => store.state(),
    refresh: () => store.fetch(["oauth", "oauthGrants", "oauthClients", "info"]),
    setTest: (r) => store.setOAuthTest(r),
    consents: d.oauthConsent,
    now: () => Date.now(),
  };
  const managedFlow: ManagedFlowDeps = {
    gateway: d.gateway,
    ui: vscodeManagedFlowUi(),
    state: () => store.state(),
    refresh: () => store.fetch(["managed", "managedDetail"]),
    openAgent: (id) => center.open("managed", id),
    now: () => Date.now(),
  };
  /** The agent id a command was run with: a Control Center button's target, a sidebar row's ref, or nothing (a Command Palette run). */
  const managedId = (arg: unknown): string | undefined => { const id = idOf(arg); return id !== undefined && isManagedAgentId(id) ? id : undefined; };
  const runtimesFlow: RuntimesFlowDeps = {
    host: d.host,
    ui: { confirm: (message, detail, button) => confirmPick(message, detail, button), info: (m) => { void vscode.window.showInformationMessage(tr("CodeMCP: {0}", m)); }, warn: (m) => { void vscode.window.showWarningMessage(tr("CodeMCP: {0}", m)); } },
    facts: () => store.state().runtimes,
    refresh: () => store.fetch(["runtimes", "operations"]),
  };
  /** A Runtimes & Assets command: the target is a button's id (Bun for a Command Palette run); the flow checks it against the page's facts before asking the host. */
  const runtimesCommand = (action: RuntimeAction, defaultTarget: string | undefined) => (arg?: unknown) => guard(tr("change the runtimes"), async () => {
    const target = idOf(arg) ?? defaultTarget;
    if (target === undefined) throw new Error(tr("choose a kernel on the Runtimes & Assets page"));
    await runtimeAction(runtimesFlow, action, target);
  })();
  const after = (t: Topic[]) => async (): Promise<void> => { await store.fetch(t); };

  const confirmCancel = async (row: AgentRow): Promise<void> => {
    const ok = await confirmPick(tr("Cancel the chat task “{0}”?", taskTitle(row)), tr("It stops waiting for you and its chat tab is closed. Nothing was sent by CodeMCP and nothing is undone in the provider's chat."), tr("Cancel task"));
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
    d.trace.onDidChange(() => store.noteTrace()),
    { dispose: () => { pageHold?.dispose(); pageHold = undefined; } },
    vscode.window.registerWebviewPanelSerializer(CONTROL_CENTER_TYPE, center),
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
    ...Object.values(trees),
    ...Object.values(views),
    ...Object.values(views).map((v) => v.onDidChangeVisibility(() => { syncWatch(); for (const t of Object.values(trees)) t.refresh(); })),
    vscode.commands.registerCommand("codemcp.controlCenter.open", (route?: unknown, target?: unknown) => center.open(route, target)),
    vscode.commands.registerCommand("codemcp.views.refresh", guard(tr("refresh"), async () => { await store.fetch([...store.watchedTopics()]); for (const t of Object.values(trees)) t.refresh(); })),
    vscode.commands.registerCommand("codemcp.diagnostics.copy", guard(tr("copy diagnostics"), async () => {
      await store.fetch(["info", "providers"]);
      await vscode.env.clipboard.writeText(diagnosticsText(store.state()));
      void vscode.window.showInformationMessage(tr("CodeMCP: diagnostics copied (no tokens, keys, URLs' queries or local paths)."));
    })),
    vscode.commands.registerCommand("codemcp.about.show", () => center.open("about")),
    vscode.commands.registerCommand("codemcp.about.copy", guard(tr("copy About info"), async () => {
      await store.fetch(["info"]);
      await vscode.env.clipboard.writeText(aboutText(store.state()));
      void vscode.window.showInformationMessage(tr("CodeMCP: About info copied (version, commit and component facts only)."));
    })),
    vscode.commands.registerCommand("codemcp.settings.open", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:mewisme.codemcp")),
    vscode.commands.registerCommand("codemcp.agent.cancel", (arg?: unknown) => guard(tr("cancel the chat task"), async () => { const r = await pickTask(arg, active, tr("Cancel a chat task")); if (r) await confirmCancel(r); })()),
    vscode.commands.registerCommand("codemcp.agent.revive", (arg?: unknown) => guard(tr("start the chat task again"), async () => {
      const identity = d.identity();
      const r = await pickTask(arg, (x) => x.resumable === true, tr("Start a chat task again"));
      if (!r || !identity) return;
      const message = await vscode.window.showInputBox({ title: tr("Start “{0}” again as a new conversation", taskTitle(r)), prompt: tr("A new attempt opens a NEW private chat and starts from this message. The earlier chat cannot be resumed and its prompt is not resubmitted."), ignoreFocusOut: true });
      if (message === undefined || message.trim() === "") return;
      await d.host("agents.monitor", { identity, revive: r.agentId, message });
      await after(["agents"])();
    })()),
    vscode.commands.registerCommand("codemcp.agent.openChat", (arg?: unknown) => guard(tr("open the chat"), async () => {
      const r = await pickTask(arg, (x) => x.state === "needs_user_action" || x.state === "awaiting_login", tr("Open the chat of a task"));
      if (r) { const t = taskRef(r); if (await openPrivateChat(flow, t)) await copyPrompt(flow, t); await after(["agents"])(); }
    })()),
    vscode.commands.registerCommand("codemcp.agent.copyPrompt", (arg?: unknown) => guard(tr("copy the prompt"), async () => { const r = await pickTask(arg, (x) => x.state === "needs_user_action", tr("Copy the prompt of a task")); if (r) await copyPrompt(flow, taskRef(r)); })()),
    vscode.commands.registerCommand("codemcp.agent.pasteReply", (arg?: unknown) => guard(tr("hand back the reply"), async () => { const r = await pickTask(arg, (x) => x.state === "needs_user_action" || x.state === "idle", tr("Hand back the reply of a task")); if (r) { await pasteReply(flow, taskRef(r)); await after(["agents"])(); } })()),
    vscode.commands.registerCommand("codemcp.agent.viewResult", (arg?: unknown) => guard(tr("show the reply"), async () => {
      const r = await pickTask(arg, (x) => x.result !== undefined && x.result !== null, tr("Show the reply of a task"));
      if (!r) return;
      const body = r.resultJson !== undefined && r.resultJson !== null ? JSON.stringify(r.resultJson, null, 2) : (r.result ?? "");
      if (body === "") { void vscode.window.showInformationMessage(tr("CodeMCP: this task has no stored reply.")); return; }
      const doc = await vscode.workspace.openTextDocument({ content: `<!-- ${tr("Reply you handed back for “{0}”. Untrusted text: it cannot run tools, edit files or commit.", taskTitle(r))} -->\n\n${body}`, language: "markdown" });
      await vscode.window.showTextDocument(doc, { preview: true });
    })()),
    vscode.commands.registerCommand("codemcp.provider.login", (arg?: unknown) => guard(tr("open the sign-in tab"), async () => { const r = await pickProvider(arg, tr("Log in to a provider")); if (r) { await providerLogin(flow, r); await after(["providers"])(); } })()),
    vscode.commands.registerCommand("codemcp.provider.done", (arg?: unknown) => guard(tr("finish signing in"), async () => { const r = await pickProvider(arg, tr("Finish signing in")); if (r) { const s = await providerDone(flow, r); void vscode.window.showInformationMessage(tr("CodeMCP: {0}: {1}", r.name, s)); await after(["providers"])(); } })()),
    vscode.commands.registerCommand("codemcp.provider.verify", (arg?: unknown) => guard(tr("check the sign-in"), async () => { const r = await pickProvider(arg, tr("Check a sign-in")); if (r) { const s = await providerVerify(flow, r); void vscode.window.showInformationMessage(tr("CodeMCP: {0}: {1}", r.name, s)); await after(["providers"])(); } })()),
    vscode.commands.registerCommand("codemcp.provider.disconnect", (arg?: unknown) => guard(tr("disconnect"), async () => { const r = await pickProvider(arg, tr("Disconnect a provider")); if (r) { await providerDisconnect(flow, r); await after(["providers"])(); } })()),
    vscode.commands.registerCommand("codemcp.provider.forget", (arg?: unknown) => guard(tr("forget the sign-in data"), async () => { const r = await pickProvider(arg, tr("Forget a provider's sign-in data")); if (r) { await providerForget(flow, r); await after(["providers"])(); } })()),
    vscode.commands.registerCommand("codemcp.browser.closeAll", guard(tr("close browser sessions"), async () => {
      const ok = await confirmPick(tr("Close every CodeMCP browser session?"), tr("Open pages are discarded. Nothing is signed out in your own browser."), tr("Close sessions"));
      if (ok) { await d.gateway("browser.closeAll", {}); await after(["providers"])(); }
    })),
    // Operations: the Stop button, the sidebar and the Command Palette all end up here; the gateway is asked only after the Quick Pick confirmation.
    vscode.commands.registerCommand("codemcp.operations.stop", (arg?: unknown) => guard(tr("stop the operation"), async () => {
      await store.fetch(["operations"]);
      const facts = store.state().operations;
      const all = [...(facts?.items ?? []), ...(facts?.blockers ?? [])];
      const id = idOf(arg);
      let op: OperationView | undefined;
      if (id !== undefined) {
        op = all.find((o) => o.id === id);
        if (!op) throw new Error(tr("that operation no longer exists"));
      } else {
        const stoppable = (facts?.items ?? []).filter((o) => operationRow(o, Date.now()).canStop);
        if (stoppable.length === 0) { void vscode.window.showInformationMessage(tr("CodeMCP: no running operation can be stopped by CodeMCP right now.")); return; }
        const chosen = await ops.ui.choose<string>(tr("Stop an operation"), tr("Choose what to stop. You are asked to confirm next."), stoppable.map((o) => { const r = operationRow(o, Date.now()); return { label: `${r.kindLabel}: ${r.title}`, description: tr("caller {0} · running {1}", r.caller, r.duration), value: o.id }; }));
        op = stoppable.find((o) => o.id === chosen);
      }
      if (op) await stopOperation(ops, op);
    })()),
    vscode.commands.registerCommand("codemcp.operations.show", () => center.open("operations")),
    // Terminals are displays of runs. Showing or cleaning them never stops, cancels or changes a run, so neither asks first.
    vscode.commands.registerCommand("codemcp.terminals.open", (arg?: unknown) => guard(tr("open the terminal"), async () => {
      const id = idOf(arg);
      if (id === undefined) { void vscode.window.showInformationMessage(tr("CodeMCP: choose an operation in the Operations page to open its terminal.")); return; }
      await store.fetch(["operations"]);
      const facts = store.state().operations;
      const op = [...(facts?.items ?? []), ...(facts?.blockers ?? [])].find((o) => o.id === id);
      if (!terminalManager()?.reveal(id, op?.parentId ?? undefined)) void vscode.window.showInformationMessage(tr("CodeMCP: no terminal is open for this operation. It may be closed or cleaned up; the operation itself is not affected."));
    })()),
    vscode.commands.registerCommand("codemcp.terminals.cleanup", guard(tr("clean up terminals"), async () => {
      const r = terminalManager()?.cleanup() ?? { closed: 0, kept: 0 };
      void vscode.window.showInformationMessage(r.closed === 0 && r.kept === 0 ? tr("CodeMCP: no finished terminal to clean up.") : tr("CodeMCP: closed {0} finished terminals; {1} kept (the one in view, pinned, or one whose end is not verified). No run was stopped.", r.closed, r.kept));
    })),
    vscode.commands.registerCommand("codemcp.runtimes.retry", runtimesCommand("retry", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.reinstall", runtimesCommand("reinstall", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.rollback", runtimesCommand("rollback", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.cleanup", runtimesCommand("cleanup", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.cancelInstall", runtimesCommand("cancelInstall", "bun")),
    vscode.commands.registerCommand("codemcp.runtimes.stopKernel", runtimesCommand("stopKernel", undefined)),
    vscode.commands.registerCommand("codemcp.runtimes.resetKernel", runtimesCommand("resetKernel", undefined)),
    // Opens the editor's own diff of a recorded change. Reached only from the Changes page, which names a file it listed.
    vscode.commands.registerCommand("codemcp.changes.openDiff", (arg?: unknown) => guard(tr("open the comparison"), async () => {
      const ref = idOf(arg);
      if (ref === undefined) throw new Error(tr("choose a change in the Control Center"));
      await store.fetch(["changes"]);
      if (!(store.state().changes?.recent ?? []).some((r) => r.files.some((f) => `${f.root}:${f.path}` === ref))) throw new Error(tr("that change is no longer listed"));
      await openChangeDiff(ref);
    })()),
    vscode.commands.registerCommand("codemcp.permissions.setMode", (arg?: unknown) => guard(tr("change the permission mode"), async () => {
      if (arg !== undefined && !isModeId(arg)) throw new Error(tr("that is not a permission mode"));
      let mode: ModeId | undefined = arg;
      if (mode === undefined) { await store.fetch(["policy"]); mode = await chooseMode(ops, store.state().policy?.mode); }
      if (mode !== undefined) await setMode(ops, mode);
    })()),
    vscode.commands.registerCommand("codemcp.permissions.reset", guard(tr("reset the permission mode"), async () => { await setMode(ops, "ask"); })),
    // OAuth: every question is a native Quick Pick or Input Box; the gateway is called after an explicit answer (see oauth-flow.ts).
    d.oauthConsent.onDidChange(() => { void store.fetch(["oauth"]).catch(() => undefined); }),
    vscode.commands.registerCommand("codemcp.oauth.reviewPending", guard(tr("review the pending connection"), () => reviewPending(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.showClients", guard(tr("list the authorized clients"), () => showClients(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.copyUrl", guard(tr("copy the OAuth MCP URL"), () => copyUrl(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.enable", guard(tr("turn OAuth on"), () => enableOAuth(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.disable", guard(tr("turn OAuth off"), async () => { await disableOAuth(oauthFlow); })),
    vscode.commands.registerCommand("codemcp.oauth.switchIngress", guard(tr("switch the OAuth address"), () => switchIngress(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.setPublicUrl", guard(tr("set the OAuth public URL"), () => setPublicUrl(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.test", guard(tr("test OAuth"), () => testConnection(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.setMode", (arg?: unknown) => guard(tr("change how MCP clients authenticate"), async () => {
      if (arg !== undefined && !isAuthMode(arg)) throw new Error(tr("that is not an authentication mode"));
      const mode = arg ?? (await oauthFlow.ui.choose(tr("CodeMCP: how MCP clients authenticate"), tr("Choose a mode. You are asked to confirm when it exposes more."), modeChoices()));
      if (mode !== undefined) await setAuthMode(oauthFlow, mode);
    })()),
    vscode.commands.registerCommand("codemcp.oauth.revoke", (arg?: unknown) => guard(tr("revoke the client"), async () => {
      if (typeof arg === "string" && GRANT_ID.test(arg)) await revokeGrant(oauthFlow, arg);
      else await showClients(oauthFlow);
    })()),
    vscode.commands.registerCommand("codemcp.oauth.revokeAll", guard(tr("revoke the clients"), () => revokeAll(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.deleteRevoked", (arg?: unknown) => guard(tr("delete a revoked client"), () => deleteRevokedGrant(oauthFlow, typeof arg === "string" ? arg : ""))()),
    vscode.commands.registerCommand("codemcp.oauth.client.create", guard(tr("create the connector client"), () => createClient(oauthFlow))),
    vscode.commands.registerCommand("codemcp.oauth.client.delete", (arg?: unknown) => guard(tr("delete the connector client"), () => deleteClient(oauthFlow, typeof arg === "string" && CLIENT_ID.test(arg) ? arg : undefined))()),
    // Managed agents: native Quick Picks and Input Boxes; the gateway is called only after an explicit answer (see managed-flow.ts).
    vscode.commands.registerCommand("codemcp.managed.enable", guard(tr("turn managed agents on"), () => enableManaged(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.disable", guard(tr("turn managed agents off"), async () => { await disableManaged(managedFlow); })),
    vscode.commands.registerCommand("codemcp.managed.check", guard(tr("check managed agents"), () => checkReadiness(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.configureConnector", guard(tr("set the managed agents connector"), () => configureConnector(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.chooseBrowser", guard(tr("choose the managed agents browser"), () => chooseBrowser(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.setProfile", guard(tr("set the managed agents Chrome profile folder"), () => setProfileFolder(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.setMaxAgents", guard(tr("set how many managed agents run at once"), () => setMaxAgents(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.showAgents", guard(tr("list the managed agents"), () => showAgents(managedFlow))),
    vscode.commands.registerCommand("codemcp.managed.cancel", (arg?: unknown) => guard(tr("cancel the managed agent"), () => cancelAgent(managedFlow, managedId(arg)))()),
    vscode.commands.registerCommand("codemcp.managed.copyResult", (arg?: unknown) => guard(tr("copy the managed agent's result"), () => copyResult(managedFlow, managedId(arg)))()),
  );
  syncWatch();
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
      if (name in trees) { await store.fetch(SHOWS[name as Name]); return trees[name as Name].current(); }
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
    stats: () => ({ watched: store.watchedTopics().size, ...Object.fromEntries(Object.entries(store.stats.byTopic).map(([k, v]) => [`fetched_${k}`, v])), fetches: store.stats.fetches, changes: store.stats.changes, redraws: Object.values(trees).reduce((n, t) => n + t.redraws, 0), topics: TOPICS.length, ...center.counters() }),
    message: (raw: unknown) => center.receive(raw),
    formsChanged: () => center.formsChanged(),
    /** The gateway said Telegram facts changed, or the live code did: refetch what is on screen and redraw. */
    telegramChanged: () => { const shown = [...store.watchedTopics()].filter((t) => TELEGRAM_TOPICS.includes(t)); if (shown.length > 0) void store.fetch(shown).catch(() => undefined); },
    pairingChanged: () => store.notePairing(),
    managedSettings: () => store.state().managed?.config,
    refreshManaged: () => store.fetch(["managed"]),
    force: (patch) => store.force(patch),
    ops,
    statusLines: () => {
      const s = store.state();
      const pv = policyView(s);
      const ov = operationsView(s);
      const waiting = approvalsWaiting(s);
      return [tr("Permission mode: {0}", modeWords(pv)), ...(ov.state === "ready" ? [ov.running === 1 ? tr("1 running operation") : tr("{0} running operations", ov.running)] : []), ...(waiting > 0 ? [waiting === 1 ? tr("1 approval waiting") : tr("{0} approvals waiting", waiting)] : [])];
    },
  };
}