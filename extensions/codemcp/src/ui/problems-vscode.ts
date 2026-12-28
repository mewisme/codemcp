// "Copy prompt for CodeMCP": the hover link, the Quick Fix and the commands that hand a diagnostic or a pasted stack trace to
// the agent. Nothing is sent anywhere: the workspace host stores the problem and the prompt goes to the clipboard.
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { COPY_PROMPT_COMMAND, diagnosticItem } from "../workspace/editor.js";
import { t } from "../i18n.js";
import { effectiveMcpMode } from "./mcp-mode.js";
import { switchOn } from "./switch-on.js";

export interface ProblemsDeps {
  /** The workspace host (`problem.capture` needs no active lease). */
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Whether this window is the one active for CodeMCP, so that an agent can read what was captured. */
  isActive(): boolean;
  log(line: string): void;
}

const MAX_ITEMS = 20;
/** The host keeps the first 4 KiB and last 12 KiB of a text; this only keeps a huge paste inside one bridge frame. */
const MAX_SENT_CHARS = 64 * 1024;
const SELECTOR: vscode.DocumentSelector = [{ scheme: "file" }, { scheme: "vscode-remote" }];

/** Errors and warnings of a document; nothing for a document outside the workspace folders. */
function problemsOf(uri: vscode.Uri): vscode.Diagnostic[] {
  if (!vscode.workspace.getWorkspaceFolder(uri)) return [];
  return vscode.languages.getDiagnostics(uri).filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
}

/** Registers the hover link, the Quick Fix and the five commands. */
export function registerProblems(context: vscode.ExtensionContext, d: ProblemsDeps): void {
  const warn = (message: string): void => {
    void vscode.window.showWarningMessage(message);
  };

  const capture = async (payload: Record<string, unknown>): Promise<void> => {
    const { prompt } = await d.host("problem.capture", { ...payload, mcpMode: effectiveMcpMode() });
    if (typeof prompt !== "string") throw new Error(t("common.request_failed"));
    await vscode.env.clipboard.writeText(prompt);
    if (d.isActive()) {
      vscode.window.setStatusBarMessage(t("ui.problems.copied"), 4000);
      return;
    }
    const activate = t("ui.problems.activate");
    void vscode.window.showWarningMessage(t("ui.problems.copied_inactive"), activate).then((pick) => {
      if (pick === activate) void vscode.commands.executeCommand("codemcp.activateHere");
    });
  };

  const captureItems = async (items: unknown[]): Promise<void> => {
    if (items.length === 0) warn(t("ui.problems.no_problem"));
    else await capture({ kind: "diagnostics", items: items.slice(0, MAX_ITEMS) });
  };

  const captureText = async (text: string): Promise<void> => {
    if (text.trim().length === 0) warn(t("ui.problems.no_text"));
    else await capture({ kind: "text", text: text.length > 2 * MAX_SENT_CHARS ? `${text.slice(0, MAX_SENT_CHARS)}\n${text.slice(-MAX_SENT_CHARS)}` : text });
  };

  /** `{items}` from the Quick Fix, `{uri, line, column}` from the hover link, nothing from the Command Palette (the cursor line). */
  const copyPrompt = async (arg: unknown): Promise<void> => {
    const given = (arg ?? {}) as { items?: unknown; uri?: unknown; line?: unknown; column?: unknown };
    if (Array.isArray(given.items)) return captureItems(given.items);
    if (typeof given.uri === "string" && typeof given.line === "number" && typeof given.column === "number") {
      const uri = vscode.Uri.parse(given.uri);
      const at = new vscode.Position(given.line - 1, given.column - 1);
      return captureItems(problemsOf(uri).filter((p) => p.range.contains(at)).map((p) => diagnosticItem(uri, p)));
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) return captureItems([]);
    const line = editor.selection.active.line;
    return captureItems(problemsOf(editor.document.uri).filter((p) => p.range.start.line <= line && line <= p.range.end.line).map((p) => diagnosticItem(editor.document.uri, p)));
  };

  const copyFilePrompt = async (): Promise<void> => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const found = uri ? problemsOf(uri).sort((x, y) => x.severity - y.severity || x.range.start.line - y.range.start.line) : [];
    await captureItems(found.map((p) => diagnosticItem(uri!, p)));
  };

  // There is no stable API for the selected text of a terminal: copy it through the clipboard and put the old text back on failure.
  const fromTerminal = async (): Promise<void> => {
    const kept = await vscode.env.clipboard.readText();
    let selected = "";
    try {
      await vscode.env.clipboard.writeText("");
      await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
      selected = await vscode.env.clipboard.readText();
    } finally {
      if (selected.trim().length === 0) await vscode.env.clipboard.writeText(kept);
    }
    await captureText(selected);
  };

  const fromEditorSelection = async (): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    await captureText(editor ? editor.document.getText(editor.selection) : "");
  };

  const fromClipboard = async (): Promise<void> => captureText(await vscode.env.clipboard.readText());

  const cmd = (id: string, run: (arg: unknown) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (arg?: unknown) => {
      try {
        await run(arg);
      } catch (e) {
        const detail = sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));
        d.log(`problem prompt failed: ${detail}`);
        void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what: t("ui.problems.copy_the_prompt"), detail }));
      }
    });

  context.subscriptions.push(
    cmd(COPY_PROMPT_COMMAND, copyPrompt),
    cmd("codemcp.problem.copyFilePrompt", copyFilePrompt),
    cmd("codemcp.problem.fromTerminal", fromTerminal),
    cmd("codemcp.problem.fromEditorSelection", fromEditorSelection),
    cmd("codemcp.problem.fromClipboard", fromClipboard),
    vscode.languages.registerHoverProvider(SELECTOR, {
      provideHover(document, position) {
        if (!switchOn(vscode.workspace.getConfiguration("codemcp"), "problems.hover")) return undefined;
        if (!problemsOf(document.uri).some((p) => p.range.contains(position))) return undefined;
        const args = encodeURIComponent(JSON.stringify([{ uri: document.uri.toString(), line: position.line + 1, column: position.character + 1 }]));
        // Only our own label and link: diagnostic text never goes into trusted Markdown.
        const link = new vscode.MarkdownString(`[${t("ui.problems.hover_link")}](command:${COPY_PROMPT_COMMAND}?${args})`);
        link.isTrusted = { enabledCommands: [COPY_PROMPT_COMMAND] };
        return new vscode.Hover(link);
      },
    }),
    vscode.languages.registerCodeActionsProvider(
      SELECTOR,
      {
        provideCodeActions(document, _range, actionContext) {
          if (actionContext.only && !actionContext.only.contains(vscode.CodeActionKind.QuickFix)) return [];
          if (!vscode.workspace.getWorkspaceFolder(document.uri)) return [];
          return actionContext.diagnostics
            .filter((p) => p.severity <= vscode.DiagnosticSeverity.Warning)
            .map((p) => {
              const message = p.message.replace(/\s+/g, " ").trim();
              const title = t("ui.problems.quick_fix", { message: message.length > 60 ? `${message.slice(0, 59)}…` : message });
              const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
              action.diagnostics = [p];
              action.command = { command: COPY_PROMPT_COMMAND, title, arguments: [{ items: [diagnosticItem(document.uri, p)] }] };
              return action;
            });
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
}
