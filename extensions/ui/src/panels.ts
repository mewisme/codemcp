import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import type { Approvals } from "./approvals.js";
import { activityNodes, agentNodes, workNodes, diagnosticsNodes, diagnosticsText, memoryNodes, mcpNodes, skillNodes, tunnelNodes, workspaceNodes, type ActivityFilter, type AgentRow, type WorkOverview, type AuditRow, type Features, type GatewayInfo, type MemoryRow, type Node, type SkillRow, type UiState } from "./models.js";
import type { Snapshot } from "./status.js";

const DIFF_SCHEME = "codemcp-agent-diff";
/** Text of the files shown in agent diffs; bounded by the host (1 MiB per side) and kept only while the window lives. */
const diffDocs = new Map<string, string>();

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


/** Registers the management views, their data refresh, and their commands. */
export function registerPanels(context: vscode.ExtensionContext, d: PanelDeps): { refresh(): void; model(name: string): Node[] } {
  const data: { work?: WorkOverview; workError?: string; info?: GatewayInfo; infoError?: string; agents?: AgentRow[]; agentsError?: string; audit?: AuditRow[]; skills?: { list: SkillRow[]; problems: { location: string; reason: string }[] }; skillsError?: string; memory?: MemoryRow[]; memoryError?: string } = {};
  let filter: ActivityFilter = { text: "" };
  const state = (): UiState => {
    const ap = d.approvals();
    return { snapshot: d.snapshot(), info: data.info, infoError: data.infoError, agents: data.agents, agentsError: data.agentsError, audit: data.audit, approvals: { pending: ap?.pendingList() ?? [], history: ap?.history ?? [] }, features: d.features(), now: Date.now() };
  };
  const trees = {
    workspace: new NodeTree(() => workspaceNodes(d.snapshot())),
    mcp: new NodeTree(() => mcpNodes(d.snapshot(), data.info, data.infoError)),
    tunnels: new NodeTree(() => tunnelNodes(d.snapshot())),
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
    const identity = d.identity();
    if (identity && (force || visible("agents"))) {
      jobs.push(d.host("agents.monitor", { identity }).then((r) => { data.agents = (r["agents"] as AgentRow[] | undefined) ?? []; delete data.agentsError; }, (e: unknown) => { delete data.agents; data.agentsError = err(e); }));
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
    const ok = await vscode.window.showWarningMessage(`Cancel agent ${id}? Its whole process tree is killed; changes it already made are not undone.`, { modal: true }, "Cancel agent");
    const identity = d.identity();
    if (ok === "Cancel agent" && identity) {
      await d.host("agents.monitor", { identity, cancel: id });
      await pull();
    }
  };
  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(`CodeMCP: could not ${what}: ${err(e)}`); }
  };

  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    ...Object.values(trees),
    ...Object.values(views),
    views.skills.onDidChangeVisibility((e) => { if (e.visible) void loadSkills(); }),
    views.memory.onDidChangeVisibility((e) => { if (e.visible) void loadMemory(); }),
    views.agents.onDidChangeVisibility((e) => { if (e.visible) void pull(); }),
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
      const message = await vscode.window.showInputBox({ title: `Revive ${n.id.slice(3)}`, prompt: "A new attempt resumes the agent's session with this message. The earlier attempt's effects are unknown and are not repeated; the agent is told to inspect the files first.", ignoreFocusOut: true });
      if (message === undefined || message.trim() === "") return;
      await d.host("agents.monitor", { identity, revive: n.id.slice(3), message });
      await pull();
    })()),
    vscode.commands.registerCommand("codemcp.agent.viewCopy", (n?: Node) => guard("show the agent's changes", async () => {
      const identity = d.identity();
      if (!n?.id.startsWith("ag.") || !identity) return;
      const agentId = n.id.slice(3);
      const list = await d.host("agents.worktree", { identity, agentId });
      const files = (list["files"] as { path: string; status: string; binary: boolean }[] | undefined) ?? [];
      const pick = await vscode.window.showQuickPick(files.map((f) => ({ label: f.path, description: f.binary ? "binary (cannot be shown)" : f.status === "A" ? "added" : f.status === "D" ? "deleted" : "modified" })), { title: `Changes in the isolated copy of ${agentId} (${String(list["state"])})`, placeHolder: files.length ? "Open a file's diff against what the agent started from" : "The agent has not changed anything" });
      if (!pick) return;
      const f = await d.host("agents.worktree", { identity, agentId, path: pick.label });
      const key = `${agentId}/${pick.label}`;
      diffDocs.set(`b/${key}`, String(f["before"] ?? ""));
      diffDocs.set(`a/${key}`, String(f["after"] ?? ""));
      await vscode.commands.executeCommand("vscode.diff", vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/b/${key}` }), vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/a/${key}` }), `${pick.label} (baseline ↔ ${agentId})`);
    })()),
    vscode.commands.registerCommand("codemcp.agent.discardCopy", (n?: Node) => guard("discard the isolated copy", async () => {
      const identity = d.identity();
      if (!n?.id.startsWith("ag.") || !identity) return;
      const ok = await vscode.window.showWarningMessage(`Delete the isolated copy of ${n.id.slice(3)}? Changes in it that were not integrated into your workspace are lost.`, { modal: true }, "Delete copy");
      if (ok !== "Delete copy") return;
      await d.host("agents.monitor", { identity, discard: n.id.slice(3), force: true });
      await pull();
    })()),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, { provideTextDocumentContent: (uri) => diffDocs.get(uri.path.slice(1)) ?? "" }),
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

