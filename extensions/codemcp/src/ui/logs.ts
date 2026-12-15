// The editor side of the execution logs: the read-only document provider, the right-panel opening and the two commands. The
// rules (what is fetched, when it refreshes, what a cleared log shows) live in log-viewer.ts. A log is a copy of what a run
// printed: opening or clearing one never touches the run or its terminal, so neither asks first.
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import type { FlowUi } from "./operations-flow.js";
import { LOG_SCHEME, LogViewer, logChoices, logIdOf, logUri, resolveLog } from "./log-viewer.js";
import type { LogInfo } from "../workspace/exec-log.js";

export interface LogsDeps {
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: FlowUi;
  /** Fetches the logs topic again (the Operations page lists them). */
  refresh(): Promise<void>;
}

const err = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));

/** A log id, an operation or process id (a button or a sidebar row), or nothing (a Command Palette run). */
function argOf(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (typeof arg === "object" && arg !== null) {
    const ref: unknown = Reflect.get(arg, "ref");
    if (typeof ref === "string") return ref;
  }
  return undefined;
}

export function registerLogs(context: vscode.ExtensionContext, d: LogsDeps): void {
  const idOfDoc = (doc: vscode.TextDocument): string | undefined => logIdOf(doc.uri.scheme, doc.uri.path);
  const changed = new vscode.EventEmitter<vscode.Uri>();
  const viewer = new LogViewer({
    host: d.host,
    show: async (id) => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(logUri(id)));
      const languages = await vscode.languages.getLanguages();
      const language = languages.includes("log") ? "log" : "plaintext";
      const shown = doc.languageId === language ? doc : await vscode.languages.setTextDocumentLanguage(doc, language);
      await vscode.window.showTextDocument(shown, { viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: true });
    },
    visible: (id) => vscode.window.visibleTextEditors.some((e) => idOfDoc(e.document) === id),
    changed: (id) => changed.fire(vscode.Uri.parse(logUri(id))),
    info: (m) => { void vscode.window.showInformationMessage(m); },
    setTimeout: (fn, ms) => {
      const h = setTimeout(fn, ms);
      h.unref();
      return h;
    },
    clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  });
  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: err(e) })); }
  };
  const list = async (): Promise<LogInfo[]> => {
    const r = await d.host("inspect.logs", {});
    return Array.isArray(r["logs"]) ? (r["logs"] as LogInfo[]) : [];
  };

  const clear = async (scope: "workspace" | "all"): Promise<void> => {
    const r = await d.host("logs.clear", { scope });
    const removed = typeof r["removed"] === "number" ? r["removed"] : 0;
    const restarted = typeof r["restarted"] === "number" ? r["restarted"] : 0;
    viewer.clearedAll();
    void vscode.window.showInformationMessage(removed === 0 && restarted === 0
      ? t("ui.logs.codemcp_there_were_no_logs_to")
      : scope === "all"
        ? t("ui.logs.codemcp_logs_of_all_workspaces_cleared", { removed, restarted })
        : t("ui.logs.codemcp_logs_of_this_workspace_cleared", { removed, restarted }));
    await d.refresh().catch(() => undefined);
  };

  context.subscriptions.push(
    viewer,
    changed,
    vscode.workspace.registerTextDocumentContentProvider(LOG_SCHEME, {
      onDidChange: changed.event,
      provideTextDocumentContent: (uri) => {
        const id = logIdOf(uri.scheme, uri.path);
        return id === undefined ? "" : viewer.provide(id);
      },
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => { const id = idOfDoc(doc); if (id !== undefined) viewer.closed(id); }),
    vscode.window.onDidChangeVisibleTextEditors((editors) => viewer.visibleChanged(editors.flatMap((e) => { const id = idOfDoc(e.document); return id === undefined ? [] : [id]; }))),
    vscode.commands.registerCommand("codemcp.logs.open", (arg?: unknown) => guard(t("ui.logs.open_the_log"), async () => {
      const logs = await list();
      const wanted = argOf(arg);
      let log: LogInfo | undefined;
      if (wanted !== undefined) {
        log = resolveLog(logs, wanted);
        if (!log) { void vscode.window.showInformationMessage(t("ui.logs.codemcp_no_log_is_stored_for")); return; }
      } else {
        if (logs.length === 0) { void vscode.window.showInformationMessage(t("ui.logs.codemcp_there_are_no_execution_logs")); return; }
        const id = await d.ui.choose<string>(t("ui.logs.open_an_execution_log"), t("ui.logs.choose_a_log_it_opens_read"), logChoices(logs, Date.now()));
        log = logs.find((l) => l.id === id);
        if (!log) return;
      }
      await viewer.open(log.id);
    })()),
    vscode.commands.registerCommand("codemcp.logs.clear", (arg?: unknown) => guard(t("ui.logs.clear_the_logs"), async () => {
      const given = argOf(arg);
      if (given === "workspace" || given === "all") { await clear(given); return; }
      const r = await d.host("inspect.logs", {});
      const logs = Array.isArray(r["logs"]) ? (r["logs"] as LogInfo[]) : [];
      const here = typeof r["currentWorkspace"] === "string" ? logs.filter((l) => l.workspace === r["currentWorkspace"]).length : 0;
      const scope = await d.ui.choose<"workspace" | "all">(t("ui.logs.clear_execution_logs"), t("ui.logs.choose_what_to_clear_no_run"), [
        { label: t("ui.logs.logs_of_this_workspace"), description: t("ui.logs.here_logs", { here }), value: "workspace" },
        { label: t("ui.logs.logs_of_all_workspaces"), description: t("ui.logs.here_logs", { here: logs.length }), value: "all" },
      ]);
      if (scope !== undefined) await clear(scope);
    })()),
    vscode.commands.registerCommand("codemcp.logs.clearWorkspace", guard(t("ui.logs.clear_the_logs"), () => clear("workspace"))),
    vscode.commands.registerCommand("codemcp.logs.clearAll", guard(t("ui.logs.clear_the_logs"), () => clear("all"))),
  );
}
