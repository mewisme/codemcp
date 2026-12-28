import { createHmac, randomBytes } from "node:crypto";
import { ProtocolError, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { containingRoots, folderKey, relativeToRoot } from "./roots.js";
import type { ToolCtx } from "./catalog.js";
import { EditNotAttempted, type DocOutcome, type EditorApi, type FileEdit } from "./editor-api.js";
import { revisionOf, type FileAccess, type ToolResult } from "./files.js";
import { isSensitivePath, joinUri, splitRelative } from "./fsguard.js";

/**
 * Change journal: which CodeMCP operation applied which text change, as this workspace host saw it.
 *
 * Privacy: no source text is stored. A file keeps one salted digest per line (HMAC with a key that exists only in this
 * process) and the id of the line's author; records keep paths, revisions and counts. Everything lives in memory of the
 * activation that produced it: a lease change, deactivation or reload drops it, and attribution then answers "unknown".
 *
 * Authority: the author of a line is the authenticated principal of the execution envelope (and the host-attested agent
 * attempt when the gateway bound one). Tool arguments are never consulted.
 */

/** Largest file whose lines are tracked; bigger files are metadata only. */
export const MAX_TRACKED_BYTES = 1024 * 1024;
export const MAX_TRACKED_LINES = 20_000;
const MAX_RECORDS = 500;
const MAX_LEDGERS = 300;
const MAX_TOTAL_LINES = 400_000;
const MAX_FILES_PER_RECORD = 200;
const MAX_OWNERS = 60_000;
/** LCS table cells allowed for one alignment; beyond it the changed middle is treated as entirely new. */
const MAX_LCS_CELLS = 4_000_000;

export interface Owner {
  caller: string;
  agentId?: string;
  attempt?: number;
}

export type Evidence = "verified" | "observed";
export type RecordState = "applied" | "unverified" | "partial" | "process";
export type FileKind = "modify" | "create" | "delete" | "rename";

export interface ChangeFileEntry {
  /** URI of an open folder that contained the file, which the path is relative to: never its index, which another folder may take over. */
  rootUri: string;
  path: string;
  kind: FileKind;
  renamedFrom?: string;
  /** Null when the file did not exist, or is a binary file or a directory; the same for `afterRevision`. */
  beforeRevision: string | null;
  afterRevision: string | null;
  /** Editor buffer differs from disk after the operation (null: not known). */
  dirty: boolean | null;
  saved: boolean;
  /** The outcome was read back and is the intended one. */
  verified: boolean;
  added: number;
  removed: number;
  /** Lines of this file are tracked for attribution (false: too large, binary, credential, or not verified). */
  tracked: boolean;
}

export interface ChangeRecord {
  id: string;
  /** Files of one multi-file operation share a group. */
  group: string;
  owner: Owner;
  operationId: string;
  tool: string;
  generation: number;
  at: number;
  evidence: Evidence;
  state: RecordState;
  files: ChangeFileEntry[];
}

interface Ledger {
  revision: string;
  d: string[];
  o: number[];
  /**
   * Who deleted lines at each boundary: `g[i]` is the boundary before line `i` (`g[d.length]` is the end). 0 = nothing was deleted
   * there, an owner index = that author deleted lines, -1 = an unknown or mixed author. A deletion leaves no line to carry an owner.
   */
  g: number[];
}

/** One file's state around an operation, as read from the editor. */
export interface FileTransition {
  rootUri: string;
  path: string;
  kind: FileKind;
  renamedFrom?: string;
  /** Text before; null when the file did not exist, undefined when it was no text that can be tracked (a binary file, a directory). */
  before: string | null | undefined;
  /** Text after; null when the file no longer exists, undefined as in `before`. */
  after: string | null | undefined;
  /** Text after the save, when saving changed it (a formatter): the difference to `after` is nobody's. */
  settled?: string | undefined;
  verified: boolean;
  dirty: boolean | null;
  saved: boolean;
}

const lineList = (text: string): { lines: string[]; noEol: boolean } => {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
    return { lines, noEol: false };
  }
  return { lines, noEol: true };
};

