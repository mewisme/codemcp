import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { vscodeDebug } from "./debug-editor.js";
import { EditNotAttempted, UNSAVED_MESSAGE, type CodeActionItem, type DiagnosticItem, type DocOutcome, type EditorApi, type FileEdit, type Loc, type OutlineItem, type SymbolItem } from "./editor-api.js";
import { TerminalLifecycleManager, readTerminalSettings, type TerminalHandle, type TerminalHost } from "./terminal-manager.js";

const SEVERITY: DiagnosticItem["severity"][] = ["error", "warning", "information", "hint"];

/** The editor command of the "copy prompt for this problem" hover link and Quick Fix. */
export const COPY_PROMPT_COMMAND = "codemcp.problem.copyPrompt";

const MAX_OUTLINE_NODES = 2000;
const MAX_RENAME_FILES = 200;

function toOutline(syms: readonly vscode.DocumentSymbol[], budget: { left: number }): OutlineItem[] {
  const out: OutlineItem[] = [];
  for (const s of syms) {
    if (budget.left-- <= 0) break;
    out.push({ name: s.name, kind: vscode.SymbolKind[s.kind] ?? "Unknown", detail: s.detail || undefined, startLine: s.range.start.line + 1, endLine: s.range.end.line + 1, children: toOutline(s.children, budget) });
  }
  return out;
}

function hoverText(c: vscode.MarkdownString | vscode.MarkedString): string {
  if (typeof c === "string") return c;
  if (c instanceof vscode.MarkdownString) return c.value;
  return "language" in c ? "```" + c.language + "\n" + c.value + "\n```" : "";
}

const MAX_RELATED = 10;

/** One editor diagnostic in the shape the tools and the hand-off prompt use. */
export function diagnosticItem(uri: vscode.Uri, d: vscode.Diagnostic): DiagnosticItem {
  const related = d.relatedInformation?.slice(0, MAX_RELATED).map((r) => ({ uri: r.location.uri.toString(), line: r.location.range.start.line + 1, column: r.location.range.start.character + 1, message: r.message }));
  return {
    uri: uri.toString(),
    line: d.range.start.line + 1,
    column: d.range.start.character + 1,
    endLine: d.range.end.line + 1,
    endColumn: d.range.end.character + 1,
    severity: SEVERITY[d.severity] ?? "information",
    message: d.message,
    source: d.source,
    code: typeof d.code === "object" ? String(d.code.value) : d.code === undefined ? undefined : String(d.code),
    related: related && related.length > 0 ? related : undefined,
  };
}

function toLoc(l: vscode.Location | vscode.LocationLink): Loc {
  const uri = "targetUri" in l ? l.targetUri : l.uri;
  const range = "targetUri" in l ? (l.targetSelectionRange ?? l.targetRange) : l.range;
  return { uri: uri.toString(), line: range.start.line + 1, column: range.start.character + 1 };
}

/** The text `edits` (UTF-16 offsets into `text`, non-overlapping) turn `text` into. */
function applyReplacements(text: string, edits: { start: number; end: number; newText: string }[]): string {
  let out = "";
  let cursor = 0;
  for (const e of [...edits].sort((x, y) => x.start - y.start)) {
    out += text.slice(cursor, e.start) + e.newText;
    cursor = e.end;
  }
  return out + text.slice(cursor);
}

