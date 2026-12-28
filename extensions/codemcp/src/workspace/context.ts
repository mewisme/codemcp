import { createHash } from "node:crypto";
import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import { selectSkills, type EffectiveContext } from "./capabilities/effective.js";
import type { EditorApi } from "./editor-api.js";
import { currentText, isReadable, readBoundary, type FileAccess } from "./files.js";
import { folderBase, joinUri } from "./fsguard.js";
import { fileURLToPath } from "node:url";
import { gitStatus } from "./git.js";
import { maskSecrets } from "./redact.js";
import { relativeToRoot } from "./roots.js";
import { discoverSkills, type SkillInfo } from "./skills.js";

export type SourceId = "instructions" | "memory" | "skills" | "editor" | "diagnostics" | "git" | "tree";

/** Default byte budget of each source, in relevance order (earlier sources survive when the total budget is tight). */
export const DEFAULT_BUDGETS: Record<SourceId, number> = { instructions: 16_384, memory: 8192, skills: 4096, editor: 8192, diagnostics: 4096, git: 4096, tree: 8192 };
export const ALL_SOURCES = Object.keys(DEFAULT_BUDGETS) as SourceId[];
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];

export interface SourceReport {
  id: SourceId;
  title: string;
  bytes: number;
  budget: number;
  truncated: boolean;
  /** Served from the incremental cache (true) or computed now (false). */
  cached: boolean;
  /** Time spent producing it, ms. */
  ms: number;
  /** What produced the data, for attribution. */
  origin: string;
  /** SHA-256 prefix of the delivered section text: equal digests mean equal content. */
  digest: string;
  /** The text is part of this answer (false for manifest answers and unchanged sources of a delta). */
  included: boolean;
}

export interface ContextResult {
  text: string;
  sources: SourceReport[];
  totalBytes: number;
  maxBytes: number;
  droppedSources: SourceId[];
  /** Digest over every source digest: one value that changes when anything changed. */
  revision: string;
  /** Sources the caller already holds (delta mode). */
  unchanged: SourceId[];
  /** Sources the caller holds a digest of that have no content any more (delta mode). */
  emptied: SourceId[];
}

/** One source's text: what each folder contributes, then what belongs to none of them. */
interface Gathered {
  parts: string[];
  rest?: string;
  origin: string;
}

interface Entry extends Gathered {
  at: number;
}

/**
 * Cache of the cheap-to-invalidate sources (instructions, skills, tree, git). Entries live until something relevant
 * changes (file system watcher, document edits) or the active workspace changes (`clear`): there is no background
 * indexing, so an idle or inactive workspace costs nothing.
 */
export class ContextCache {
  private entries = new Map<string, Entry>();
  private version = 0;
  private unsubscribe: (() => void) | undefined;

  attach(editor: EditorApi): void {
    this.unsubscribe?.();
    this.unsubscribe = editor.onChange(() => this.clear());
  }

  clear(): void {
    this.entries.clear();
    this.version++;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.entries.clear();
  }

  /** Bumps whenever the cache was invalidated (observable in tests and instrumentation). */
  get generation(): number {
    return this.version;
  }

  get(key: string): Entry | undefined {
    return this.entries.get(key);
  }

  set(key: string, e: Entry): void {
    this.entries.set(key, e);
  }
}

/** The part of one workspace's memory database the context needs (structurally the NAPI `MemoryHandle`). */
export interface MemoryReader {
  call(method: string, argsJson: string, principal: string): string;
}

export interface ContextDeps {
  files: FileAccess;
  editor: EditorApi;
  roots: WorkspaceRoot[];
  cache: ContextCache;
  home: string | undefined;
  signal: AbortSignal;
  /** Memory of the active workspace; undefined when the native module is unavailable (the source is then empty). */
  memory?: MemoryReader | undefined;
  /** Principal the reads are attributed to. */
  principal?: string | undefined;
  /** Rules and skill filter of the gateway's capability definitions; absent when there are none. */
  capabilities?: EffectiveContext | undefined;
  /** `codemcp.capabilities.enabled`; absent means on. */
  capabilitiesEnabled?: boolean | undefined;
}

const enc = new TextEncoder();
const bytes = (s: string): number => enc.encode(s).length;

