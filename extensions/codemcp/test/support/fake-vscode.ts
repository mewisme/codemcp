// TEST DOUBLE of the part of the `vscode` module that the workspace adapter (`editor.ts`, `activate.ts`) uses, over real files.
// It copies the rules the adapter depends on, as read in VS Code 1.151: how a URI is spelled, one document per file whatever
// the letter case, mixed line endings evened out on open, and edits refused when a document moved on since they were sent.
// Use: vi.mock("vscode", async () => (await import("./support/fake-vscode.js")).vscode);
import { promises as fsp, readFileSync, renameSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { asOpened } from "./fake-editor.js";

const encode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export class Uri {
  private constructor(readonly scheme: string, readonly authority: string, readonly path: string) {}
  static parse(value: string): Uri {
    const m = /^([^:/?#]+):(?:\/\/([^/?#]*))?([^?#]*)/.exec(value);
    if (!m) throw new Error(`not a URI: ${value}`);
    return new Uri(m[1]!, decodeURIComponent(m[2] ?? ""), decodeURIComponent(m[3]!));
  }
  static joinPath(base: Uri, ...segs: string[]): Uri {
    return new Uri(base.scheme, base.authority, [base.path, ...segs].join("/"));
  }
  with(change: { path: string }): Uri {
    return new Uri(this.scheme, this.authority, change.path);
  }
  get fsPath(): string {
    return fileURLToPath(this.toString());
  }
  toString(): string {
    const path = this.path.replace(/^\/([A-Z]):/, (_, d: string) => `/${d.toLowerCase()}:`);
    return `${this.scheme}:${this.authority !== "" || this.scheme === "file" ? "//" : ""}${encode(this.authority.toLowerCase())}${path.split("/").map(encode).join("/")}`;
  }
}

class Position {
  constructor(readonly line: number, readonly character: number) {}
}
class Range {
  constructor(readonly start: Position, readonly end: Position) {}
}

export class Doc {
  version = 1;
  isDirty = false;
  isClosed = false;
  /** Only editors since 1.100 tell it. */
  encoding: string | undefined;
  constructor(readonly uri: Uri, public text: string) {}
  getText(): string {
    return this.text;
  }
  get eol(): number {
    return this.text.includes("\r\n") ? 2 : 1;
  }
  positionAt(offset: number): Position {
    const before = this.text.slice(0, Math.max(0, Math.min(offset, this.text.length))).split("\n");
    return new Position(before.length - 1, before.at(-1)!.length);
  }
  offsetAt(p: Position): number {
    return this.text.split("\n").slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  }
  change(text: string): void {
    this.text = text;
    this.version++;
    this.isDirty = true;
  }
  async save(): Promise<boolean> {
    const formatted = state.onSave?.(this.text) ?? this.text;
    if (formatted !== this.text) this.change(formatted);
    await fsp.writeFile(this.uri.fsPath, this.text);
    this.isDirty = false;
    return true;
  }
}

class WorkspaceEdit {
  readonly items: { uri: Uri; range: Range; newText: string }[] = [];
  readonly renames: { from: Uri; to: Uri }[] = [];
  renameFile(from: Uri, to: Uri): void {
    this.renames.push({ from, to });
  }
  replace(uri: Uri, range: Range, newText: string): void {
    this.items.push({ uri, range, newText });
  }
}

const foldsCase = process.platform === "win32" || process.platform === "darwin";
const fold = (u: Uri): string => (foldsCase ? u.path.toLowerCase() : u.path);

const trust = new Set<() => void>();

/** What a test sets up and looks at. */
export const state = {
  docs: [] as Doc[],
  /** Runs before a file that is not open yet is read into a document. */
  beforeOpen: undefined as ((uri: Uri) => void) | undefined,
  /** Runs inside the editor, after an edit was sent to it and before it is judged. */
  beforeApply: undefined as (() => void) | undefined,
  /** What the save participants (format on save) make of a text. */
  onSave: undefined as ((text: string) => string) | undefined,
  /** Edits the editor was asked to apply. */
  sent: 0,
  isTrusted: true,
  folders: [] as { name: string; uri: Uri; index: number }[],
  settings: new Map<string, unknown>(),
  grantTrust(): void {
    state.isTrusted = true;
    for (const l of trust) l();
  },
  reset(): void {
    state.docs = [];
    state.beforeOpen = undefined;
    state.beforeApply = undefined;
    state.onSave = undefined;
    state.sent = 0;
    state.isTrusted = true;
    state.folders = [];
    state.settings.clear();
    trust.clear();
  },
};

const disposable = { dispose(): void {} };
const event = (): typeof disposable => disposable;

export const vscode = {
  Uri,
  Position,
  Range,
  EndOfLine: { LF: 1, CRLF: 2 },
  WorkspaceEdit,
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  env: { remoteName: undefined },
  debug: { activeDebugSession: undefined, breakpoints: [], registerDebugAdapterTrackerFactory: event, onDidStartDebugSession: event, onDidTerminateDebugSession: event },
  window: { onDidCloseTerminal: event, onDidChangeActiveTerminal: event },
  workspace: {
    get textDocuments() {
      return state.docs;
    },
    get isTrusted() {
      return state.isTrusted;
    },
    get workspaceFolders() {
      return state.folders;
    },
    getConfiguration: (section: string) => ({ get: (key: string, fallback: unknown) => state.settings.get(`${section}.${key}`) ?? fallback }),
    createFileSystemWatcher: () => ({ ...disposable, onDidCreate: event, onDidChange: event, onDidDelete: event }),
    onDidChangeTextDocument: event,
    onDidChangeConfiguration: event,
    onDidChangeWorkspaceFolders: event,
    onDidGrantWorkspaceTrust: (l: () => void) => {
      trust.add(l);
      return { dispose: () => void trust.delete(l) };
    },
    async openTextDocument(uri: Uri): Promise<Doc> {
      await Promise.resolve();
      const known = state.docs.find((d) => !d.isClosed && fold(d.uri) === fold(uri));
      if (known) return known;
      state.beforeOpen?.(uri);
      const doc = new Doc(uri, asOpened(new TextDecoder().decode(readFileSync(uri.fsPath))));
      state.docs.push(doc);
      return doc;
    },
    async applyEdit(edit: WorkspaceEdit): Promise<boolean> {
      state.sent++;
      // The versions travel with the edit, looked up by the exact URI in it; an unknown URI travels without one.
      const versions = edit.items.map((i) => state.docs.find((d) => d.uri.toString() === i.uri.toString())?.version);
      await Promise.resolve();
      state.beforeApply?.();
      for (const { from, to } of edit.renames) {
        renameSync(from.fsPath, to.fsPath);
        // The editor closes the document and opens one under the new name, with its unsaved text.
        for (const old of state.docs.filter((d) => !d.isClosed && fold(d.uri) === fold(from))) {
          old.isClosed = true;
          const moved = new Doc(to, old.text);
          moved.isDirty = old.isDirty;
          state.docs.push(moved);
        }
      }
      const targets = edit.items.map((i) => state.docs.find((d) => fold(d.uri) === fold(i.uri))!);
      if (targets.some((d, n) => versions[n] !== undefined && d.version !== versions[n])) return false;
      for (const doc of new Set(targets)) {
        const mine = edit.items.filter((_, n) => targets[n] === doc).map((i) => ({ start: doc.offsetAt(i.range.start), end: doc.offsetAt(i.range.end), newText: i.newText.replace(/\r\n|\r|\n/g, doc.eol === 2 ? "\r\n" : "\n") }));
        doc.change(mine.sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.newText + t.slice(e.end), doc.text));
      }
      return true;
    },
    fs: {
      readFile: async (uri: Uri) => new Uint8Array(await fsp.readFile(uri.fsPath)),
      stat: async (uri: Uri) => {
        const s = statSync(uri.fsPath);
        return { type: s.isFile() ? 1 : 2, size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
      },
    },
  },
};