/**
 * For every line of `next`, the index of the same line in `prev` (an order-preserving longest common subsequence) or -1.
 * Deterministic; bounded in time and memory.
 */
export function align(prev: readonly string[], next: readonly string[]): Int32Array {
  const out = new Int32Array(next.length).fill(-1);
  let lo = 0;
  while (lo < prev.length && lo < next.length && prev[lo] === next[lo]) {
    out[lo] = lo;
    lo++;
  }
  let pe = prev.length;
  let ne = next.length;
  while (pe > lo && ne > lo && prev[pe - 1] === next[ne - 1]) {
    pe--;
    ne--;
    out[ne] = pe;
  }
  const n = pe - lo;
  const m = ne - lo;
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_LCS_CELLS) return out;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = prev[lo + i] === next[lo + j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (prev[lo + i] === next[lo + j]) {
      out[lo + j] = lo + i;
      i++;
      j++;
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) i++;
    else j++;
  }
  return out;
}

/** Combines two deletion markers of one boundary: 0 = none; the same author stays; different or unknown authors become -1 (unknown). */
function mergeDeleter(a: number, b: number): number {
  return a === 0 ? b : b === 0 ? a : a === b ? a : -1;
}

const uriOf = (rootUri: string, path: string): string => joinUri(rootUri, path.split("/"));

/** One name per file, whichever of the nested folders that contain it a call went through. */
const fileKey = (rootUri: string, path: string): string => folderKey({ uri: uriOf(rootUri, path), scheme: "", authority: "" });

export class ChangeJournal {
  private readonly salt = randomBytes(32);
  private readonly records: ChangeRecord[] = [];
  private readonly ledgers = new Map<string, Ledger>();
  private readonly owners: Owner[] = [];
  private seq = 0;
  /** Bumps with every recorded mutation; a draft built at another epoch is stale. */
  private revision = 0;
  private lines = 0;

  constructor(private readonly now: () => number = Date.now) {}

  get epoch(): number {
    return this.revision;
  }

  private digests(text: string): string[] {
    const { lines, noEol } = lineList(text);
    return lines.map((l, i) => createHmac("sha256", this.salt).update(noEol && i === lines.length - 1 ? `${l}\u0000` : l).digest().subarray(0, 8).toString("base64"));
  }

  /** Whether lines of `text` can be tracked at all. */
  static trackable(path: string, text: string | null): boolean {
    if (text === null) return true;
    if (isSensitivePath(splitRelative(path))) return false;
    if (text.length > MAX_TRACKED_BYTES || text.includes("\u0000")) return false;
    return lineList(text).lines.length <= MAX_TRACKED_LINES;
  }

  private ownerIndex(o: Owner): number {
    const i = this.owners.findIndex((x) => x.caller === o.caller && x.agentId === o.agentId && x.attempt === o.attempt);
    if (i >= 0) return i + 1;
    if (this.owners.length >= MAX_OWNERS) return 0;
    this.owners.push(o);
    return this.owners.length;
  }

  /** The author behind an owner index; undefined for 0 (no CodeMCP author known). */
  ownerAt(index: number): Owner | undefined {
    return index > 0 ? this.owners[index - 1] : undefined;
  }

  private evict(): void {
    while ((this.ledgers.size > MAX_LEDGERS || this.lines > MAX_TOTAL_LINES) && this.ledgers.size > 0) {
      const first = this.ledgers.keys().next().value as string;
      this.drop(first);
    }
  }

  private drop(key: string): void {
    const l = this.ledgers.get(key);
    if (l) this.lines -= l.d.length;
    this.ledgers.delete(key);
  }

  private store(key: string, l: Ledger): void {
    this.drop(key);
    this.ledgers.set(key, l); // re-insertion keeps the Map ordered by recency of change
    this.lines += l.d.length;
    this.evict();
  }