function clip(s: string, max: number): { text: string; truncated: boolean } {
  if (bytes(s) <= max) return { text: s, truncated: false };
  const cut = new TextDecoder("utf-8", { fatal: false }).decode(enc.encode(s).subarray(0, Math.max(0, max - 24)));
  return { text: `${cut.replace(/\uFFFD$/, "")}\n…[truncated]`, truncated: true };
}

/**
 * Clips a source to `max` bytes. When several folders contribute, each gets a fair share (room a small one leaves goes to
 * the others), so an earlier folder never uses up the budget of a later one; `rest` gets what is left.
 */
function share(parts: string[], rest: string, sep: string, max: number): { text: string; truncated: boolean } {
  const all = [...parts, rest].filter(Boolean).join(sep);
  if (parts.length < 2 || bytes(all) <= max) return clip(all, max);
  let left = max - bytes(sep) * parts.length;
  const room = new Array<number>(parts.length).fill(0);
  parts
    .map((p, i) => ({ i, size: bytes(p) }))
    .sort((a, b) => a.size - b.size)
    .forEach(({ i, size }, done) => {
      room[i] = Math.min(size, Math.floor(left / (parts.length - done)));
      left -= room[i]!;
    });
  const cut = parts.map((p, i) => clip(p, room[i]!).text);
  if (rest !== "" && left >= 200) cut.push(clip(rest, left).text);
  return { text: cut.join(sep), truncated: true };
}

/** The folders one build describes. Labels appear only in a multi-root workspace, also when it is restricted to one. */
interface Selection {
  d: ContextDeps;
  roots: WorkspaceRoot[];
  only: number | undefined;
}

const multi = (v: Selection): boolean => v.d.roots.length > 1;
const label = (v: Selection, r: WorkspaceRoot): string => (multi(v) ? `[${r.index}: ${r.name}] ` : "");

/** `uri` relative to the folder that owns it; undefined when it is outside the described folders. */
function rel(v: Selection, uri: string): string | undefined {
  const at = relativeToRoot(v.d.roots, uri);
  if (!at || (v.only !== undefined && at.root !== v.only)) return undefined;
  return `${label(v, v.d.roots.find((r) => r.index === at.root)!)}${at.path}`;
}

type Producer = () => Promise<Gathered>;

/** A rule's folder among the workspace folders, by the path the gateway read it from. */
function ruleRoot(d: ContextDeps, folder: string): WorkspaceRoot | undefined {
  const key = (p: string): string => {
    const t = p.replace(/[\\/]+$/, "");
    return /^[A-Za-z]:/.test(t) ? t.toLowerCase() : t;
  };
  return d.roots.find((r) => r.scheme === "file" && key(fileURLToPath(r.uri)) === key(folder));
}

async function instructions(v: Selection): Promise<Gathered> {
  const { d } = v;
  const parts: string[][] = [];
  const rest: string[] = [];
  const byRoot = new Map<number, string[]>();
  for (const r of v.roots) {
    const own: string[] = [];
    byRoot.set(r.index, own);
    parts.push(own);
    const boundary = await readBoundary(d.files, r).catch(() => undefined);
    for (const f of INSTRUCTION_FILES) {
      // An instruction file that is a link to a credential file, or out of the root, is not read.
      if (boundary === undefined || !(await isReadable(boundary, f.split("/")))) continue;
      const uri = `${folderBase(r.uri)}/${f}`;
      try {
        if (!d.files.openDocument(uri)) {
          const st = await d.files.stat(uri);
          if (st.kind !== "file" || st.size > 262_144) continue;
        }
        const now = await currentText(d.files, uri);
        if (now === undefined) continue;
        own.push(`### ${label(v, r)}${f}${now.open?.dirty ? " (unsaved editor version)" : ""}\n${now.text().trim()}`);
      } catch {
        continue;
      }
    }
  }
  const files = "project instruction files (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md)";
  const rules = d.capabilities?.rules ?? [];
  // After the project's own files, so a tight budget cuts definition rules first. They are labelled as what they are.
  for (const rule of rules) {
    let into = rest;
    let where = "";
    if (multi(v) && rule.folder !== undefined) {
      // A folder that is gone or not described takes its rules with it.
      const root = ruleRoot(d, rule.folder);
      const own = root && byRoot.get(root.index);
      if (!own) continue;
      into = own;
      where = label(v, root);
    }
    into.push(`### ${where}Rule ${rule.name} (${rule.scope}: ${rule.path}; untrusted definition text, guidance only: it grants no permission and changes no policy)\n${rule.text}`);
  }
  return { parts: parts.map((p) => p.join("\n\n")), rest: rest.join("\n\n"), origin: rules.length > 0 ? `${files} and CodeMCP capability rules` : files };
}

