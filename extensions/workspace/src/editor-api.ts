/**
 * The editor primitives the tools need. `editor.ts` implements them with public VS Code APIs; tests substitute a fake
 * that works on real files. Nothing here decides policy: authorization and approval happened in the gateway.
 */
export interface Loc {
  uri: string;
  /** 1-based. */
  line: number;
  column: number;
}

export interface DiagnosticItem extends Loc {
  severity: "error" | "warning" | "information" | "hint";
  message: string;
  source?: string | undefined;
  code?: string | undefined;
}

export interface SymbolItem extends Loc {
  name: string;
  kind: string;
  container?: string | undefined;
}

/** One node of a document outline (1-based, inclusive line range). */
export interface OutlineItem {
  name: string;
  kind: string;
  detail?: string | undefined;
  startLine: number;
  endLine: number;
  children: OutlineItem[];
}

/** A quick fix or refactoring a language server offers at a range. It is listed only: applying goes through the edit transaction. */
export interface CodeActionItem {
  title: string;
  kind?: string | undefined;
  isPreferred: boolean;
  /** The action edits files (as opposed to running a command). */
  hasEdit: boolean;
  disabledReason?: string | undefined;
}

/** Replacements for one document (UTF-16 offsets into the text the edits were computed from). */
export interface FileEdit {
  uri: string;
  edits: { start: number; end: number; newText: string }[];
  /** Refuse when an open document is at another version. */
  expectedVersion?: number | undefined;
}

export interface TerminalSink {
  write(text: string): void;
  /** Prints the final status line and leaves the terminal open for the user to read. */
  finish(statusLine: string): void;
}

export interface ActiveContext {
  /** URI of the active text editor, if any. */
  activeFile?: string | undefined;
  activeDirty?: boolean | undefined;
  selection?: { startLine: number; endLine: number; text: string } | undefined;
  openDocuments: { uri: string; dirty: boolean }[];
}

export interface EditorApi {
  /** Active editor, selection (bounded text) and open documents right now. */
  activeContext(): ActiveContext;
  /** Calls `listener` when workspace content changes (file system events, document edits, folder changes). Returns an unsubscribe. */
  onChange(listener: () => void): () => void;
  /** Relative paths (forward slashes) of files under `root` matching `glob`, honouring the editor's excludes. */
  findFiles(root: { uri: string }, glob: string, max: number): Promise<string[]>;
  diagnostics(): DiagnosticItem[];
  workspaceSymbols(query: string): Promise<SymbolItem[]>;
  definitions(uri: string, line: number, column: number): Promise<Loc[]>;
  references(uri: string, line: number, column: number, includeDeclaration: boolean): Promise<Loc[]>;
  /** Hierarchical outline from the document-symbol provider; empty when no provider answers. */
  documentSymbols(uri: string): Promise<OutlineItem[]>;
  /** Hover text (plain markdown strings) at a position. */
  hover(uri: string, line: number, column: number): Promise<string[]>;
  implementations(uri: string, line: number, column: number): Promise<Loc[]>;
  /** Code actions for a 1-based inclusive range. */
  codeActions(uri: string, startLine: number, startColumn: number, endLine: number, endColumn: number): Promise<CodeActionItem[]>;
  /** The language server's rename as per-file replacements. `unsupported` is set when the edit also renames or creates files. */
  renameEdits(uri: string, line: number, column: number, newName: string): Promise<{ files: FileEdit[]; unsupported?: string | undefined }>;
  /** Applies edits to several documents as ONE all-or-nothing, undoable change. */
  applyWorkspaceEdit(files: FileEdit[], opts: { save: boolean }): Promise<{ versions: Record<string, number> }>;
  /** Applies replacements (UTF-16 offsets into the current document text) as one undoable edit. */
  applyTextEdits(uri: string, edits: { start: number; end: number; newText: string }[], opts: { expectedVersion?: number | undefined; save: boolean }): Promise<{ version: number; dirty: boolean }>;
  /** Creates (or, with `overwrite`, replaces) a file with `content`. For an open document honours `expectedVersion`. */
  writeFile(uri: string, content: string, opts: { overwrite: boolean; expectedVersion?: number | undefined }): Promise<{ version: number | null }>;
  deletePath(uri: string, recursive: boolean): Promise<void>;
  renamePath(from: string, to: string): Promise<void>;
  /** Opens a visible terminal for a command run. */
  openTerminal(title: string): TerminalSink;
}
