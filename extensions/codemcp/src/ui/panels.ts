import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import type { Approvals } from "./approvals.js";
import { activityNodes, agentNodes, browserProviderNodes, workNodes, diagnosticsNodes, diagnosticsText, memoryNodes, mcpNodes, skillNodes, tunnelNodes, workspaceNodes, type ActivityFilter, type AgentRow, type BrowserStatus, type ProviderRow, type WorkOverview, type AuditRow, type Features, type GatewayInfo, type MemoryRow, type Node, type SkillRow, type UiState } from "./models.js";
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
  features(): Features;
  log(line: string): void;
}

/** Tree over view-model nodes. Items carry accessibility labels and theme-token colors only. */
export class NodeTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(private readonly build: () => Node[], private readonly expand = false) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  current(): Node[] {
    return this.build();
  }

  getChildren(el?: Node): Node[] {
    return el ? (el.children ?? []) : this.build();
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const state = n.children?.length ? (this.expand ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None;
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

const POLL_MS = 3000;
/** Tasks whose chat tab was already closed after they ended. */
const closedChats = new Set<string>();


/** Registers the management views, their data refresh, and their commands. */
export function registerPanels(context: vscode.ExtensionContext, d: PanelDeps): { refresh(): void; model(name: string): Node[] } {
  const data: { work?: WorkOverview; workError?: string; info?: GatewayInfo; infoError?: string; agents?: AgentRow[]; agentsError?: string; browser?: BrowserStatus; providers?: ProviderRow[]; providersError?: string; audit?: AuditRow[]; skills?: { list: SkillRow[]; problems: { location: string; reason: string }[] }; skillsError?: string; memory?: MemoryRow[]; memoryError?: string } = {};
  let filter: ActivityFilter = { text: "" };
  const state = (): UiState => {
    const ap = d.approvals();
    return { snapshot: d.snapshot(), info: data.info, infoError: data.infoError, agents: data.agents, agentsError: data.agentsError, audit: data.audit, approvals: { pending: ap?.pendingList() ?? [], history: ap?.history ?? [] }, features: d.features(), now: Date.now() };
  };
  const trees = {
    workspace: new NodeTree(() => workspaceNodes(d.snapshot())),
    mcp: new NodeTree(() => mcpNodes(d.snapshot(), data.info, data.infoError)),
    tunnels: new NodeTree(() => tunnelNodes(d.snapshot())),
    providers: new NodeTree(() => browserProviderNodes(data.browser, data.providers, Date.now(), data.providersError), true),
    agents: new NodeTree(() => agentNodes(data.agents, Date.now(), data.agentsError), true),
    work: new NodeTree(() => workNodes(data.work, data.workError), true),
    activity: new NodeTree(() => activityNodes(data.audit, state().approvals, filter, Date.now())),
    skills: new NodeTree(() => skillNodes(data.skills?.list, data.skills?.problems, data.skillsError)),
    memory: new NodeTree(() => memoryNodes(data.memory, data.memoryError)),
    diagnostics: new NodeTree(() => diagnosticsNodes(state())),
  } as const;
  type Name = keyof typeof trees;
  const views = Object.fromEntries(Object.entries(trees).map(([k, t]) => [k, vscode.window.createTreeView(`codemcp.${k}`, { treeDataProvider: t, showCollapseAll: k !== "workspace" })])) as Record<Name, vscode.TreeView<Node>>;
  const visible = (n: Name): boolean => views[n].visible;
  const attached = (): boolean => d.snapshot().link.state === "attached";
  const err = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : "request failed");

  const pull = async (force = false): Promise<void> => {
    const jobs: Promise<void>[] = [];
    if (attached() && (force || visible("mcp") || visible("diagnostics"))) {
      jobs.push(d.gateway("gateway.info", {}).then((r) => { data.info = r as unknown as GatewayInfo; delete data.infoError; }, (e: unknown) => { delete data.info; data.infoError = err(e); }));
    }
    if (attached() && (force || visible("activity"))) {
      jobs.push(d.gateway("audit.list", { limit: 200 }).then((r) => { data.audit = (r["events"] as AuditRow[] | undefined) ?? []; }, () => { delete data.audit; }));
    }
    if (attached() && (force || visible("providers"))) {
      jobs.push(Promise.all([d.gateway("browser.status", {}), d.gateway("providers.list", {})]).then(([b, l]) => { data.browser = b as unknown as BrowserStatus; data.providers = (l["providers"] as ProviderRow[] | undefined) ?? []; delete data.providersError; }, (e: unknown) => { delete data.browser; delete data.providers; data.providersError = err(e); }));
    }
    const identity = d.identity();
    if (identity && (force || visible("agents"))) {
      jobs.push(d.host("agents.monitor", { identity }).then((r) => { data.agents = (r["agents"] as AgentRow[] | undefined) ?? []; delete data.agentsError; void closeFinishedChats({ gateway: d.gateway }, data.agents, closedChats); }, (e: unknown) => { delete data.agents; data.agentsError = err(e); }));
    }
    if (identity && (force || visible("work"))) {
      jobs.push(d.host("inspect.work", {}).then((r) => { data.work = r as unknown as WorkOverview; delete data.workError; }, (e: unknown) => { delete data.work; data.workError = err(e); }));
    }
    await Promise.all(jobs);
    for (const t of Object.values(trees)) t.refresh();
  };
  const loadSkills = async (): Promise<void> => {
    try {
      const r = await d.host("skills.list", {});
      data.skills = { list: (r["skills"] as SkillRow[] | undefined) ?? [], problems: (r["problems"] as { location: string; reason: string }[] | undefined) ?? [] };
      delete data.skillsError;
    } catch (e) {
      delete data.skills;
      data.skillsError = err(e);
    }
    trees.skills.refresh();
  };
  const loadMemory = async (): Promise<void> => {
    const identity = d.identity();
    try {
      if (!identity) throw new Error("this window is not attached to the gateway yet");
      data.memory = (await d.host("memory.call", { identity, method: "list", args: { limit: 100 } }))["memories"] as MemoryRow[];
      delete data.memoryError;
    } catch (e) {
      delete data.memory;
      data.memoryError = err(e);
    }
    trees.memory.refresh();
  };

  const refreshAll = (): void => {
    for (const t of Object.values(trees)) t.refresh();
    void pull().catch((e: unknown) => d.log(`view refresh failed: ${err(e)}`));
  };
  const timer = setInterval(() => void pull().catch((e: unknown) => d.log(`view refresh failed: ${err(e)}`)), POLL_MS);
  const confirmCancel = async (id: string): Promise<void> => {
    const ok = await vscode.window.showWarningMessage(`Cancel task ${id}? It stops waiting for you and its chat tab is closed. Nothing was sent by CodeMCP and nothing is undone in the provider's chat.`, { modal: true }, "Cancel task");
    const identity = d.identity();
    if (ok === "Cancel task" && identity) {
      await d.host("agents.monitor", { identity, cancel: id });
      await pull();
    }
  };
  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(`CodeMCP: could not ${what}: ${err(e)}`); }
  };

  const flow: FlowDeps = {
    gateway: d.gateway,
    host: d.host,
    identity: d.identity,
    ui: {
      confirm: async (message, detail, button) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button,
      choose: (message, detail, buttons) => Promise.resolve(vscode.window.showWarningMessage(message, { modal: true, detail }, ...buttons)),
      paste: (title, prompt) => Promise.resolve(vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true })),
      copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      info: (m) => { void vscode.window.showInformationMessage(m); },
      warn: (m) => { void vscode.window.showWarningMessage(m); },
    },
  };
  const taskOf = (n?: Node): TaskRef | undefined => {
    const row = n?.id.startsWith("ag.") ? data.agents?.find((r) => r.agentId === n.id.slice(3)) : undefined;
    return row ? { agentId: row.agentId, provider: row.provider, attempt: row.attempt ?? 1 } : undefined;
  };
  const providerOf = (n?: Node): ProviderRef | undefined => {
    const row = n?.id.startsWith("bp.provider.") ? data.providers?.find((r) => r.id === n.id.slice(12)) : undefined;
    return row ? { id: row.id, name: row.name } : undefined;
  };

  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    ...Object.values(trees),
    ...Object.values(views),
    views.skills.onDidChangeVisibility((e) => { if (e.visible) void loadSkills(); }),
    views.memory.onDidChangeVisibility((e) => { if (e.visible) void loadMemory(); }),
    views.agents.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    views.providers.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    views.work.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    views.activity.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    views.mcp.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    views.diagnostics.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
    vscode.commands.registerCommand("codemcp.views.refresh", guard("refresh", async () => { await Promise.all([pull(true), loadSkills(), loadMemory()]); })),
    vscode.commands.registerCommand("codemcp.activity.filter", async () => {
      const t = await vscode.window.showInputBox({ title: "Filter CodeMCP activity", prompt: "Matches tool, caller, category, approval and outcome. Empty clears the filter.", value: filter.text });
      if (t !== undefined) { filter = { text: t }; trees.activity.refresh(); }
    }),
    vscode.commands.registerCommand("codemcp.activity.clearFilter", () => { filter = { text: "" }; trees.activity.refresh(); }),
    vscode.commands.registerCommand("codemcp.diagnostics.copy", guard("copy diagnostics", async () => {
      await pull(true);
      await vscode.env.clipboard.writeText(diagnosticsText(state()));
      void vscode.window.showInformationMessage("CodeMCP: diagnostics copied (no tokens, keys, URLs' queries or local paths).");
    })),
    vscode.commands.registerCommand("codemcp.settings.open", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:mewisme.codemcp-ui")),
    vscode.commands.registerCommand("codemcp.agent.cancel", guard("cancel the agent", async () => {
      const el = views.agents.selection[0];
      if (el?.id.startsWith("ag.")) await confirmCancel(el.id.slice(3));
    })),
    vscode.commands.registerCommand("codemcp.agent.cancelItem", (n?: Node) => guard("cancel the agent", async () => { if (n?.id.startsWith("ag.")) await confirmCancel(n.id.slice(3)); })()),
    vscode.commands.registerCommand("codemcp.agent.revive", (n?: Node) => guard("revive the agent", async () => {
      const identity = d.identity();
      if (!n?.id.startsWith("ag.") || !identity) return;
      const message = await vscode.window.showInputBox({ title: `Start ${n.id.slice(3)} again as a new conversation`, prompt: "A new attempt opens a NEW private chat and starts from this message. The earlier chat cannot be resumed and its prompt is not resubmitted.", ignoreFocusOut: true });
      if (message === undefined || message.trim() === "") return;
      await d.host("agents.monitor", { identity, revive: n.id.slice(3), message });
      await pull();
    })()),
    vscode.commands.registerCommand("codemcp.agent.openChat", (n?: Node) => guard("open the chat", async () => { const t = taskOf(n); if (t && await openPrivateChat(flow, t)) await copyPrompt(flow, t); await pull(); })()),
    vscode.commands.registerCommand("codemcp.agent.copyPrompt", (n?: Node) => guard("copy the prompt", async () => { const t = taskOf(n); if (t) await copyPrompt(flow, t); })()),
    vscode.commands.registerCommand("codemcp.agent.pasteReply", (n?: Node) => guard("hand back the reply", async () => { const t = taskOf(n); if (t) { await pasteReply(flow, t); await pull(); } })()),
    vscode.commands.registerCommand("codemcp.provider.login", (n?: Node) => guard("open the sign-in tab", async () => { const r = providerOf(n); if (r) { await providerLogin(flow, r); await pull(true); } })()),
    vscode.commands.registerCommand("codemcp.provider.done", (n?: Node) => guard("finish signing in", async () => { const r = providerOf(n); if (r) { const s = await providerDone(flow, r); void vscode.window.showInformationMessage(`CodeMCP: ${r.name}: ${s}`); await pull(true); } })()),
    vscode.commands.registerCommand("codemcp.provider.verify", (n?: Node) => guard("check the sign-in", async () => { const r = providerOf(n); if (r) { const s = await providerVerify(flow, r); void vscode.window.showInformationMessage(`CodeMCP: ${r.name}: ${s.replace(/_/g, " ")}`); await pull(true); } })()),
    vscode.commands.registerCommand("codemcp.provider.disconnect", (n?: Node) => guard("disconnect", async () => { const r = providerOf(n); if (r) { await providerDisconnect(flow, r); await pull(true); } })()),
    vscode.commands.registerCommand("codemcp.provider.forget", (n?: Node) => guard("forget the sign-in data", async () => { const r = providerOf(n); if (r) { await providerForget(flow, r); await pull(true); } })()),
    vscode.commands.registerCommand("codemcp.browser.closeAll", guard("close browser sessions", async () => {
      const ok = await vscode.window.showWarningMessage("Close every CodeMCP browser session? Open pages are discarded.", { modal: true }, "Close sessions");
      if (ok === "Close sessions") { await d.gateway("browser.closeAll", {}); await pull(); }
    })),
  );
  void loadSkills();
  void loadMemory();
  return {
    refresh: refreshAll,
    model: (name: string): Node[] => (name in trees ? trees[name as Name].current() : []),
  };
}

