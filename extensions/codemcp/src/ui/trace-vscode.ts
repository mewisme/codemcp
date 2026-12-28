// The editor side of the call history: read-only documents for stored payloads, the live log, and the human actions
// (capture settings, export, clear). Every one of them runs in this trusted window; none is reachable by an MCP caller or by
// anything the Control Center page can name (the page can only pass an allowlisted action id and a validated target).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { confirmPick, pickItem } from "./flow-vscode.js";
import { codeCell } from "./presentation/code-mode.js";
import { writeExport } from "./trace-export.js";
import type { TraceFeed, TraceCall } from "./trace-feed.js";

export const TRACE_SCHEME = "codemcp-trace";
/** `source` is the code of a Code Mode run, taken from its stored input; the suffix labels a masked or cut copy. */
const PAYLOAD_URI = /^\/(sp-[0-9a-f]{32})\/(?:(input|output|error)(?:\.redacted|\.partial)?\.json|source(?:\.redacted)?\.(?:js|ts|py))$/;
const TARGET = /^(sp-[0-9a-f]{32}):(input|output|error|code)$/;
const PAGE_BYTES = 192 * 1024;
const MAX_DOC_BYTES = 4 * 1024 * 1024;

export interface TraceCommandDeps {
  feed: TraceFeed;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
}

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));

/** The text of one stored payload, read in bounded pages (never the whole store, never more than the cap). */
async function readPayload(d: TraceCommandDeps, span: string, kind: string): Promise<{ text: string; cut: boolean; state: string }> {
  let out = "";
  let offset = 0;
  let epoch: number | undefined;
  for (;;) {
    const r = await d.request("trace.payload", { spanId: span, kind, offset, maxBytes: PAGE_BYTES, ...(epoch !== undefined ? { epoch } : {}) });
    epoch = typeof r["epoch"] === "number" ? r["epoch"] : epoch;
    out += typeof r["text"] === "string" ? r["text"] : "";
    const next = typeof r["nextOffset"] === "number" ? r["nextOffset"] : offset;
    const state = typeof r["state"] === "string" ? r["state"] : "";
    if (r["eof"] === true || next <= offset) return { text: out, cut: false, state };
    if (next >= MAX_DOC_BYTES) return { text: out, cut: true, state };
    offset = next;
  }
}

const isPartial = (state: string): boolean => state === "capped" || state === "partially_captured";

/** The exact code of a run from its stored input; an input that is not whole gives none. */
async function readSource(d: TraceCommandDeps, span: string): Promise<{ code: string; language: string; state: string }> {
  const input = await readPayload(d, span, "input");
  const record = (await d.request("trace.get", { spanId: span }))["call"] as { tool?: unknown } | undefined;
  const cell = input.cut ? undefined : codeCell(String(record?.tool), input.text);
  if (!cell) throw new Error(t("ui.trace_vscode.no_source_can_be_taken_from"));
  return { code: cell.code, language: cell.language, state: input.state };
}

function line(c: TraceCall, type: string, at: number): string {
  const who = c.agentId ? `${c.principal}/${c.agentId}` : c.principal;
  const base = `${new Date(at || Date.now()).toISOString()} #${c.lastSeq} ${c.tool} [${c.category}] ${who}`;
  switch (type) {
    case "call.received": return `${base} ${t("ui.trace_vscode.received")}`;
    case "approval.requested": return `${base} ${t("ui.trace_vscode.waiting_for_approval")}`;
    case "call.dispatched": return `${base} ${t("ui.log_viewer.running")} (${t("ui.trace_vscode.approval")}: ${c.approval ?? "none"})`;
    case "call.finished": return `${base} -> ${c.status} ${c.outcome ?? ""} (${c.durationMs ?? "?"} ms)`;
    case "call.recovered": return `${base} -> ${t("ui.trace_vscode.outcome_unknown_after_a_restart")}`;
    default: return `${base} ${type}`;
  }
}

