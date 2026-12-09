import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { confirmPick } from "./flow-vscode.js";
import { tr } from "../i18n.js";

export interface ManageDeps {
  /** Calls the workspace host (bound to this window). */
  call(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Workspace identity of this window's folders, if known. */
  identity(): string | undefined;
}

type Mem = { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number };

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : tr("request failed"));

async function guarded(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    void vscode.window.showErrorMessage(tr("CodeMCP: could not {0}: {1}", what, problem(e)));
  }
}

/** Memory, skills and context views: everything is read from or sent to the workspace host; nothing is stored here. */
export function registerManagement(context: vscode.ExtensionContext, d: ManageDeps): void {
  const mem = async (method: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const identity = d.identity();
    if (!identity) throw new Error(tr("this window is not attached to the gateway yet"));
    return d.call("memory.call", { identity, method, args });
  };

  const manage = async (): Promise<void> => {
    const list = (await mem("list", { limit: 100 }))["memories"] as Mem[];
    type Item = vscode.QuickPickItem & { action: "add" | "export" | "import" | "adopt" | "mem"; m?: Mem };
    const items: Item[] = [
      { label: tr("$(add) Add a memory…"), action: "add" },
      { label: tr("$(export) Export memory to a file…"), action: "export" },
      { label: tr("$(cloud-download) Import memory from a file…"), action: "import" },
      { label: tr("$(history) Adopt memory from another workspace's database…"), action: "adopt" },
      { label: "", kind: vscode.QuickPickItemKind.Separator, action: "mem" },
      ...list.map((m): Item => ({ label: `${m.verified ? "$(verified)" : "$(question)"} ${m.text.replace(/\s+/g, " ").slice(0, 80)}`, description: `${m.scope} · ${m.kind}`, detail: `${m.verified ? tr("verified by you") : tr("UNVERIFIED claim from {0} ({1}), confidence {2}", m.source, m.principal, m.confidence)} · ${new Date(m.createdAtUnixMs).toLocaleString()}`, action: "mem", m })),
    ];
    const pick = await vscode.window.showQuickPick(items, { title: tr("CodeMCP memory (private to this workspace, never stored in the project)"), placeHolder: list.length ? tr("Select a memory to edit, verify or delete") : tr("No memories yet") });
    if (!pick) return;
    if (pick.action === "add") {
      const text = await vscode.window.showInputBox({ title: tr("Add a memory"), prompt: tr("Credentials and secrets are refused"), ignoreFocusOut: true });
      if (text) await mem("save", { text, kind: "fact", confidence: 1 });
    } else if (pick.action === "export") {
      const doc = await mem("export");
      const uri = await vscode.window.showSaveDialog({ title: tr("Export CodeMCP memory"), filters: { JSON: ["json"] }, saveLabel: tr("Export") });
      if (uri) await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(doc, null, 2)));
    } else if (pick.action === "import") {
      const picked = await vscode.window.showOpenDialog({ title: tr("Import CodeMCP memory"), canSelectMany: false, filters: { JSON: ["json"] }, openLabel: tr("Import") });
      const file = picked?.[0];
      if (!file) return;
      const bytes = await vscode.workspace.fs.readFile(file);
      if (bytes.byteLength > 8 * 1024 * 1024) throw new Error(tr("the file is too large to be a memory export"));
      const doc = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      const ok = await confirmPick(tr("Import memories into this workspace?"), tr("Entries are re-checked (credentials are skipped), added as unverified imports, and nothing existing changes."), tr("Import"));
      if (ok) {
        const r = await mem("import", { document: doc });
        void vscode.window.showInformationMessage(tr("CodeMCP: imported {0} memories, skipped {1}.", String(r["added"]), String(r["skipped"])));
      }
    } else if (pick.action === "adopt") {
      const picked = await vscode.window.showOpenDialog({ title: tr("Memory database of the previous workspace (memory.sqlite)"), canSelectMany: false, openLabel: tr("Adopt") });
      const file = picked?.[0];
      if (!file) return;
      const ok = await confirmPick(tr("Copy durable memories from that database into this workspace?"), tr("The other database is only read."), tr("Adopt"));
      if (ok) {
        const r = await mem("adopt", { path: file.fsPath });
        void vscode.window.showInformationMessage(tr("CodeMCP: adopted {0} memories, skipped {1}.", String(r["added"]), String(r["skipped"])));
      }
    } else if (pick.m) {
      const m = pick.m;
      const editLabel = tr("Edit text");
      const verifyLabel = tr("Verify as correct");
      const deleteLabel = tr("Delete");
      const act = await vscode.window.showQuickPick([m.verified ? editLabel : verifyLabel, ...(m.verified ? [] : [editLabel]), deleteLabel], { title: m.text.slice(0, 80) });
      if (act === verifyLabel) await mem("update", { id: m.id, verified: true, confidence: 1 });
      else if (act === editLabel) {
        const text = await vscode.window.showInputBox({ title: tr("Edit memory (your edit makes it a verified fact)"), value: m.text, ignoreFocusOut: true });
        if (text && text !== m.text) await mem("update", { id: m.id, text, verified: true, confidence: 1 });
      } else if (act === deleteLabel) await mem("delete", { id: m.id });
    }
  };

  const skills = async (): Promise<void> => {
    const r = await d.call("skills.list", {});
    const list = r["skills"] as { name: string; description: string; scope: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }[];
    const problems = r["problems"] as { location: string; reason: string }[];
    const items: vscode.QuickPickItem[] = list.map((s) => ({ label: `$(book) ${s.name}`, description: `${s.scope} · ${s.location}${s.userInvocable ? "" : ` · ${tr("hidden from / menu")}`}${s.disableModelInvocation ? ` · ${tr("manual only")}` : ""}`, detail: `${s.description}${s.shadows.length ? `\n${tr("Hides: {0}", s.shadows.join(", "))}` : ""}` }));
    for (const p of problems) items.push({ label: `$(warning) ${p.location}`, description: tr("not loaded"), detail: p.reason });
    await vscode.window.showQuickPick(items, { title: tr("CodeMCP skills (project overrides personal; the same list MCP clients see)"), placeHolder: items.length ? tr("Skills found") : tr("No skills found in .github/skills, .claude/skills, .agents/skills or the personal equivalents") });
  };

  type Agent = { agentId: string; state: string; provider: string; statusMessage?: string; parentId?: string; controller?: string; turnCount?: number; attempt?: number };
  const agents = async (): Promise<void> => {
    const identity = d.identity();
    if (!identity) throw new Error(tr("this window is not attached to the gateway yet"));
    const list = (await d.call("agents.monitor", { identity }))["agents"] as Agent[];
    const active = (a: Agent): boolean => ["queued", "starting", "working", "awaiting_login", "needs_user_action"].includes(a.state);
    const items = list.map((a) => ({
      label: `${active(a) ? "$(sync~spin)" : a.state === "failed" || a.state === "interrupted" || a.state === "provider_blocked" ? "$(error)" : "$(check)"} ${a.agentId}`,
      description: `${a.state} · ${a.provider}${a.parentId ? ` · ${tr("child of {0}", a.parentId)}` : ""}`,
      detail: `${a.statusMessage ?? ""} · ${tr("started by {0}", a.controller ?? tr("unknown"))}`,
      a,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: tr("CodeMCP chat tasks (every task of this workspace, whoever created it)"), placeHolder: items.length ? tr("Select an unfinished task to cancel it (open its chat from the Agent Tasks view)") : tr("No chat tasks yet") });
    if (!pick || !active(pick.a)) return;
    const ok = await confirmPick(tr("Cancel task {0}?", pick.a.agentId), tr("It stops waiting for you; nothing was sent by CodeMCP."), tr("Cancel task"));
    if (ok) await d.call("agents.monitor", { identity, cancel: pick.a.agentId });
  };

  let channel: vscode.OutputChannel | undefined;
  const debugContext = async (): Promise<void> => {
    const r = await d.call("context.build", {});
    const ch = (channel ??= vscode.window.createOutputChannel("CodeMCP Context"));
    ch.clear();
    const sources = r["sources"] as { id: string; bytes: number; budget: number; truncated: boolean; cached: boolean; ms: number; origin: string }[];
    ch.appendLine(tr("Context selection: {0} of {1} bytes; dropped: {2}", String(r["totalBytes"]), String(r["maxBytes"]), (r["droppedSources"] as string[]).join(", ") || tr("none")));
    for (const s of sources) ch.appendLine(`- ${s.id}: ${tr("{0}/{1} bytes", s.bytes, s.budget)}${s.truncated ? ` ${tr("(truncated)")}` : ""}, ${s.cached ? tr("cache hit") : tr("computed")}, ${tr("{0} ms", s.ms)} — ${s.origin}`);
    ch.appendLine(`\n${tr("----- what an MCP client receives from project_context -----")}\n`);
    ch.appendLine(String(r["text"]));
    ch.show(true);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("codemcp.memory.manage", () => guarded(tr("manage memory"), manage)),
    vscode.commands.registerCommand("codemcp.agents.monitor", () => guarded(tr("show agents"), agents)),
    vscode.commands.registerCommand("codemcp.skills.list", () => guarded(tr("list skills"), skills)),
    vscode.commands.registerCommand("codemcp.context.debug", () => guarded(tr("build the context preview"), debugContext)),
  );
}