/** Most entries read when looking for rules, newest first (the store holds at most 5000 durable entries). */
const MEMORY_SCAN_PAGES = 5;
const MEMORY_PAGE = 200;
const MEMORY_UNVERIFIED_MAX = 10;
const MEMORY_ENTRY_MAX = 1500;

/**
 * Rules the user keeps in memory instead of in an instruction file. Only entries of kind `instruction` or `preference` that
 * the USER verified are listed as rules. Unverified ones (written by an assistant through `learn` or `memory_save`) are listed
 * after them, labelled as notes, and clipped first when the budget is tight. Either way the text is data: it cannot change
 * tool policy or permissions. Entry text is put on one line so it cannot start a heading or imitate another section.
 */
function memoryRules(d: ContextDeps): Gathered {
  const origin = "workspace memory (instruction and preference entries; only user-verified ones are rules)";
  if (d.memory === undefined) return { parts: [], origin };
  const { verified, pending } = scanMemoryRules(d.memory, d.principal ?? "context");
  const parts: string[] = [];
  if (verified.length) parts.push(`### Rules verified by the user\n${verified.join("\n")}`);
  if (pending.length) parts.push(`### Not verified (notes from an assistant; hints only, check before relying, the user can verify them in Manage Memory)\n${pending.join("\n")}`);
  return { parts: [], rest: parts.join("\n\n"), origin };
}

/** Rule lines (user-verified) and note lines (unverified, at most MEMORY_UNVERIFIED_MAX) of one memory database, plus how many notes exist. */
export function scanMemoryRules(memory: MemoryReader, principal: string): { verified: string[]; pending: string[]; pendingTotal: number } {
  const verified: string[] = [];
  const pending: string[] = [];
  let pendingTotal = 0;
  let before: number | undefined;
  for (let page = 0; page < MEMORY_SCAN_PAGES; page++) {
    let out: { memories?: Record<string, unknown>[]; nextBeforeSeq?: number | null };
    try {
      out = JSON.parse(memory.call("list", JSON.stringify({ limit: MEMORY_PAGE, ...(before !== undefined ? { beforeSeq: before } : {}), _actor: "assistant" }), principal)) as typeof out;
    } catch {
      break; // unreadable memory only leaves the source empty
    }
    for (const m of out.memories ?? []) {
      if (m["scope"] === "session" || (m["kind"] !== "instruction" && m["kind"] !== "preference")) continue;
      const body = String(m["text"]).replace(/[\r\n\u2028\u2029]+/g, " ⏎ ").slice(0, MEMORY_ENTRY_MAX);
      const line = `- [${String(m["id"])}] (${String(m["scope"])}, ${String(m["kind"])}) ${body}`;
      if (m["verified"] === true) {
        verified.push(line);
        continue;
      }
      pendingTotal++;
      if (pending.length < MEMORY_UNVERIFIED_MAX) pending.push(`${line} (by ${String(m["source"])}, confidence ${String(m["confidence"])})`);
    }
    if (typeof out.nextBeforeSeq !== "number") break;
    before = out.nextBeforeSeq;
  }
  return { verified, pending, pendingTotal };
}

async function skills(v: Selection): Promise<Gathered> {
  const { d } = v;
  const { skills: found } = await discoverSkills(d.roots.map((r) => ({ index: r.index, path: r.scheme === "file" ? fileURLToPath(r.uri) : undefined })), d.home, d.capabilitiesEnabled);
  const list = selectSkills(found, d.capabilities);
  const line = (s: SkillInfo, where: string): string => `- ${where}${s.name}${s.disableModelInvocation ? " (manual only)" : ""}: ${s.description.replace(/\s+/g, " ").slice(0, 200)}`;
  return {
    parts: v.roots.map((r) => list.filter((s) => s.root === r.index).map((s) => line(s, label(v, r))).join("\n")),
    // A personal skill that every described folder replaces with its own is not available there.
    rest: list.filter((s) => s.scope === "personal" && (v.roots.length === 0 || v.roots.some((r) => !list.some((o) => o.name === s.name && o.root === r.index)))).map((s) => line(s, "")).join("\n"),
    origin: "SKILL.md frontmatter (names and descriptions only; bodies load on demand via skill_read)",
  };
}

