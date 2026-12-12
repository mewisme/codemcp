// The editor side of the call history: read-only documents for stored payloads, the live log, and the human actions
// (capture settings, export, clear). Every one of them runs in this trusted window; none is reachable by an MCP caller or by
// anything the Control Center page can name (the page can only pass an allowlisted action id and a validated target).
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { tr } from "../i18n.js";
import { confirmPick } from "./flow-vscode.js";
import type { TraceFeed, TraceCall } from "./trace-feed.js";

export const TRACE_SCHEME = "codemcp-trace";
const PAYLOAD_URI = /^\/(sp-[0-9a-f]{32})\/(input|output|error)\.json$/;
const TARGET = /^(sp-[0-9a-f]{32}):(input|output|error)$/;
const PAGE_BYTES = 192 * 1024;
const MAX_DOC_BYTES = 4 * 1024 * 1024;

export interface TraceCommandDeps {
  feed: TraceFeed;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
}

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : tr("request failed"));

/** The text of one stored payload, read in bounded pages (never the whole store, never more than the cap). */
async function readPayload(d: TraceCommandDeps, span: string, kind: string): Promise<string> {
  let out = "";
  let offset = 0;
  let epoch: number | undefined;
  for (;;) {
    const r = await d.request("trace.payload", { spanId: span, kind, offset, maxBytes: PAGE_BYTES, ...(epoch !== undefined ? { epoch } : {}) });
    epoch = typeof r["epoch"] === "number" ? r["epoch"] : epoch;
    out += typeof r["text"] === "string" ? r["text"] : "";
    const next = typeof r["nextOffset"] === "number" ? r["nextOffset"] : offset;
    if (r["eof"] === true || next <= offset) return out;
    if (next >= MAX_DOC_BYTES) return `${out}\n${tr("… cut here: the rest of this content is not shown. Export the call to get all of it.")}`;
    offset = next;
  }
}

function line(c: TraceCall, type: string, at: number): string {
  const who = c.agentId ? `${c.principal}/${c.agentId}` : c.principal;
  const base = `${new Date(at || Date.now()).toISOString()} #${c.lastSeq} ${c.tool} [${c.category}] ${who}`;
  switch (type) {
    case "call.received": return `${base} ${tr("received")}`;
    case "approval.requested": return `${base} ${tr("waiting for approval")}`;
    case "call.dispatched": return `${base} ${tr("running")} (${tr("approval")}: ${c.approval ?? "none"})`;
    case "call.finished": return `${base} -> ${c.status} ${c.outcome ?? ""} (${c.durationMs ?? "?"} ms)`;
    case "call.recovered": return `${base} -> ${tr("outcome unknown after a restart")}`;
    default: return `${base} ${type}`;
  }
}

