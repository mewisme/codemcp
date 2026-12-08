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
      try {
        await vscode.workspace.fs.delete(u, { recursive, useTrash: true });
      } catch {
        // No trash on this host (headless Linux, some remotes): the user approved this exact deletion, so retry for real,
        // but only if the path is still there; a non-empty directory without `recursive` still fails here.
        if (!(await vscode.workspace.fs.stat(u).then(() => true, () => false))) return;
        try {
          await vscode.workspace.fs.delete(u, { recursive, useTrash: false });
        } catch {
          throw new ProtocolError("Conflict", recursive ? "could not delete the path" : "could not delete the path (a non-empty directory needs recursive)");
        }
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