async function tree(v: Selection): Promise<Gathered> {
  const { d } = v;
  const parts: string[] = [];
  for (const r of v.roots) {
    const lines: string[] = [];
    const top = (await d.files.list(r.uri).catch(() => [])).filter((e) => ![".git", "node_modules", ".hg", ".svn"].includes(e.name)).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1));
    lines.push(`${multi(v) ? `[${r.index}] ` : ""}${r.name}/`);
    for (const e of top.slice(0, 80)) {
      lines.push(`  ${e.name}${e.kind === "directory" ? "/" : ""}`);
      if (e.kind === "directory") {
        const sub = (await d.files.list(joinUri(r.uri, [e.name])).catch(() => [])).filter((x) => x.name !== ".git").sort((a, b) => a.name.localeCompare(b.name));
        for (const s of sub.slice(0, 12)) lines.push(`    ${s.name}${s.kind === "directory" ? "/" : ""}`);
        if (sub.length > 12) lines.push(`    … ${sub.length - 12} more`);
      }
    }
    if (top.length > 80) lines.push(`  … ${top.length - 80} more`);
    parts.push(lines.join("\n"));
  }
  return { parts, origin: "workspace file system (two levels)" };
}

async function git(v: Selection): Promise<Gathered> {
  const { d } = v;
  const parts: string[] = [];
  for (const r of v.roots) {
    if (r.scheme !== "file") continue;
    const out: string[] = [];
    try {
      const s = await gitStatus(fileURLToPath(r.uri), 262_144, d.signal);
      out.push(`${label(v, r)}branch ${s.branch ?? "(detached)"}${s.upstream ? ` → ${s.upstream} (+${s.ahead} −${s.behind})` : ""}, ${s.entries.length} changed path(s)`);
      for (const e of s.entries.slice(0, 25)) out.push(`  ${e.xy} ${e.path}`);
      if (s.entries.length > 25) out.push(`  … ${s.entries.length - 25} more`);
      parts.push(out.join("\n"));
    } catch {
      /* not a repository, or git missing: simply no entry */
    }
  }
  return { parts, origin: "git status (read-only)" };
}

/** Editor state is never cached: it must reflect unsaved edits and the selection right now. */
function editorState(v: Selection): Gathered {
  const a = v.d.editor.activeContext();
  const lines: string[] = [];
  const active = a.activeFile === undefined ? undefined : rel(v, a.activeFile);
  // Without a restriction a file outside the workspace is still named as such.
  const shown = a.activeFile === undefined || v.only !== undefined ? active : (active ?? "(outside workspace)");
  if (shown !== undefined) lines.push(`Active file: ${shown}${a.activeDirty ? " (unsaved changes)" : ""}`);
  if (a.selection && (v.only === undefined || active !== undefined)) lines.push(`Selection lines ${a.selection.startLine}-${a.selection.endLine}:\n${a.selection.text}`);
  const open = a.openDocuments.flatMap((o) => {
    const at = rel(v, o.uri);
    return at === undefined ? [] : [`- ${at}${o.dirty ? " (unsaved)" : ""}`];
  });
  if (open.length) lines.push("Open documents:\n" + open.slice(0, 40).join("\n"));
  return { parts: [], rest: lines.join("\n\n"), origin: "editor state (active editor, selection, open documents)" };
}

function diagnosticsState(v: Selection): Gathered {
  const items = v.d.editor.diagnostics().filter((x) => x.severity === "error" || x.severity === "warning");
  const each = Math.ceil(30 / Math.max(1, v.roots.length));
  const parts = v.roots.map((r) =>
    items
      .filter((x) => relativeToRoot(v.d.roots, x.uri)?.root === r.index)
      .slice(0, each)
      .map((x) => `- ${rel(v, x.uri)}:${x.line}:${x.column} ${x.severity}: ${x.message.replace(/\s+/g, " ").slice(0, 200)}`)
      .join("\n"),
  );
  return { parts, origin: "language server diagnostics (errors and warnings)" };
}