  /**
   * The ledger of a file brought up to `text`: lines that survived keep their author, new lines have none. This is how an
   * external change (a formatter, the user, a process) ends up as "unattributed" and never inherits an author.
   */
  private reconcile(l: Ledger | undefined, text: string, author: number, deleter = -1): Ledger {
    const d = this.digests(text);
    const map = l ? align(l.d, d) : new Int32Array(d.length).fill(-1);
    const o = d.map((_, i) => (map[i]! >= 0 ? l!.o[map[i]!]! : author));
    const g = new Array<number>(d.length + 1).fill(0);
    if (l) {
      // Everything between two surviving lines (old boundaries, deleted lines) is folded into the boundary before the new lines there.
      let prevNew = -1;
      let prevOld = -1;
      for (let i = 0; i <= d.length; i++) {
        const oi = i < d.length ? map[i]! : l.d.length;
        if (oi < 0) continue;
        let who = deleter !== 0 && oi - prevOld - 1 > 0 ? deleter : 0;
        for (let k = prevOld + 1; k <= oi; k++) who = mergeDeleter(who, l.g[k] ?? 0);
        g[prevNew + 1] = mergeDeleter(g[prevNew + 1]!, who);
        prevNew = i;
        prevOld = oi;
      }
    }
    return { revision: revisionOf(new TextEncoder().encode(text)), d, o, g };
  }

  /** Authors of the lines of `text` (the file as it is now), who deleted lines at each boundary (see {@link Ledger.g}), and whether the journal knows it. */
  attribute(rootUri: string, path: string, text: string): { owners: number[]; tracked: boolean; gaps: number[] } {
    const l = this.ledgers.get(fileKey(rootUri, path));
    const n = lineList(text).lines.length;
    if (!l || !ChangeJournal.trackable(path, text)) return { owners: new Array<number>(n).fill(0), tracked: false, gaps: new Array<number>(n + 1).fill(-1) };
    const r = this.reconcile(l, text, 0, -1);
    return { owners: r.o, tracked: true, gaps: r.g };
  }

  /** Drops the ledger of a path (and of everything below it) after something outside the journal removed or moved it. */
  forget(rootUri: string, path: string): void {
    const key = fileKey(rootUri, path);
    for (const k of [...this.ledgers.keys()]) if (k === key || k.startsWith(`${key}/`)) this.drop(k);
  }

  /** Records the outcome of one operation. `group` ties the files of a multi-file operation together. */
  record(env: ExecutionEnvelope, transitions: FileTransition[], opts: { partial?: boolean } = {}): ChangeRecord | undefined {
    if (transitions.length === 0) return undefined;
    const owner: Owner = { caller: env.callerId, ...(env.agentId !== undefined ? { agentId: env.agentId } : {}), ...(env.attemptGeneration !== undefined ? { attempt: env.attemptGeneration } : {}) };
    const author = this.ownerIndex(owner);
    const files: ChangeFileEntry[] = [];
    for (const t of transitions.slice(0, MAX_FILES_PER_RECORD)) {
      const key = fileKey(t.rootUri, t.path);
      const credit = t.verified && !opts.partial ? author : 0;
      const now = t.settled ?? t.after;
      let added = 0;
      let removed = 0;
      let tracked = false;
      if (t.kind === "rename" && t.renamedFrom !== undefined) {
        const from = this.ledgers.get(fileKey(t.rootUri, t.renamedFrom));
        // Also what was known below a directory; the files in it start over under their new names.
        this.forget(t.rootUri, t.renamedFrom);
        if (from && t.after !== undefined) {
          this.store(key, from);
          tracked = true;
        }
      } else if (t.after === null || t.after === undefined || t.before === undefined || now === undefined || now === null) {
        this.forget(t.rootUri, t.path);
      } else if (ChangeJournal.trackable(t.path, t.after) && ChangeJournal.trackable(t.path, t.before) && ChangeJournal.trackable(t.path, now)) {
        let base = this.ledgers.get(key);
        if (t.before === null) base = undefined;
        else if (!base || base.revision !== revisionOf(new TextEncoder().encode(t.before))) base = this.reconcile(base, t.before, 0, -1);
        const next = this.reconcile(base, t.after, credit, author === 0 ? -1 : author);
        const map = align(base?.d ?? [], next.d);
        added = map.reduce((n, m) => n + (m < 0 ? 1 : 0), 0);
        removed = (base?.d.length ?? 0) - (next.d.length - added);
        this.store(key, t.settled === undefined ? next : this.reconcile(next, t.settled, 0, -1));
        tracked = true;
      } else {
        this.drop(key);
      }
      files.push({
        rootUri: t.rootUri, path: t.path, kind: t.kind, ...(t.renamedFrom !== undefined ? { renamedFrom: t.renamedFrom } : {}),
        beforeRevision: typeof t.before === "string" ? revisionOf(t.before) : null,
        afterRevision: typeof now === "string" ? revisionOf(now) : null,
        dirty: t.dirty, saved: t.saved, verified: t.verified, added, removed, tracked,
      });
    }
    const allVerified = files.every((f) => f.verified);
    const rec: ChangeRecord = {
      id: `chg-${(++this.seq).toString(36)}`,
      group: env.operationId,
      owner,
      operationId: env.operationId,
      tool: env.tool,
      generation: env.activationGeneration,
      at: this.now(),
      evidence: allVerified && !opts.partial ? "verified" : "observed",
      state: opts.partial ? "partial" : allVerified ? "applied" : "unverified",
      files,
    };
    this.push(rec);
    this.revision++;
    return rec;
  }