export function registerTrace(context: vscode.ExtensionContext, d: TraceCommandDeps): void {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  let channel: vscode.OutputChannel | undefined;
  let tail: { dispose(): void } | undefined;
  let hold: { dispose(): void } | undefined;

  const guard = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(tr("CodeMCP: could not {0}: {1}", what, problem(e))); }
  };

  const openPayload = (arg: unknown): Promise<void> => guard(tr("open the stored content"), async () => {
    const m = typeof arg === "string" ? TARGET.exec(arg) : null;
    if (!m) throw new Error(tr("choose a call in the Control Center"));
    const uri = vscode.Uri.from({ scheme: TRACE_SCHEME, path: `/${m[1]}/${m[2]}.json` });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
  });

  const showLive = (): Promise<void> => guard(tr("open the live log"), async () => {
    const ch = channel ??= vscode.window.createOutputChannel("CodeMCP Activity");
    if (!tail) {
      // Live from now on: this subscribes the window to the stream and appends each event as it is committed.
      hold = d.feed.acquire();
      tail = d.feed.onEvent((c, type, at) => ch.appendLine(line(c, type, at)));
      const r = await d.request("trace.list", { scope: "workspace", limit: 50 });
      const calls = (Array.isArray(r["calls"]) ? (r["calls"] as { tool?: string }[]) : []).length;
      ch.appendLine(tr("Live log of tool calls in this workspace. New calls are appended as they happen; {0} earlier calls are in the Control Center under Tools and data. Input and output are not written here.", calls));
    }
    ch.show(true);
  });

  const configure = (): Promise<void> => guard(tr("change capture settings"), async () => {
    const cur = (await d.request("trace.policy.get", {})) as { mode?: string; ttlDays?: number; maxBytes?: number };
    const what = await vscode.window.showQuickPick([
      { label: tr("Capture mode"), description: cur.mode === "metadata_only" ? tr("Metadata only") : cur.mode === "debug" ? tr("Debug") : tr("Safe full trace"), key: "mode" },
      { label: tr("Keep history for"), description: tr("{0} days", cur.ttlDays ?? 30), key: "ttl" },
      { label: tr("Storage limit"), description: tr("{0} MiB", Math.round((cur.maxBytes ?? 0) / 1048576)), key: "size" },
    ], { title: tr("CodeMCP: call history settings"), placeHolder: tr("What do you want to change?") });
    if (!what) return;
    let patch: Record<string, unknown> | undefined;
    if (what.key === "mode") {
      const m = await vscode.window.showQuickPick([
        { label: tr("Safe full trace"), detail: tr("Stores the input and the result of each call with secrets masked. Credential files, cookies, tokens and key material are never stored. Recommended."), key: "safe_full" },
        { label: tr("Metadata only"), detail: tr("Lists calls (who, what tool, outcome, time) but stores no input or output."), key: "metadata_only" },
        { label: tr("Debug capture for 30 minutes"), detail: tr("Allows much larger payloads for a short time, then goes back to Safe full trace by itself. Credentials are still never stored."), key: "debug" },
      ], { title: tr("CodeMCP: capture mode"), placeHolder: tr("Applies to new calls only. Nothing already stored changes.") });
      if (!m) return;
      patch = m.key === "debug" ? { mode: "debug", debugMinutes: 30 } : { mode: m.key };
    } else if (what.key === "ttl") {
      const t = await vscode.window.showQuickPick([7, 30, 90, 365].map((n) => ({ label: tr("{0} days", n), n })), { title: tr("CodeMCP: keep history for"), placeHolder: tr("Older finished calls are removed automatically.") });
      if (!t) return;
      patch = { ttlDays: t.n };
    } else {
      const s = await vscode.window.showQuickPick([64, 256, 1024, 4096].map((n) => ({ label: tr("{0} MiB", n), n })), { title: tr("CodeMCP: storage limit"), placeHolder: tr("When the history is larger, the oldest finished calls are removed first.") });
      if (!s) return;
      patch = { maxBytes: s.n * 1048576 };
    }
    await d.request("trace.policy.set", { patch });
    await d.feed.refreshHealth();
    void vscode.window.showInformationMessage(tr("CodeMCP: call history settings saved."));
  });

  const exportHistory = (): Promise<void> => guard(tr("export the history"), async () => {
    const v = d.feed.view();
    const scopeWord = v.scope === "workspace" ? tr("this workspace") : tr("all workspaces");
    const mode = await vscode.window.showQuickPick([
      { label: tr("Calls only (metadata)"), detail: tr("Who called which tool, when, the outcome and the capture status. No input or output."), payloads: false },
      { label: tr("Calls with stored input and output"), detail: tr("Also writes the stored content, which was masked when it was recorded and is masked again now. A secret in a form CodeMCP does not recognise could still be in it: read the file before you share it."), payloads: true },
    ], { title: tr("CodeMCP: export call history ({0})", scopeWord), placeHolder: tr("What goes into the file? Nothing is uploaded anywhere.") });
    if (!mode) return;
    const target = await vscode.window.showSaveDialog({ title: tr("Export call history"), saveLabel: tr("Export"), filters: { JSON: ["json"] }, defaultUri: vscode.Uri.file(`codemcp-activity-${new Date().toISOString().slice(0, 10)}.json`) });
    if (!target) return;
    const r = await d.request("trace.export", { scope: v.scope, text: v.text, status: v.status === "all" ? "" : v.status, payloads: mode.payloads });
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(JSON.stringify(r, null, 2)));
    const manifest = (r["manifest"] ?? {}) as { count?: number; truncated?: boolean };
    void vscode.window.showInformationMessage(manifest.truncated ? tr("CodeMCP: exported the newest {0} calls (the export is size-limited). Nothing was uploaded.", manifest.count ?? 0) : tr("CodeMCP: exported {0} calls. Nothing was uploaded.", manifest.count ?? 0));
  });

  const clearHistory = (): Promise<void> => guard(tr("clear the history"), async () => {
    const scope = await vscode.window.showQuickPick([
      { label: tr("Finished calls of this workspace"), key: "workspace" },
      { label: tr("Finished calls of all workspaces"), key: "all" },
    ], { title: tr("CodeMCP: clear call history"), placeHolder: tr("Running calls are never stopped or removed.") });
    if (!scope) return;
    const ok = await confirmPick(tr("Clear the call history?"), tr("The stored list, input and output of finished calls are deleted. Calls that are running are kept and no work is stopped. This cannot be undone, and copies you exported earlier are not touched."), tr("Clear history"));
    if (!ok) return;
    const r = await d.request("trace.clear", { target: scope.key });
    const kept = typeof r["keptRunning"] === "number" ? r["keptRunning"] : 0;
    void vscode.window.showInformationMessage(tr("CodeMCP: removed {0} calls from the history. {1} running calls were kept. Recording continues.", typeof r["deletedCalls"] === "number" ? r["deletedCalls"] : 0, kept));
  });

  context.subscriptions.push(
    changed,
    { dispose: () => { tail?.dispose(); hold?.dispose(); channel?.dispose(); } },
    vscode.workspace.registerTextDocumentContentProvider(TRACE_SCHEME, {
      onDidChange: changed.event,
      provideTextDocumentContent: async (uri) => {
        const m = PAYLOAD_URI.exec(uri.path);
        if (!m || uri.scheme !== TRACE_SCHEME) return "";
        try { return await readPayload(d, m[1]!, m[2]!); } catch (e) { return `# ${tr("This content is no longer available: {0}", problem(e))}\n`; }
      },
    }),
    vscode.commands.registerCommand("codemcp.trace.openPayload", openPayload),
    vscode.commands.registerCommand("codemcp.trace.configure", configure),
    vscode.commands.registerCommand("codemcp.trace.export", exportHistory),
    vscode.commands.registerCommand("codemcp.trace.clear", clearHistory),
    vscode.commands.registerCommand("codemcp.showAuditLog", showLive),
  );
}
