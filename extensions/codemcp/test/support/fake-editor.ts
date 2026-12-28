// TEST DOUBLE of the VS Code side (`EditorApi`): works on real files in a temp directory. It models only what the
// tool logic relies on (open-document versions, undo-less edits, trash-less delete). The real adapter is exercised in
// the real VS Code host suite.
import { promises as fsp } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ProtocolError } from "@codemcp/protocol";
import { EditNotAttempted, UNSAVED_MESSAGE, type BreakpointInfo, type DebugSessionInfo, type ActiveContext, type CodeActionItem, type DiagnosticItem, type EditorApi, type DocOutcome, type FileEdit, type Loc, type OutlineItem, type SymbolItem } from "../../src/workspace/editor-api.js";
import { applyPlan } from "../../src/workspace/textedit.js";

export type OpenDocs = Map<string, { text: string; dirty: boolean; version: number }>;

/** The text VS Code holds for a file it opens: a file that mixes line endings gets the dominant one everywhere. */
export function asOpened(disk: string): string {
  const all = disk.match(/\r\n|\r|\n/g) ?? [];
  const eol = all.filter((e) => e !== "\n").length > all.length / 2 ? "\r\n" : "\n";
  return disk.replace(/\r\n|\r|\n/g, eol);
}

/** Edits as the editor makes them: inserted text takes the line endings of the document. */
const withEol = <E extends { newText: string }>(text: string, edits: E[]): E[] => edits.map((e) => ({ ...e, newText: e.newText.replace(/\r\n|\r|\n/g, text.includes("\r\n") ? "\r\n" : "\n") }));

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") i++;
      re += "(?:.*/)?";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      re += `(?:${glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

async function walk(dir: string, base: string, out: string[], max: number): Promise<void> {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (out.length >= max) return;
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, base, out, max);
    else if (e.isFile()) out.push(relative(base, p).split(sep).join("/"));
  }
}

export interface FakeEditor extends EditorApi {
  active: ActiveContext;
  fireChange(): void;
  terminals: { title: string; output: string; status?: string; outcome?: string | undefined; info?: { operationId?: string | undefined; callerId?: string | undefined; generation?: number | undefined } | undefined; disposed: number }[];
  diagnosticsList: DiagnosticItem[];
  symbolList: SymbolItem[];
  defs: Loc[];
  refs: Loc[];
  outline: Record<string, OutlineItem[]>;
  hovers: string[];
  impls: Loc[];
  actions: CodeActionItem[];
  /** What the language server answers; the text the edits are for is the one the editor holds. */
  rename: { files: Omit<FileEdit, "baseText">[]; unsupported?: string };
  /** Debug sessions the fake editor currently runs. */
  debugSessions: DebugSessionInfo[];
  /** Answers DAP requests of every fake session (throws to simulate an adapter refusing). */
  adapter: (command: string, args: Record<string, unknown>) => Record<string, unknown>;
  stopped: string[];
  /** Documents whose save() is refused (the document stays dirty, like a read-only or failing save). */
  refuseSave: Set<string>;
  /** Documents whose text differs from the intended result right after an edit (a provider rewrote it). */
  diverge: Set<string>;
  /** What saving does to a document's text (format on save). */
  formatOnSave: ((text: string) => string) | undefined;
}

export function fakeEditor(open: OpenDocs): FakeEditor {
  let bps: BreakpointInfo[] = [];
  const p = (uri: string): string => fileURLToPath(uri);
  /** The document of a file as the editor would open it (undefined when it cannot). */
  const opened = async (uri: string): Promise<{ text: string; version: number } | undefined> => {
    try {
      return open.get(uri) ?? { text: asOpened(new TextDecoder().decode(await fsp.readFile(p(uri)))), version: 1 };
    } catch {
      return undefined;
    }
  };
  /** The adapter's check: refuses before anything is changed, and leaves the refused file open as the editor holds it. */
  const requirePlanned = async (uri: string, o: { baseText: string; expectedVersion?: number | undefined }): Promise<void> => {
    const doc = await opened(uri);
    if (!doc) throw new EditNotAttempted("InvalidRequest", "the file cannot be opened as a text document");
    if (o.expectedVersion !== undefined && doc.version !== o.expectedVersion) throw new EditNotAttempted("Conflict", "document changed");
    if (doc.text === o.baseText) return;
    if (!open.has(uri)) open.set(uri, { ...doc, dirty: false });
    throw new EditNotAttempted("Conflict", "the text in the editor is not the text this edit was planned on");
  };
  const listeners = new Set<() => void>();
  const ed: FakeEditor = {
    active: { openDocuments: [] },
    fireChange: () => listeners.forEach((l) => l()),
    activeContext: () => ed.active,
    onChange: (l) => { listeners.add(l); return () => void listeners.delete(l); },
    terminals: [],
    diagnosticsList: [],
    symbolList: [],
    defs: [],
    refs: [],
    outline: {},
    hovers: [],
    impls: [],
    actions: [],
    rename: { files: [] },
    debugSessions: [],
    adapter: () => ({}),
    stopped: [],
    refuseSave: new Set(),
    diverge: new Set(),
    formatOnSave: undefined,
    async findFiles(root, glob, max) {
      const base = p(root.uri);
      const all: string[] = [];
      await walk(base, base, all, 100_000);
      const re = globToRegExp(glob);
      return all.filter((f) => re.test(f)).slice(0, max);
    },
    diagnostics: () => ed.diagnosticsList,
    workspaceSymbols: async (q) => ed.symbolList.filter((s) => s.name.toLowerCase().includes(q.toLowerCase())),
    definitions: async () => ed.defs,
    references: async () => ed.refs,
    documentSymbols: async (uri) => ed.outline[uri] ?? [],
    hover: async () => ed.hovers,
    implementations: async () => ed.impls,
    codeActions: async () => ed.actions,
    renameEdits: async () => ({ ...ed.rename, files: await Promise.all(ed.rename.files.map(async (f) => ({ ...f, baseText: (await opened(f.uri))?.text ?? "" }))) }),
    debug: {
      sessions: () => ed.debugSessions,
      async launch(config, _folder, noDebug) {
        const c = typeof config === "string" ? { type: "fake", request: "launch", name: config } : config;
        const s: DebugSessionInfo = { id: `dbg-${ed.debugSessions.length + 1}-${Date.now()}`, name: c.name, type: c.type, request: c.request, capabilities: { supportsConfigurationDoneRequest: true, noDebug } };
        ed.debugSessions.push(s);
        return [s];
      },
      async request(id, command, args) {
        if (!ed.debugSessions.some((s) => s.id === id)) throw new ProtocolError("InvalidRequest", "no such debug session");
        try {
          return ed.adapter(command, args);
        } catch (e) {
          throw new ProtocolError("UnsupportedCapability", `the debug adapter refused ${command}: ${e instanceof Error ? e.message : "error"}`);
        }
      },
      async stop(id) {
        ed.stopped.push(id);
        ed.debugSessions = ed.debugSessions.filter((s) => s.id !== id);
      },
      breakpoints: () => bps,
      addBreakpoint(uri, line, o) {
        const b: BreakpointInfo = { id: `bp-${bps.length + 1}-${Date.now()}`, uri, line, enabled: true, condition: o.condition, logMessage: o.logMessage };
        bps.push(b);
        return b;
      },
      removeBreakpoints(ids) {
        const n = bps.filter((b) => ids.includes(b.id)).length;
        bps = bps.filter((b) => !ids.includes(b.id));
        return n;
      },
    },
    async applyWorkspaceEdit(files, o) {
      // all-or-nothing: check every document before changing any
      for (const f of files) await requirePlanned(f.uri, f);
      const docs: Record<string, DocOutcome> = {};
      for (const f of files) docs[f.uri] = await ed.applyTextEdits(f.uri, f.edits, { baseText: f.baseText, expectedVersion: f.expectedVersion, save: o.save });
      return { docs };
    },
    async applyTextEdits(uri, edits, o) {
      await requirePlanned(uri, o);
      const doc = open.get(uri);
      if (doc) {
        const next = applyPlan(doc.text, withEol(doc.text, edits));
        doc.text = ed.diverge.has(uri) ? next + "\n/* changed by a format-on-type provider */" : next;
        doc.version += 1;
        doc.dirty = true;
        const verified = doc.text === next;
        const editedText = doc.text;
        if (!o.save) return { version: doc.version, dirty: true, verified, editedText };
        // a refused save leaves the document dirty, exactly like the real editor's save() returning false
        const saved = !ed.refuseSave.has(uri);
        if (saved) { doc.text = ed.formatOnSave?.(doc.text) ?? doc.text; await fsp.writeFile(p(uri), doc.text); doc.dirty = false; }
        return { version: doc.version, dirty: doc.dirty, verified, saved, editedText, ...(doc.text === editedText ? {} : { savedText: doc.text }) };
      }
      const editedText = applyPlan(o.baseText, withEol(o.baseText, edits));
      const written = o.save ? (ed.formatOnSave?.(editedText) ?? editedText) : editedText;
      await fsp.writeFile(p(uri), written);
      return { version: 1, dirty: false, verified: true, editedText, ...(o.save ? { saved: true } : {}), ...(written === editedText ? {} : { savedText: written }) };
    },
    async writeFile(uri, content, o) {
      const doc = open.get(uri);
      if (doc && o.expectedVersion !== undefined && doc.version !== o.expectedVersion) throw new EditNotAttempted("Conflict", "document changed");
      if (doc?.dirty && o.expectedVersion === undefined) throw new EditNotAttempted("Conflict", UNSAVED_MESSAGE);
      await fsp.mkdir(join(p(uri), ".."), { recursive: true });
      await fsp.writeFile(p(uri), content, { flag: o.overwrite ? "w" : "wx" });
      if (doc) { doc.text = content; doc.version += 1; doc.dirty = false; }
      return { version: doc?.version ?? null, saved: true };
    },
    deletePath: async (uri, recursive) => {
      await fsp.rm(p(uri), { recursive, force: false });
    },
    renamePath: async (a, b) => {
      await fsp.mkdir(join(p(b), ".."), { recursive: true });
      await fsp.rename(p(a), p(b));
      // Open documents move along, unsaved text included.
      let dirty = false;
      for (const [uri, doc] of [...open]) {
        if (uri !== a && !uri.startsWith(`${a}/`)) continue;
        open.delete(uri);
        open.set(b + uri.slice(a.length), doc);
        dirty ||= doc.dirty;
      }
      return { dirty };
    },
    openTerminal(title, info) {
      const t: (typeof ed.terminals)[number] = { title, output: "", info, disposed: 0 };
      ed.terminals.push(t);
      return { write: (s) => void (t.output += s), finish: (s, m) => { t.status = s; t.outcome = m?.outcome; }, dispose: () => void t.disposed++ };
    },
  };
  return ed;
}

export const uriOf = (path: string): string => pathToFileURL(path).toString();