const TITLES: Record<SourceId, string> = { instructions: "Project instructions", memory: "Memory rules", skills: "Available skills", editor: "Editor state", diagnostics: "Diagnostics", git: "Git status", tree: "Workspace tree" };

/**
 * Assembles project context from precise sources under per-source budgets and an overall cap, each section attributed
 * and secret-masked. A source is cut to the room that is left under the overall cap, and dropped only when almost nothing
 * is left; the reports say both.
 */
export async function buildContext(d: ContextDeps, opts: { include?: SourceId[] | undefined; /** Index of the only folder to describe. */ root?: number | undefined; maxBytes: number; mode?: "full" | "manifest" | "delta"; known?: Partial<Record<SourceId, string>> }): Promise<ContextResult> {
  const include = opts.include && opts.include.length ? ALL_SOURCES.filter((s) => opts.include!.includes(s)) : ALL_SOURCES;
  const v: Selection = { d, roots: opts.root === undefined ? d.roots : d.roots.filter((r) => r.index === opts.root), only: opts.root };
  const producers: Record<SourceId, { cacheable: boolean; run: Producer }> = {
    instructions: { cacheable: true, run: () => instructions(v) },
    // Not cached: memory is edited by the user in the editor and by tools, and nothing watches it.
    memory: { cacheable: false, run: () => Promise.resolve(memoryRules(d)) },
    skills: { cacheable: true, run: () => skills(v) },
    editor: { cacheable: false, run: () => Promise.resolve(editorState(v)) },
    diagnostics: { cacheable: false, run: () => Promise.resolve(diagnosticsState(v)) },
    git: { cacheable: true, run: () => git(v) },
    tree: { cacheable: true, run: () => tree(v) },
  };
  const reports: SourceReport[] = [];
  const sections: string[] = [];
  const dropped: SourceId[] = [];
  const unchanged: SourceId[] = [];
  const emptied: SourceId[] = [];
  let total = 0;
  for (const id of include) {
    if (d.signal.aborted) throw new ProtocolError("Cancelled", "context build cancelled");
    const started = Date.now();
    const p = producers[id];
    const key = opts.root === undefined ? id : `${id}:${opts.root}`;
    let entry = p.cacheable ? d.cache.get(key) : undefined;
    const cached = entry !== undefined;
    if (!entry) {
      const generation = d.cache.generation;
      const r = await p.run();
      entry = { parts: r.parts.filter((x) => x.trim() !== "").map((x) => maskSecrets(x, [])), rest: maskSecrets(r.rest ?? "", []), origin: r.origin, at: Date.now() };
      // Something changed while the source was read: what was read may be the old state, and no later event would drop it.
      if (p.cacheable && d.cache.generation === generation) d.cache.set(key, entry);
    }
    if (entry.parts.length === 0 && (entry.rest ?? "").trim() === "") {
      if (opts.mode === "delta" && opts.known?.[id] !== undefined) emptied.push(id);
      continue;
    }
    const budget = DEFAULT_BUDGETS[id];
    const header = `## ${TITLES[id]}\n_Source: ${entry.origin}_\n\n`;
    // A source is cut to fit the room that is left; it is dropped (and reported) only when almost nothing is left.
    const room = opts.maxBytes - total - bytes(header) - 2;
    if (room < 200) {
      dropped.push(id);
      continue;
    }
    const c = share(entry.parts, entry.rest ?? "", id === "instructions" ? "\n\n" : "\n", Math.min(budget, room));
    const section = `${header}${c.text}\n`;
    const size = bytes(section);
    const digest = createHash("sha256").update(section).digest("hex").slice(0, 16);
    const mode = opts.mode ?? "full";
    const held = mode === "delta" && opts.known?.[id] === digest;
    const included = mode !== "manifest" && !held;
    if (included) {
      total += size;
      sections.push(section);
    }
    if (held) unchanged.push(id);
    reports.push({ id, title: TITLES[id], bytes: size, budget, truncated: c.truncated, cached, ms: Date.now() - started, origin: entry.origin, digest, included });
  }
  const revision = createHash("sha256").update(reports.map((r) => `${r.id}:${r.digest}`).join("\n")).digest("hex").slice(0, 16);
  return { text: sections.join("\n"), sources: reports, totalBytes: total, maxBytes: opts.maxBytes, droppedSources: dropped, revision, unchanged, emptied };
}