export function registerTrace(context: vscode.ExtensionContext, d: TraceCommandDeps): void {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  let channel: vscode.OutputChannel | undefined;
  let tail: { dispose(): void } | undefined;
  let hold: { dispose(): void } | undefined;

  const guard = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: problem(e) })); }
  };

  const openPayload = (arg: unknown): Promise<void> => guard(t("ui.trace_vscode.open_the_stored_content"), async () => {
    const m = typeof arg === "string" ? TARGET.exec(arg) : null;
    if (!m) throw new Error(t("ui.trace_vscode.choose_a_call_in_the_control"));
    const span = m[1]!;
    const kind = m[2]!;
    let name: string;
    if (kind === "code") {
      const source = await readSource(d, span);
      name = `source${source.state === "redacted" ? ".redacted" : ""}.${source.language}`;
    } else {
      const detail = d.feed.view().detail;
      const state = detail?.call.spanId === span ? detail.payloads.find((p) => p.kind === kind)?.state ?? "" : "";
      name = `${kind}${state === "redacted" ? ".redacted" : isPartial(state) ? ".partial" : ""}.json`;
    }
    const uri = vscode.Uri.from({ scheme: TRACE_SCHEME, path: `/${span}/${name}` });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
  });

  /** Copies what is stored, whole and unaltered; says when that is masked or less than the call had. */
  const copyPayload = (arg: unknown): Promise<void> => guard(t("ui.trace_vscode.copy_the_stored_content"), async () => {
    const m = typeof arg === "string" ? TARGET.exec(arg) : null;
    if (!m) throw new Error(t("ui.trace_vscode.choose_a_call_in_the_control"));
    let text: string;
    let state: string;
    let cut = false;
    if (m[2] === "code") {
      const source = await readSource(d, m[1]!);
      text = source.code;
      state = source.state;
    } else ({ text, state, cut } = await readPayload(d, m[1]!, m[2]!));
    await vscode.env.clipboard.writeText(text);
    if (cut || isPartial(state)) void vscode.window.showWarningMessage(t("ui.trace_vscode.codemcp_copied_incomplete"));
    else void vscode.window.showInformationMessage(state === "redacted" ? t("ui.trace_vscode.codemcp_copied_secrets_masked") : t("ui.trace_vscode.codemcp_copied_the_stored_content"));
  });

  const showLive = (): Promise<void> => guard(t("ui.trace_vscode.open_the_live_log"), async () => {
    const ch = channel ??= vscode.window.createOutputChannel("CodeMCP Activity");
    if (!tail) {
      // Live from now on: this subscribes the window to the stream and appends each event as it is committed.
      hold = d.feed.acquire(false);
      tail = d.feed.onEvent((c, type, at) => ch.appendLine(line(c, type, at)));
      const r = await d.request("trace.list", { scope: "workspace", limit: 50 });
      const calls = (Array.isArray(r["calls"]) ? (r["calls"] as { tool?: string }[]) : []).length;
      ch.appendLine(t("ui.trace_vscode.live_log_of_tool_calls_in", { calls }));
    }
    ch.show(true);
  });

  const configure = (): Promise<void> => guard(t("ui.trace_vscode.change_capture_settings"), async () => {
    const cur = (await d.request("trace.policy.get", {})) as { mode?: string; ttlDays?: number; maxBytes?: number };
    const what = await pickItem([
      { label: t("presentation.activity_page.capture_mode"), description: cur.mode === "metadata_only" ? t("presentation.activity_page.metadata_only") : cur.mode === "debug" ? t("ui.trace_vscode.debug") : t("presentation.activity_page.safe_full_trace"), key: "mode" },
      { label: t("ui.trace_vscode.keep_history_for"), description: t("ui.trace_vscode.value_days", { value: cur.ttlDays ?? 30 }), key: "ttl" },
      { label: t("ui.trace_vscode.storage_limit"), description: t("common.value_mib", { value: Math.round((cur.maxBytes ?? 0) / 1048576) }), key: "size" },
    ], { title: t("ui.trace_vscode.codemcp_call_history_settings"), placeHolder: t("ui.trace_vscode.what_do_you_want_to_change") });
    if (!what) return;
    let patch: Record<string, unknown> | undefined;
    if (what.key === "mode") {
      const m = await pickItem([
        { label: t("presentation.activity_page.safe_full_trace"), detail: t("ui.trace_vscode.stores_the_input_and_the_result"), key: "safe_full", picked: cur.mode !== "metadata_only" && cur.mode !== "debug" },
        { label: t("presentation.activity_page.metadata_only"), detail: t("ui.trace_vscode.lists_calls_who_what_tool_outcome"), key: "metadata_only", picked: cur.mode === "metadata_only" },
        { label: t("ui.trace_vscode.debug_capture_for_30_minutes"), detail: t("ui.trace_vscode.allows_much_larger_payloads_for_a"), key: "debug", picked: cur.mode === "debug" },
      ], { title: t("ui.trace_vscode.codemcp_capture_mode"), placeHolder: t("ui.trace_vscode.applies_to_new_calls_only_nothing") });
      if (!m) return;
      patch = m.key === "debug" ? { mode: "debug", debugMinutes: 30 } : { mode: m.key };
    } else if (what.key === "ttl") {
      const when = await pickItem([7, 30, 90, 365].map((n) => ({ label: t("ui.trace_vscode.value_days", { value: n }), n, picked: n === (cur.ttlDays ?? 30) })), { title: t("ui.trace_vscode.codemcp_keep_history_for"), placeHolder: t("ui.trace_vscode.older_finished_calls_are_removed_automatically") });
      if (!when) return;
      patch = { ttlDays: when.n };
    } else {
      const s = await pickItem([64, 256, 1024, 4096].map((n) => ({ label: t("common.value_mib", { value: n }), n, picked: n * 1048576 === cur.maxBytes })), { title: t("ui.trace_vscode.codemcp_storage_limit"), placeHolder: t("ui.trace_vscode.when_the_history_is_larger_the") });
      if (!s) return;
      patch = { maxBytes: s.n * 1048576 };
    }
    await d.request("trace.policy.set", { patch });
    await d.feed.refreshHealth();
    void vscode.window.showInformationMessage(t("ui.trace_vscode.codemcp_call_history_settings_saved"));
  });

  const exportHistory = (): Promise<void> => guard(t("ui.trace_vscode.export_the_history"), async () => {
    const v = d.feed.view();
    const scopeWord = v.scope === "workspace" ? t("ui.trace_vscode.this_workspace") : t("ui.trace_vscode.all_workspaces");
    const mode = await pickItem([
      { label: t("ui.trace_vscode.calls_only_metadata"), detail: t("ui.trace_vscode.who_called_which_tool_when_the"), payloads: false },
      { label: t("ui.trace_vscode.calls_with_stored_input_and_output"), detail: t("ui.trace_vscode.also_writes_the_stored_content_which"), payloads: true },
    ], { title: t("ui.trace_vscode.codemcp_export_call_history", { scopeWord }), placeHolder: t("ui.trace_vscode.what_goes_into_the_file_nothing") });
    if (!mode) return;
    const target = await vscode.window.showSaveDialog({ title: t("ui.trace_vscode.export_call_history"), saveLabel: t("common.export"), filters: { JSON: ["json"] }, defaultUri: vscode.Uri.file(`codemcp-activity-${new Date().toISOString().slice(0, 10)}.json`) });
    if (!target) return;
    // Built in a private temporary folder and copied when it is whole: an export that fails leaves the chosen file as it was.
    const dir = await mkdtemp(join(tmpdir(), "codemcp-export-"));
    try {
      const file = join(dir, "activity.json");
      const exported = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t("ui.trace_vscode.export_call_history") }, async () => {
        const n = await writeExport((m, p) => d.request(m, p), { scope: v.scope, text: v.text, status: v.status === "all" ? "" : v.status, payloads: mode.payloads }, file);
        await vscode.workspace.fs.copy(vscode.Uri.file(file), target, { overwrite: true });
        return n;
      });
      void vscode.window.showInformationMessage(t("ui.trace_vscode.codemcp_exported_calls_nothing_was_uploaded", { exported }));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  const clearHistory = (): Promise<void> => guard(t("ui.trace_vscode.clear_the_history"), async () => {
    const scope = await pickItem([
      { label: t("ui.trace_vscode.finished_calls_of_this_workspace"), key: "workspace" },
      { label: t("ui.trace_vscode.finished_calls_of_all_workspaces"), key: "all" },
    ], { title: t("ui.trace_vscode.codemcp_clear_call_history"), placeHolder: t("ui.trace_vscode.running_calls_are_never_stopped_or") });
    if (!scope) return;
    const ok = await confirmPick(t("ui.trace_vscode.clear_the_call_history"), t("ui.trace_vscode.the_stored_list_input_and_output"), t("presentation.activity_page.clear_history"));
    if (!ok) return;
    const r = await d.request("trace.clear", { target: scope.key });
    const kept = typeof r["keptRunning"] === "number" ? r["keptRunning"] : 0;
    if (typeof r["keptCopies"] === "number" && r["keptCopies"] > 0) void vscode.window.showWarningMessage(t("ui.trace_vscode.codemcp_could_not_delete_set_aside", { count: r["keptCopies"] }));
    void vscode.window.showInformationMessage(t("ui.trace_vscode.codemcp_removed_calls_from_the_history", { removed: typeof r["deletedCalls"] === "number" ? r["deletedCalls"] : 0, kept }));
  });

  context.subscriptions.push(
    changed,
    { dispose: () => { tail?.dispose(); hold?.dispose(); channel?.dispose(); } },
    vscode.workspace.registerTextDocumentContentProvider(TRACE_SCHEME, {
      onDidChange: changed.event,
      provideTextDocumentContent: async (uri) => {
        const m = PAYLOAD_URI.exec(uri.path);
        if (!m || uri.scheme !== TRACE_SCHEME) return "";
        try {
          if (m[2] === undefined) return (await readSource(d, m[1]!)).code;
          const p = await readPayload(d, m[1]!, m[2]);
          return p.cut ? `${p.text}\n${t("ui.trace_vscode.cut_here_the_rest_of_this")}` : p.text;
        } catch (e) { return `# ${t("ui.trace_vscode.this_content_is_no_longer_available", { available: problem(e) })}\n`; }
      },
    }),
    vscode.commands.registerCommand("codemcp.trace.openPayload", openPayload),
    vscode.commands.registerCommand("codemcp.trace.copyPayload", copyPayload),
    vscode.commands.registerCommand("codemcp.trace.configure", configure),
    vscode.commands.registerCommand("codemcp.trace.export", exportHistory),
    vscode.commands.registerCommand("codemcp.trace.clear", clearHistory),
    vscode.commands.registerCommand("codemcp.showAuditLog", showLive),
  );
}