/** `text` with the line endings of `doc`: the editor converts inserted text the same way. */
function withEolOf(doc: vscode.TextDocument, text: string): string {
  return text.replace(/\r\n|\r|\n/g, doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
}

/** Saves a document and reports what really happened: `save()` returning false or throwing is a failure, as is a document that stays dirty. */
async function saveObserved(doc: vscode.TextDocument): Promise<boolean> {
  try {
    return (await doc.save()) && !doc.isDirty;
  } catch {
    return false;
  }
}

/**
 * What identifies a document: VS Code's own spelling of the URI, whoever wrote it (`(` and `%28` are one character), and
 * for files on a case-insensitive file system any letter case, as the editor itself opens one document for all of them.
 */
export function documentKey(uri: vscode.Uri, caseInsensitive: boolean): string {
  return (caseInsensitive && uri.scheme === "file" ? uri.with({ path: uri.path.toLowerCase() }) : uri).toString();
}

/** Finds the open document a URI string names, by {@link documentKey}. Keys are kept per document: a search asks once per file. */
export function openDocumentFinder(caseInsensitive: boolean): (uri: string) => vscode.TextDocument | undefined {
  const keys = new WeakMap<vscode.TextDocument, string>();
  const keyOf = (doc: vscode.TextDocument): string => {
    let key = keys.get(doc);
    if (key === undefined) keys.set(doc, (key = documentKey(doc.uri, caseInsensitive)));
    return key;
  };
  return (uri) => {
    const wanted = documentKey(vscode.Uri.parse(uri), caseInsensitive);
    return vscode.workspace.textDocuments.find((d) => !d.isClosed && keyOf(d) === wanted);
  };
}

/** Whether an open document at `uri`, or below it, has unsaved changes. */
function unsavedBelow(uri: vscode.Uri): boolean {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const base = documentKey(uri, caseInsensitive);
  return vscode.workspace.textDocuments.some((d) => {
    if (d.isClosed || !d.isDirty) return false;
    const key = documentKey(d.uri, caseInsensitive);
    return key === base || key.startsWith(`${base}/`);
  });
}

function replaceAll(doc: vscode.TextDocument, text: string): vscode.Range {
  void text;
  return new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
}

/** The terminals this host created for command runs; undefined before the editor API is built. */
let activeTerminals: TerminalLifecycleManager | undefined;
export function terminalManager(): TerminalLifecycleManager | undefined {
  return activeTerminals;
}

/** The manager's port to VS Code: pseudoterminals created without being shown, and the close and focus events. */
function vscodeTerminalHost(): TerminalHost {
  return {
    create(name, hooks): TerminalHandle {
      const emitter = new vscode.EventEmitter<string>();
      const pty: vscode.Pseudoterminal = { onDidWrite: emitter.event, open: () => hooks.onOpen(), close: () => emitter.dispose() };
      const terminal = vscode.window.createTerminal({ name, pty });
      return { raw: terminal, show: (preserveFocus) => terminal.show(preserveFocus), dispose: () => { terminal.dispose(); emitter.dispose(); }, fire: (text) => emitter.fire(text) };
    },
    active: () => vscode.window.activeTerminal,
    onClose: (l) => vscode.window.onDidCloseTerminal((t) => l(t)),
    onActive: (l) => vscode.window.onDidChangeActiveTerminal(() => l()),
  };
}

/** The VS Code implementation of {@link EditorApi}: public, stable APIs only. */
export function vscodeEditor(subscriptions: vscode.Disposable[]): EditorApi {
  const readTerminals = () => readTerminalSettings((key, fallback) => vscode.workspace.getConfiguration("codemcp").get(key, fallback));
  const terminals = new TerminalLifecycleManager(vscodeTerminalHost(), {
    reading: readTerminals(),
    onProblems: (problems) => void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: problems.join(" ") })),
  });
  activeTerminals = terminals;
  subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("codemcp.terminal")) terminals.configure(readTerminals()); }),
    { dispose: () => { terminals.dispose(); if (activeTerminals === terminals) activeTerminals = undefined; } },
  );
  const openDoc = async (uri: vscode.Uri): Promise<vscode.TextDocument> => {
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      throw new EditNotAttempted("InvalidRequest", "the file cannot be opened as a text document");
    }
  };
  const applyOrConflict = async (edit: vscode.WorkspaceEdit): Promise<void> => {
    if (!(await vscode.workspace.applyEdit(edit))) throw new ProtocolError("Conflict", "the editor refused the edit (the document changed or is read-only)");
  };
  /**
   * Applies edits to one or more documents as one change and reports each document in the order of `files`. Offsets mean
   * nothing in any text but the one they were planned on, and the opened document may hold another: the file changed on
   * disk, an earlier edit landed, or the editor evened out mixed line endings. So every document is opened first, then all
   * are compared and the edit is sent without an `await` in between; the editor itself refuses it if a document moves on
   * after that, because the edit carries the versions seen here (which needs the document's own URI, not the caller's).
   */
  const applyPlanned = async (files: readonly FileEdit[], save: boolean): Promise<DocOutcome[]> => {
    const docs: vscode.TextDocument[] = [];
    for (const f of files) docs.push(await openDoc(vscode.Uri.parse(f.uri)));
    const we = new vscode.WorkspaceEdit();
    const expected = files.map((f, i) => {
      const doc = docs[i]!;
      if (f.expectedVersion !== undefined && doc.version !== f.expectedVersion) throw new EditNotAttempted("Conflict", `a document is at version ${doc.version}, not ${f.expectedVersion}`);
      if (doc.isClosed || doc.getText() !== f.baseText) throw new EditNotAttempted("Conflict", "the text in the editor is not the text this edit was planned on (the file changed, or it mixes line endings, which the editor evens out); nothing was changed: read the file again and repeat the edit");
      const edits = f.edits.map((e) => ({ ...e, newText: withEolOf(doc, e.newText) }));
      for (const e of edits) we.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.newText);
      return applyReplacements(f.baseText, edits);
    });
    await applyOrConflict(we);
    const edited = docs.map((d) => d.getText());
    // Every file is saved and reported on its own: one refusal never hides the others, and none is assumed saved.
    const saved: boolean[] = [];
    if (save) for (const d of docs) saved.push(await saveObserved(d));
    return docs.map((d, i) => {
      const now = save ? d.getText() : edited[i]!;
      return { version: d.version, dirty: d.isDirty, verified: edited[i] === expected[i], editedText: edited[i]!, ...(save ? { saved: saved[i]! } : {}), ...(now === edited[i] ? {} : { savedText: now }) };
    });
  };
  return {
    debug: vscodeDebug(subscriptions),
    activeContext() {
      const ed = vscode.window.activeTextEditor;
      const sel = ed && !ed.selection.isEmpty ? ed.selection : undefined;
      return {
        activeFile: ed?.document.uri.toString(),
        activeDirty: ed?.document.isDirty,
        selection: ed && sel ? { startLine: sel.start.line + 1, endLine: sel.end.line + 1, text: ed.document.getText(sel).slice(0, 4000) } : undefined,
        openDocuments: vscode.workspace.textDocuments.filter((d) => !d.isClosed && d.uri.scheme !== "output" && d.uri.scheme !== "git").map((d) => ({ uri: d.uri.toString(), dirty: d.isDirty })),
      };
    },

    onChange(listener) {
      const watcher = vscode.workspace.createFileSystemWatcher("**/*");
      const subs = [
        watcher.onDidCreate(listener), watcher.onDidChange(listener), watcher.onDidDelete(listener), watcher,
        vscode.workspace.onDidChangeTextDocument((e) => { if (e.contentChanges.length > 0) listener(); }),
        vscode.workspace.onDidChangeWorkspaceFolders(listener),
      ];
      return () => { for (const s of subs) s.dispose(); };
    },

    async findFiles(root, glob, max) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(root.uri));
      if (!folder) return [];
      const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), "**/{node_modules,.git,.hg,.svn}/**", max);
      // Relative to the folder asked about: `asRelativePath` would answer for the deepest folder of nested ones.
      const base = folder.uri.path.replace(/\/+$/, "").length + 1;
      return found.map((u) => u.path.slice(base));
    },

    diagnostics() {
      const out: DiagnosticItem[] = [];
      for (const [uri, list] of vscode.languages.getDiagnostics()) {
        for (const d of list) out.push(diagnosticItem(uri, d));
      }
      return out;
    },

    async workspaceSymbols(query) {
      const syms = (await vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", query)) ?? [];
      return syms.map((s): SymbolItem => ({ name: s.name, kind: vscode.SymbolKind[s.kind] ?? "Unknown", container: s.containerName || undefined, ...toLoc(s.location) }));
    },

    async definitions(uri, line, column) {
      const pos = new vscode.Position(line - 1, column - 1);
      const r = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDefinitionProvider", vscode.Uri.parse(uri), pos);
      return (r ?? []).map(toLoc);
    },

    async references(uri, line, column) {
      const pos = new vscode.Position(line - 1, column - 1);
      const r = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", vscode.Uri.parse(uri), pos);
      return (r ?? []).map(toLoc);
    },

    async documentSymbols(uri) {
      const r = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>("vscode.executeDocumentSymbolProvider", vscode.Uri.parse(uri));
      // Providers answer with either nested DocumentSymbols or flat SymbolInformation; only the nested form carries a hierarchy.
      const nested = (r ?? []).filter((x): x is vscode.DocumentSymbol => "children" in x);
      return toOutline(nested, { left: MAX_OUTLINE_NODES });
    },

    async hover(uri, line, column) {
      const r = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", vscode.Uri.parse(uri), new vscode.Position(line - 1, column - 1));
      // Our own hover link is user interface, not a fact about the code.
      return (r ?? []).flatMap((h) => h.contents.map(hoverText)).filter((t) => t.length > 0 && !t.includes(`command:${COPY_PROMPT_COMMAND}`));
    },

    async implementations(uri, line, column) {
      const r = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeImplementationProvider", vscode.Uri.parse(uri), new vscode.Position(line - 1, column - 1));
      return (r ?? []).map(toLoc);
    },

    async codeActions(uri, startLine, startColumn, endLine, endColumn) {
      // Unlike the other provider commands, this one fails for a file the editor has not loaded.
      await openDoc(vscode.Uri.parse(uri));
      const range = new vscode.Range(startLine - 1, startColumn - 1, endLine - 1, endColumn - 1);
      const r = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>("vscode.executeCodeActionProvider", vscode.Uri.parse(uri), range);
      const others = (r ?? []).filter((a) => (typeof a.command === "string" ? a.command : a.command?.command) !== COPY_PROMPT_COMMAND);
      return others.map((a): CodeActionItem => {
        // A bare Command has none of the CodeAction fields; they are then absent or false, never invented.
        const ca = a as Partial<vscode.CodeAction>;
        return { title: a.title, kind: ca.kind?.value, isPreferred: ca.isPreferred === true, hasEdit: ca.edit !== undefined, disabledReason: ca.disabled?.reason };
      });
    },

    async renameEdits(uri, line, column, newName) {
      const target = vscode.Uri.parse(uri);
      await openDoc(target);
      let we: vscode.WorkspaceEdit | undefined;
      try {
        we = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>("vscode.executeDocumentRenameProvider", target, new vscode.Position(line - 1, column - 1), newName);
      } catch (e) {
        // The command rejects with the provider's reason (nothing to rename here, an invalid name, still loading).
        throw new ProtocolError("InvalidRequest", `the language server refused the rename: ${sanitizeDiagnostic(e instanceof Error ? e.message : String(e))}`);
      }
      if (!we) return { files: [] };
      const entries = we.entries();
      // `size` counts every affected resource; text entries are only the documents. A difference means file operations.
      if (we.size !== entries.length) return { files: [], unsupported: "the rename also renames or creates files, which a text preview cannot show" };
      if (entries.length > MAX_RENAME_FILES) return { files: [], unsupported: `the rename touches more than ${MAX_RENAME_FILES} files` };
      const files: FileEdit[] = [];
      for (const [u, edits] of entries) {
        const doc = await openDoc(u);
        files.push({ uri: u.toString(), baseText: doc.getText(), expectedVersion: doc.version, edits: edits.map((e) => ({ start: doc.offsetAt(e.range.start), end: doc.offsetAt(e.range.end), newText: e.newText })) });
      }
      return { files };
    },

    async applyWorkspaceEdit(files, o) {
      const outcomes = await applyPlanned(files, o.save);
      // Keyed by the caller's URI: the document's own spelling of it may differ.
      return { docs: Object.fromEntries(files.map((f, i) => [f.uri, outcomes[i]!])) };
    },

    async applyTextEdits(uri, edits, o) {
      const [outcome] = await applyPlanned([{ uri, edits, baseText: o.baseText, expectedVersion: o.expectedVersion }], o.save);
      return outcome!;
    },

    async writeFile(uri, content, o) {
      const u = vscode.Uri.parse(uri);
      const exists = await vscode.workspace.fs.stat(u).then(() => true, () => false);
      if (exists) {
        if (!o.overwrite) throw new ProtocolError("Conflict", "the file already exists");
        const doc = await openDoc(u);
        if (o.expectedVersion !== undefined && doc.version !== o.expectedVersion) throw new EditNotAttempted("Conflict", `the document is at version ${doc.version}, not ${o.expectedVersion}`);
        // Unsaved text exists nowhere else: only a caller that has seen it may replace it.
        if (o.expectedVersion === undefined && doc.isDirty) throw new EditNotAttempted("Conflict", UNSAVED_MESSAGE);
        const we = new vscode.WorkspaceEdit();
        we.replace(u, replaceAll(doc, content), content);
        await applyOrConflict(we);
        const editedText = doc.getText();
        const saved = await saveObserved(doc);
        const now = doc.getText();
        return { version: doc.version, saved, editedText, ...(now === editedText ? {} : { savedText: now }) };
      }
      const parent = vscode.Uri.joinPath(u, "..");
      await vscode.workspace.fs.createDirectory(parent);
      const we = new vscode.WorkspaceEdit();
      we.createFile(u, { ignoreIfExists: false, contents: new TextEncoder().encode(content) });
      await applyOrConflict(we);
      return { version: null, saved: await vscode.workspace.fs.stat(u).then(() => true, () => false) };
    },

    async deletePath(uri, recursive) {
      const u = vscode.Uri.parse(uri);
      const isDir = ((await vscode.workspace.fs.stat(u)).type & vscode.FileType.Directory) !== 0;
      const fail = (): ProtocolError => new ProtocolError("Conflict", isDir && !recursive ? "could not delete the path (a non-empty directory needs recursive)" : "could not delete the path");
      if (!isDir) {
        // Single files go to the trash when the host has one. Directories are deleted permanently: moving a tree to the
        // trash can stall for a long time when editor services watch it (seen with skill folders), and the caller had to
        // ask for `recursive` explicitly and the user approved the exact path.
        try {
          await vscode.workspace.fs.delete(u, { useTrash: true });
          return;
        } catch {
          if (!(await vscode.workspace.fs.stat(u).then(() => true, () => false))) return;
        }
      }
      try {
        await vscode.workspace.fs.delete(u, { recursive, useTrash: false });
      } catch {
        throw fail();
      }
    },

    async renamePath(from, to) {
      const [source, target] = [vscode.Uri.parse(from), vscode.Uri.parse(to)];
      const wasDirty = unsavedBelow(source);
      const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
      if (caseInsensitive && source.path !== target.path && documentKey(source, true) === documentKey(target, true)) {
        // A workspace edit writes a path the editor knows with the casing it knows, so one that changes only the case of
        // a name reports success and does nothing. The file system renames it; an open document and its unsaved text stay.
        try {
          await vscode.workspace.fs.rename(source, target, { overwrite: false });
        } catch {
          throw new ProtocolError("Conflict", "could not rename the path");
        }
      } else {
        const we = new vscode.WorkspaceEdit();
        we.renameFile(source, target, { overwrite: false });
        await applyOrConflict(we);
      }
      // The editor carries unsaved text over to the new name; when it does not show it there, nothing is claimed about it.
      return { dirty: unsavedBelow(target) || (wasDirty ? null : false) };
    },

    openTerminal: (title, info) => terminals.open(title, info),
  };
}
