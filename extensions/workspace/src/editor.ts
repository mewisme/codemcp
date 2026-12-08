import * as vscode from "vscode";
import { ProtocolError } from "@codemcp/protocol";
import type { DiagnosticItem, EditorApi, Loc, SymbolItem, TerminalSink } from "./editor-api.js";

const SEVERITY: DiagnosticItem["severity"][] = ["error", "warning", "information", "hint"];

function toLoc(l: vscode.Location | vscode.LocationLink): Loc {
  const uri = "targetUri" in l ? l.targetUri : l.uri;
  const range = "targetUri" in l ? (l.targetSelectionRange ?? l.targetRange) : l.range;
  return { uri: uri.toString(), line: range.start.line + 1, column: range.start.character + 1 };
}

function replaceAll(doc: vscode.TextDocument, text: string): vscode.Range {
  void text;
  return new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
}

/** The VS Code implementation of {@link EditorApi}: public, stable APIs only. */
export function vscodeEditor(): EditorApi {
  const openDoc = async (uri: vscode.Uri): Promise<vscode.TextDocument> => {
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      throw new ProtocolError("InvalidRequest", "the file cannot be opened as a text document");
    }
  };
  const applyOrConflict = async (edit: vscode.WorkspaceEdit): Promise<void> => {
    if (!(await vscode.workspace.applyEdit(edit))) throw new ProtocolError("Conflict", "the editor refused the edit (the document changed or is read-only)");
  };
  return {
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
      return found.map((u) => vscode.workspace.asRelativePath(u, false).replace(/\\/g, "/"));
    },

    diagnostics() {
      const out: DiagnosticItem[] = [];
      for (const [uri, list] of vscode.languages.getDiagnostics()) {
        for (const d of list) {
          out.push({ uri: uri.toString(), line: d.range.start.line + 1, column: d.range.start.character + 1, severity: SEVERITY[d.severity] ?? "information", message: d.message, source: d.source, code: typeof d.code === "object" ? String(d.code.value) : d.code === undefined ? undefined : String(d.code) });
        }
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

    async references(uri, line, column, includeDeclaration) {
      const pos = new vscode.Position(line - 1, column - 1);
      const r = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", vscode.Uri.parse(uri), pos);
      void includeDeclaration; // the provider command always includes the declaration; callers may filter
      return (r ?? []).map(toLoc);
    },

    async applyTextEdits(uri, edits, o) {
      const u = vscode.Uri.parse(uri);
      const doc = await openDoc(u);
      if (o.expectedVersion !== undefined && doc.version !== o.expectedVersion) throw new ProtocolError("Conflict", `the document is at version ${doc.version}, not ${o.expectedVersion}`);
      const we = new vscode.WorkspaceEdit();
      for (const e of edits) we.replace(u, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.newText);
      await applyOrConflict(we);
      if (o.save) await doc.save();
      return { version: doc.version, dirty: doc.isDirty };
    },

    async writeFile(uri, content, o) {
      const u = vscode.Uri.parse(uri);
      const exists = await vscode.workspace.fs.stat(u).then(() => true, () => false);
      if (exists) {
        if (!o.overwrite) throw new ProtocolError("Conflict", "the file already exists");
        const doc = await openDoc(u);
        if (o.expectedVersion !== undefined && doc.version !== o.expectedVersion) throw new ProtocolError("Conflict", `the document is at version ${doc.version}, not ${o.expectedVersion}`);
        const we = new vscode.WorkspaceEdit();
        we.replace(u, replaceAll(doc, content), content);
        await applyOrConflict(we);
        await doc.save();
        return { version: doc.version };
      }
      const parent = vscode.Uri.joinPath(u, "..");
      await vscode.workspace.fs.createDirectory(parent);
      const we = new vscode.WorkspaceEdit();
      we.createFile(u, { ignoreIfExists: false, contents: new TextEncoder().encode(content) });
      await applyOrConflict(we);
      return { version: null };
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
      const we = new vscode.WorkspaceEdit();
      we.renameFile(vscode.Uri.parse(from), vscode.Uri.parse(to), { overwrite: false });
      await applyOrConflict(we);
    },

    openTerminal(title): TerminalSink {
      const emitter = new vscode.EventEmitter<string>();
      const buffer: string[] = [];
      let opened = false;
      const pty: vscode.Pseudoterminal = {
        onDidWrite: emitter.event,
        open: () => {
          opened = true;
          for (const b of buffer.splice(0)) emitter.fire(b);
        },
        close: () => undefined,
      };
      const terminal = vscode.window.createTerminal({ name: title, pty });
      terminal.show(true);
      const write = (t: string): void => (opened ? emitter.fire(t) : void buffer.push(t));
      return { write, finish: (s) => write(s + "\r\n") };
    },
  };
}