  /** A command, test or process ran for this caller. Its file effects are unknown, so no file is claimed. */
  observeProcess(env: ExecutionEnvelope): void {
    const owner: Owner = { caller: env.callerId, ...(env.agentId !== undefined ? { agentId: env.agentId } : {}), ...(env.attemptGeneration !== undefined ? { attempt: env.attemptGeneration } : {}) };
    this.push({ id: `chg-${(++this.seq).toString(36)}`, group: env.operationId, owner, operationId: env.operationId, tool: env.tool, generation: env.activationGeneration, at: this.now(), evidence: "observed", state: "process", files: [] });
  }

  private push(rec: ChangeRecord): void {
    this.records.push(rec);
    if (this.records.length > MAX_RECORDS) this.records.splice(0, this.records.length - MAX_RECORDS);
  }

  /**
   * Records visible to one principal, newest first. Another principal's records do not exist for it. `anyOf` keeps the records
   * of these files, each named through any folder that contains it.
   */
  list(caller: string, f: { anyOf?: { rootUri: string; path: string }[] | undefined; operationId?: string | undefined; id?: string | undefined; limit: number }): ChangeRecord[] {
    const out: ChangeRecord[] = [];
    const wanted = f.anyOf && new Set(f.anyOf.map((x) => fileKey(x.rootUri, x.path)));
    for (let i = this.records.length - 1; i >= 0 && out.length < f.limit; i--) {
      const r = this.records[i]!;
      if (r.owner.caller !== caller) continue;
      if (f.id !== undefined && r.id !== f.id) continue;
      if (f.operationId !== undefined && r.operationId !== f.operationId) continue;
      if (wanted && !r.files.some((x) => wanted.has(fileKey(x.rootUri, x.path)))) continue;
      out.push(r);
    }
    return out;
  }

  /** Counts for the user's overview (no paths, no owners). */
  overview(): { records: number; trackedFiles: number; trackedLines: number } {
    return { records: this.records.length, trackedFiles: this.ledgers.size, trackedLines: this.lines };
  }

  /** Every record, for the user's own review in the editor (a trusted UI path, never an MCP call). */
  all(): readonly ChangeRecord[] {
    return this.records;
  }

  clear(): void {
    this.records.length = 0;
    this.ledgers.clear();
    this.owners.length = 0;
    this.lines = 0;
    this.revision++;
  }
}

// ---- capture at the editor boundary ----------------------------------------------------------------------------------

/** What is known of a document after an operation; without its texts they are read back. */
type Outcome = Pick<DocOutcome, "verified"> & { [K in "editedText" | "savedText"]?: string | undefined };

