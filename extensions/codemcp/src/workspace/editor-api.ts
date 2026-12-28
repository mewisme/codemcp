/**
 * The editor primitives the tools need. `editor.ts` implements them with public VS Code APIs; tests substitute a fake
 * that works on real files. Nothing here decides policy: authorization and approval happened in the gateway.
 */
import { ProtocolError } from "@codemcp/protocol";

/** Refused before the editor was asked to change anything: what an edit that was sent and then refused cannot promise. */
export class EditNotAttempted extends ProtocolError {}

/** Why `write_file` does not replace a file that is being edited. */
export const UNSAVED_MESSAGE = "the file has unsaved changes in the editor, which replacing it would discard; read it and pass its version as expectedVersion to replace them";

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
  /** 1-based end of the reported range. */
  endLine?: number | undefined;
  endColumn?: number | undefined;
  /** Related locations the language server attached (at most 10). */
  related?: (Loc & { message: string })[] | undefined;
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
  /** The text the edits were computed from: any other text in the editor refuses them. */
  baseText: string;
  /** Refuse when an open document is at another version. */
  expectedVersion?: number | undefined;
}

/** An inline debug configuration (the shape the editor requires). */
export interface DebugConfig {
  type: string;
  request: string;
  name: string;
  [key: string]: unknown;
}

export interface DebugSessionInfo {
  id: string;
  name: string;
  type: string;
  request: string;
  /** Adapter capabilities from its `initialize` response, when the editor reported them. */
  capabilities?: Record<string, unknown> | undefined;
  /** Thread the adapter last reported as stopped. */
  stoppedThreadId?: number | undefined;
}

export interface BreakpointInfo {
  id: string;
  /** Workspace-relative locations are computed by the caller; this is the document URI. */
  uri: string;
  line: number;
  enabled: boolean;
  condition?: string | undefined;
  logMessage?: string | undefined;
}

/** The editor's public debug API, reduced to what the tools need. Requests are DAP requests to the session's adapter. */
export interface DebugApi {
  sessions(): DebugSessionInfo[];
  /**
   * Starts a launch.json configuration (or compound) by name or an inline configuration, in the folder `folderUri`. Settles when the
   * editor is done, however long its `preLaunchTask` takes, with exactly the sessions this launch started: one, or one per member of a compound.
   */
  launch(config: string | DebugConfig, folderUri: string, noDebug: boolean): Promise<[DebugSessionInfo, ...DebugSessionInfo[]]>;
  /** Sends a DAP request to a session's adapter and returns its body. */
  request(sessionId: string, command: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop(sessionId: string): Promise<void>;
  breakpoints(): BreakpointInfo[];
  addBreakpoint(uri: string, line: number, opts: { condition?: string | undefined; logMessage?: string | undefined }): BreakpointInfo;
  removeBreakpoints(ids: string[]): number;
}

/** How a run ended, as far as it is known; decides how long its terminal is kept and whether it is revealed. `unverified`: the process tree could not be shown to be gone. */
export interface TerminalFinish {
  outcome: "success" | "failure" | "unverified";
}

/** Correlation of a terminal with the call that created it. Never shown to other callers. */
export interface TerminalInfo {
  operationId?: string | undefined;
  callerId?: string | undefined;
  generation?: number | undefined;
}

export interface TerminalSink {
  write(text: string): void;
  /** Prints the final status line; the terminal stays open until the lifecycle settings close it. Only the first call counts. `meta` absent counts as a failure. */
  finish(statusLine: string, meta?: TerminalFinish): void;
  /** Closes this terminal in the editor (once). The run it displayed is not affected. */
  dispose(): void;
}

/**
 * What the editor actually reports for one changed document, observed after the change rather than assumed.
 * `verified`: the document text equals the intended result right after the edit (before any save-time formatting).
 * `saved`: only set when a save was requested; true only when `save()` returned true AND the document is clean.
 */
export interface DocOutcome {
  version: number;
  dirty: boolean;
  verified: boolean;
  saved?: boolean;
  /** The document's text right after the edit, before any save. */
  editedText: string;
  /** The document's text after the save, when saving changed it (a formatter, trimmed white space); absent otherwise. */
  savedText?: string;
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
  /** The references to a symbol, its declaration included. */
  references(uri: string, line: number, column: number): Promise<Loc[]>;
  /** Hierarchical outline from the document-symbol provider; empty when no provider answers. */
  documentSymbols(uri: string): Promise<OutlineItem[]>;
  /** Hover text (plain markdown strings) at a position. */
  hover(uri: string, line: number, column: number): Promise<string[]>;
  implementations(uri: string, line: number, column: number): Promise<Loc[]>;
  /** Code actions for a 1-based inclusive range. */
  codeActions(uri: string, startLine: number, startColumn: number, endLine: number, endColumn: number): Promise<CodeActionItem[]>;
  /** The language server's rename as per-file replacements. `unsupported` is set when the edit also renames or creates files. */
  renameEdits(uri: string, line: number, column: number, newName: string): Promise<{ files: FileEdit[]; unsupported?: string | undefined }>;
  /** Applies edits to several documents as ONE all-or-nothing, undoable change; `docs` is keyed by each edit's `uri`. A document that holds another text than its `baseText` refuses them all with {@link EditNotAttempted}. */
  applyWorkspaceEdit(files: FileEdit[], opts: { save: boolean }): Promise<{ docs: Record<string, DocOutcome> }>;
  /** Applies replacements (UTF-16 offsets into `baseText`) as one undoable edit, or refuses with {@link EditNotAttempted} when the document holds another text. */
  applyTextEdits(uri: string, edits: { start: number; end: number; newText: string }[], opts: { baseText: string; expectedVersion?: number | undefined; save: boolean }): Promise<DocOutcome>;
  /** Creates (or, with `overwrite`, replaces) a file with `content`; the texts are reported for a replaced file. For an open document honours `expectedVersion`; one with unsaved changes is replaced only when it is given. */
  writeFile(uri: string, content: string, opts: { overwrite: boolean; expectedVersion?: number | undefined }): Promise<{ version: number | null; saved: boolean } & Partial<Pick<DocOutcome, "editedText" | "savedText">>>;
  deletePath(uri: string, recursive: boolean): Promise<void>;
  /** Moves a file or directory. `dirty`: text of it is still unsaved in the editor under the new name (null: not known). */
  renamePath(from: string, to: string): Promise<{ dirty: boolean | null }>;
  /** Debug sessions and breakpoints (public Debug API). */
  debug: DebugApi;
  /** Creates a terminal for a command run. It is shown only when the reveal setting says so. */
  openTerminal(title: string, info?: TerminalInfo): TerminalSink;
}
