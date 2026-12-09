import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";

export interface ManageDeps {
  /** Calls the workspace host (bound to this window). */
  call(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Workspace identity of this window's folders, if known. */
  identity(): string | undefined;
}

type Mem = { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number };

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : "request failed");

async function guarded(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    void vscode.window.showErrorMessage(`CodeMCP: could not ${what}: ${problem(e)}`);
  }
}

/** Memory, skills and context views: everything is read from or sent to the workspace host; nothing is stored here. */
export function registerManagement(context: vscode.ExtensionContext, d: ManageDeps): void {
  const mem = async (method: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const identity = d.identity();
    if (!identity) throw new Error("this window is not attached to the gateway yet");
    return d.call("memory.call", { identity, method, args });
  };

  const manage = async (): Promise<void> => {
    const list = (await mem("list", { limit: 100 }))["memories"] as Mem[];
    type Item = vscode.QuickPickItem & { action: "add" | "export" | "import" | "adopt" | "mem"; m?: Mem };
    const items: Item[] = [
      { label: "$(add) Add a memory…", action: "add" },
      { label: "$(export) Export memory to a file…", action: "export" },
      { label: "$(cloud-download) Import memory from a file…", action: "import" },
      { label: "$(history) Adopt memory from another workspace's database…", action: "adopt" },
      { label: "", kind: vscode.QuickPickItemKind.Separator, action: "mem" },
      ...list.map((m): Item => ({ label: `${m.verified ? "$(verified)" : "$(question)"} ${m.text.replace(/\s+/g, " ").slice(0, 80)}`, description: `${m.scope} · ${m.kind}`, detail: `${m.verified ? "verified by you" : `UNVERIFIED claim from ${m.source} (${m.principal}), confidence ${m.confidence}`} · ${new Date(m.createdAtUnixMs).toLocaleString()}`, action: "mem", m })),
    ];
    const pick = await vscode.window.showQuickPick(items, { title: "CodeMCP memory (private to this workspace, never stored in the project)", placeHolder: list.length ? "Select a memory to edit, verify or delete" : "No memories yet" });
    if (!pick) return;
    if (pick.action === "add") {
      const text = await vscode.window.showInputBox({ title: "Add a memory", prompt: "Credentials and secrets are refused", ignoreFocusOut: true });
      if (text) await mem("save", { text, kind: "fact", confidence: 1 });
    } else if (pick.action === "export") {
      const doc = await mem("export");
      const uri = await vscode.window.showSaveDialog({ title: "Export CodeMCP memory", filters: { JSON: ["json"] }, saveLabel: "Export" });
      if (uri) await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(doc, null, 2)));
    } else if (pick.action === "import") {
      const picked = await vscode.window.showOpenDialog({ title: "Import CodeMCP memory", canSelectMany: false, filters: { JSON: ["json"] }, openLabel: "Import" });
      const file = picked?.[0];
      if (!file) return;
      const bytes = await vscode.workspace.fs.readFile(file);
      if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("the file is too large to be a memory export");
      const doc = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      const ok = await vscode.window.showWarningMessage("Import memories into this workspace? Entries are re-checked (credentials are skipped), added as unverified imports, and nothing existing changes.", { modal: true }, "Import");
      if (ok === "Import") {
        const r = await mem("import", { document: doc });
        void vscode.window.showInformationMessage(`CodeMCP: imported ${String(r["added"])} memories, skipped ${String(r["skipped"])}.`);
      }
    } else if (pick.action === "adopt") {
      const picked = await vscode.window.showOpenDialog({ title: "Memory database of the previous workspace (memory.sqlite)", canSelectMany: false, openLabel: "Adopt" });
      const file = picked?.[0];
      if (!file) return;
      const ok = await vscode.window.showWarningMessage("Copy durable memories from that database into this workspace? The other database is only read.", { modal: true }, "Adopt");
      if (ok === "Adopt") {
        const r = await mem("adopt", { path: file.fsPath });
        void vscode.window.showInformationMessage(`CodeMCP: adopted ${String(r["added"])} memories, skipped ${String(r["skipped"])}.`);
      }
    } else if (pick.m) {
      const m = pick.m;
      const act = await vscode.window.showQuickPick([m.verified ? "Edit text" : "Verify as correct", ...(m.verified ? [] : ["Edit text"]), "Delete"], { title: m.text.slice(0, 80) });
      if (act === "Verify as correct") await mem("update", { id: m.id, verified: true, confidence: 1 });
      else if (act === "Edit text") {
        const text = await vscode.window.showInputBox({ title: "Edit memory (your edit makes it a verified fact)", value: m.text, ignoreFocusOut: true });
        if (text && text !== m.text) await mem("update", { id: m.id, text, verified: true, confidence: 1 });
      } else if (act === "Delete") await mem("delete", { id: m.id });
    }
  };

  const skills = async (): Promise<void> => {
    const r = await d.call("skills.list", {});
    const list = r["skills"] as { name: string; description: string; scope: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }[];
    const problems = r["problems"] as { location: string; reason: string }[];
    const items: vscode.QuickPickItem[] = list.map((s) => ({ label: `$(book) ${s.name}`, description: `${s.scope} · ${s.location}${s.userInvocable ? "" : " · hidden from / menu"}${s.disableModelInvocation ? " · manual only" : ""}`, detail: `${s.description}${s.shadows.length ? `\nHides: ${s.shadows.join(", ")}` : ""}` }));
    for (const p of problems) items.push({ label: `$(warning) ${p.location}`, description: "not loaded", detail: p.reason });
    await vscode.window.showQuickPick(items, { title: "CodeMCP skills (project overrides personal; the same list MCP clients see)", placeHolder: items.length ? "Skills found" : "No skills found in .github/skills, .claude/skills, .agents/skills or the personal equivalents" });
  };

  type Agent = { agentId: string; state: string; provider: string; statusMessage?: string; parentId?: string; controller?: string; turnCount?: number; attempt?: number };
  const agents = async (): Promise<void> => {
    const identity = d.identity();
    if (!identity) throw new Error("this window is not attached to the gateway yet");
    const list = (await d.call("agents.monitor", { identity }))["agents"] as Agent[];
    const active = (a: Agent): boolean => ["queued", "starting", "working", "awaiting_login", "needs_user_action"].includes(a.state);
    const items = list.map((a) => ({
      label: `${active(a) ? "$(sync~spin)" : a.state === "failed" || a.state === "interrupted" || a.state === "provider_blocked" ? "$(error)" : "$(check)"} ${a.agentId}`,
      description: `${a.state} · ${a.provider}${a.parentId ? ` · child of ${a.parentId}` : ""}`,
      detail: `${a.statusMessage ?? ""} · started by ${a.controller ?? "unknown"}`,
      a,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: "CodeMCP chat tasks (every task of this workspace, whoever created it)", placeHolder: items.length ? "Select an unfinished task to cancel it (open its chat from the Agent Tasks view)" : "No chat tasks yet" });
    if (!pick || !active(pick.a)) return;
    const ok = await vscode.window.showWarningMessage(`Cancel task ${pick.a.agentId}? It stops waiting for you; nothing was sent by CodeMCP.`, { modal: true }, "Cancel task");
    if (ok === "Cancel task") await d.call("agents.monitor", { identity, cancel: pick.a.agentId });
  };

  let channel: vscode.OutputChannel | undefined;
  const debugContext = async (): Promise<void> => {
    const r = await d.call("context.build", {});
    const ch = (channel ??= vscode.window.createOutputChannel("CodeMCP Context"));
    ch.clear();
    const sources = r["sources"] as { id: string; bytes: number; budget: number; truncated: boolean; cached: boolean; ms: number; origin: string }[];
    ch.appendLine(`Context selection: ${String(r["totalBytes"])} of ${String(r["maxBytes"])} bytes; dropped: ${(r["droppedSources"] as string[]).join(", ") || "none"}`);
    for (const s of sources) ch.appendLine(`- ${s.id}: ${s.bytes}/${s.budget} bytes${s.truncated ? " (truncated)" : ""}, ${s.cached ? "cache hit" : "computed"}, ${s.ms} ms — ${s.origin}`);
    ch.appendLine("\n----- what an MCP client receives from project_context -----\n");
    ch.appendLine(String(r["text"]));
    ch.show(true);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("codemcp.memory.manage", () => guarded("manage memory", manage)),
    vscode.commands.registerCommand("codemcp.agents.monitor", () => guarded("show agents", agents)),
    vscode.commands.registerCommand("codemcp.skills.list", () => guarded("list skills", skills)),
    vscode.commands.registerCommand("codemcp.context.debug", () => guarded("build the context preview", debugContext)),
  );
}