/** Text of a file as the editor sees it now (open buffer first, else disk); null when absent, undefined when unreadable as text. */
async function textNow(files: FileAccess, uri: string): Promise<string | null | undefined> {
  const open = files.openDocument(uri);
  if (open) return open.text;
  try {
    const bytes = await files.readDisk(uri);
    if (bytes.subarray(0, 8000).includes(0)) return undefined;
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** A text without what the editor or the file format decides: line endings and a byte order mark. */
const comparable = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/**
 * Wraps an `EditorApi` so that every mutation made through it is journalled for the envelope's caller. The text before is
 * read before the call and the text after is what the editor reports to hold right after the edit; what a save then changes
 * on top (a formatter) is recorded without an author. `current()` tells whether the activation the call belongs to is still the active one; a late completion of a
 * superseded call never enters the journal.
 */
export function journalled(editor: EditorApi, files: FileAccess, roots: readonly WorkspaceRoot[], journal: ChangeJournal, env: ExecutionEnvelope, current: () => boolean): EditorApi {
  /** The record key of a document: its most specific folder, by URI. */
  const locate = (uri: string): { rootUri: string; path: string } | undefined => {
    const best = containingRoots(roots, uri)[0];
    return best && { rootUri: best.root.uri, path: best.rel };
  };
  const snapshot = async (uris: string[]): Promise<Map<string, string | null | undefined>> => new Map(await Promise.all(uris.map(async (u) => [u, await textNow(files, u)] as const)));
  const transition = async (uri: string, before: string | null | undefined, outcome: Outcome | undefined, saved: boolean, kind?: FileKind): Promise<FileTransition | undefined> => {
    const rel = locate(uri);
    if (!rel) return undefined;
    const after = outcome?.editedText ?? (await textNow(files, uri));
    const open = files.openDocument(uri);
    return { ...rel, kind: kind ?? (before === null ? "create" : after === null ? "delete" : "modify"), before, after, settled: outcome?.savedText, verified: outcome?.verified ?? true, dirty: open ? open.dirty : false, saved };
  };
  const commit = (ts: (FileTransition | undefined)[], partial = false): void => {
    if (!current()) return;
    const list = ts.filter((t): t is FileTransition => t !== undefined && t.before !== t.after);
    journal.record(env, list, { partial });
  };
  // Opening a file is enough to even out its mixed line endings, so an edit refused before it was sent can leave another
  // text behind than `before` although nothing was changed: only an edit that was attempted is looked at again.
  return {
    ...editor,
    async applyTextEdits(uri, edits, opts) {
      const before = (await snapshot([uri])).get(uri);
      try {
        const out = await editor.applyTextEdits(uri, edits, opts);
        commit([await transition(uri, before, out, out.saved === true)]);
        return out;
      } catch (e) {
        if (!(e instanceof EditNotAttempted)) commit([await transition(uri, before, { verified: false }, false)], true);
        throw e;
      }
    },
    async applyWorkspaceEdit(fs: FileEdit[], opts) {
      const before = await snapshot(fs.map((f) => f.uri));
      try {
        const out = await editor.applyWorkspaceEdit(fs, opts);
        commit(await Promise.all(fs.map((f) => transition(f.uri, before.get(f.uri), out.docs[f.uri], out.docs[f.uri]?.saved === true))));
        return out;
      } catch (e) {
        // all-or-nothing in the editor; if anything changed anyway, say so instead of recording success
        if (!(e instanceof EditNotAttempted)) commit(await Promise.all(fs.map((f) => transition(f.uri, before.get(f.uri), { verified: false }, false))), true);
        throw e;
      }
    },
    async writeFile(uri, content, opts) {
      const before = (await snapshot([uri])).get(uri);
      try {
        const out = await editor.writeFile(uri, content, opts);
        const now = out.editedText ?? (await textNow(files, uri));
        commit([await transition(uri, before, { verified: typeof now === "string" && comparable(now) === comparable(content), editedText: now ?? undefined, savedText: out.savedText }, out.saved)]);
        return out;
      } catch (e) {
        if (!(e instanceof EditNotAttempted)) commit([await transition(uri, before, { verified: false }, false)], true);
        throw e;
      }
    },
    async deletePath(uri, recursive) {
      const rel = locate(uri);
      // Null is a directory here: the path exists, or deleting it fails.
      const before = (await snapshot([uri])).get(uri) ?? undefined;
      await editor.deletePath(uri, recursive);
      if (rel && current()) journal.record(env, [{ ...rel, kind: "delete", before, after: null, verified: true, dirty: false, saved: true }]);
    },
    async renamePath(from, to) {
      const a = locate(from);
      // Both names are recorded relative to one folder that contains them.
      const targets = containingRoots(roots, to);
      const shared = containingRoots(roots, from).flatMap((x) => targets.filter((y) => y.root.uri === x.root.uri).map((y) => ({ rootUri: x.root.uri, path: y.rel, renamedFrom: x.rel })))[0];
      const text = (await textNow(files, from)) ?? undefined;
      const out = await editor.renamePath(from, to);
      if (a && current()) {
        if (shared) journal.record(env, [{ ...shared, kind: "rename", before: text, after: text, verified: true, dirty: out.dirty, saved: out.dirty === false }]);
        else journal.forget(a.rootUri, a.path); // out of every shared folder: nothing about it is known any more
      }
      return out;
    },
  };
}

// ---- tool -----------------------------------------------------------------------------------------------------------

const clip = (n: unknown, d: number, max: number): number => (typeof n === "number" && Number.isInteger(n) && n >= 1 ? Math.min(n, max) : d);

/** `changes_list`: this caller's verified edits (never another caller's), as ids, revisions and counts. */
export async function changesList(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const path = typeof a["path"] === "string" ? splitRelative(a["path"]).join("/") : undefined;
  if (a["path"] !== undefined && path === undefined) throw new ProtocolError("InvalidRequest", "path must be a string");
  const root = typeof a["root"] === "number" ? a["root"] : undefined;
  const rootUri = root === undefined ? undefined : c.roots[root]?.uri;
  if (root !== undefined && rootUri === undefined) throw new ProtocolError("InvalidRequest", `no workspace root at index ${root}`);
  const limit = clip(a["limit"], 20, 100);
  // One more than asked for tells whether older records were left out.
  const found = c.changes.list(env.callerId, {
    anyOf: path === undefined ? undefined : (rootUri === undefined ? c.roots.map((r) => r.uri) : [rootUri]).map((uri) => ({ rootUri: uri, path })),
    operationId: typeof a["operationId"] === "string" ? a["operationId"] : undefined,
    id: typeof a["id"] === "string" ? a["id"] : undefined,
    limit: limit + 1,
  });
  const recs = found.slice(0, limit);
  // A file is reported relative to the folder asked about when that contains it, else to its innermost open folder, and not at
  // all once no open folder contains it. Under a path
  // policy a record shows only files the agent may read. A record left with no file is hidden; without a policy, one that
  // never had any (a command ran) is shown.
  const visible = recs.flatMap((r) => {
    const files = r.files.flatMap(({ rootUri: uri, renamedFrom, ...f }) => {
      const at = relativeToRoot(c.roots, uriOf(uri, f.path), root);
      if (!at || containingRoots(c.roots, uriOf(uri, f.path)).some((x) => c.paths?.allows("read", x.root.index, x.rel.split("/")) === false)) return [];
      const from = renamedFrom === undefined ? undefined : relativeToRoot(c.roots, uriOf(uri, renamedFrom), at.root);
      return [{ ...f, root: at.root, path: at.path, ...(from?.root === at.root ? { renamedFrom: from.path } : {}) }];
    });
    return files.length === 0 && (r.files.length > 0 || c.paths !== undefined) ? [] : [{ ...r, files }];
  });
  const rows = visible.map((r) => ({
    id: r.id, operationId: r.operationId, tool: r.tool, at: r.at, evidence: r.evidence, state: r.state, generation: r.generation,
    agent: r.owner.agentId !== undefined ? { agentId: r.owner.agentId, attempt: r.owner.attempt ?? null } : null,
    files: r.files,
  }));
  const text = rows.length === 0 ? "No recorded changes for this caller in this workspace activation. Changes made before the editor window loaded, by other callers, by commands or by the user are not listed." : `${rows.length} recorded change(s); evidence "verified" means CodeMCP applied the edit and read the result back from the editor; "observed" means the outcome could not be confirmed.`;
  return { content: [{ type: "text", text }], structuredContent: { count: rows.length, truncated: found.length > limit, changes: rows, note: "Only edits applied through CodeMCP tools are recorded. Source text is never stored." } };
}
