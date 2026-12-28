import { ProtocolError, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { Owner } from "./changes.js";
import { rootFsPath } from "./cwd.js";
import { readDiff } from "./diff-lines.js";
import { victimFor } from "./evict.js";
import type { ToolResult } from "./files.js";
import { isSensitivePath, joinUri, reportedSegments, splitRelative } from "./fsguard.js";
import { requireRootIndex, rootIndexOf } from "./roots.js";
import { changedFiles, checkoutOf, diffAgainst, need, snapshot, untracked, userStaged, worktreeEntries, type Entry, type PlanFile, type PlanGroup, type Snapshot } from "./gitops.js";

/**
 * Agent-aware commit drafts. A draft is a read-only, short-lived, owner-bound proposal of WHICH changes belong to the
 * caller; it never stages or commits anything. Turning it into commits goes through `git_commit_plan` (`draftId`) and the
 * ordinary `git_commit_apply`, which asks the user every time and re-checks the repository.
 */

export type Attribution = "own" | "other" | "review" | "unattributed";

interface DraftHunk {
  id: string;
  header: string;
  added: number;
  removed: number;
  attribution: Attribution;
  /** Why the hunk is not (pre)selected, or why it needs review. */
  reason?: string | undefined;
  selected: boolean;
}

interface DraftFile {
  path: string;
  status: string;
  /** The file is untracked: it can only be taken whole. */
  whole: boolean;
  attribution: Attribution;
  dirty: boolean;
  staged: boolean;
  /** Nothing of this file can be committed through a draft (credential, binary, unsaved buffer, staged by the user). */
  blocked?: string | undefined;
  reason?: string | undefined;
  hunks: DraftHunk[];
  selected: boolean;
}

interface Draft {
  id: string;
  caller: string;
  agent: { agentId: string; attempt: number | null } | null;
  generation: number;
  /** URI of the drafted folder and the git directory of its checkout: both must still hold when the draft is used. */
  rootUri: string;
  checkout: string;
  base: Snapshot;
  createdAt: number;
  files: DraftFile[];
  /** Changed files beyond `MAX_FILES`, which are not part of the draft. */
  filesOmitted: number;
  /** Working-tree entries, when the draft was made, of the files it can commit. */
  contents: Record<string, Entry>;
}

const TTL_MS = 15 * 60_000;
const MAX_DRAFTS = 10;
const MAX_FILES = 300;
const MAX_HUNKS_SHOWN = 200;
const UNADDRESSABLE = "its name cannot be given to the tools; commit it yourself";

export class GitDraftStore {
  private readonly items = new Map<string, Draft>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  create(env: ExecutionEnvelope, d: Omit<Draft, "id" | "caller" | "agent" | "generation" | "createdAt">): Draft {
    this.prune();
    while (this.items.size >= MAX_DRAFTS) {
      const victim = victimFor(this.items.values(), { caller: env.callerId, agentId: env.agentId }, (d) => ({ caller: d.caller, agentId: d.agent?.agentId }));
      this.items.delete((victim as Draft).id);
    }
    const draft: Draft = { ...d, id: `draft-${this.now().toString(36)}-${(++this.seq).toString(36)}`, caller: env.callerId, agent: env.agentId !== undefined ? { agentId: env.agentId, attempt: env.attemptGeneration ?? null } : null, generation: env.activationGeneration, createdAt: this.now() };
    this.items.set(draft.id, draft);
    return draft;
  }

  clock(): number {
    return this.now();
  }

  /** The draft of this caller (and attempt) in this activation; every other case answers the same way. */
  get(env: ExecutionEnvelope, id: string): Draft {
    this.prune();
    const d = this.items.get(id);
    const sameAgent = d !== undefined && (d.agent === null ? env.agentId === undefined : d.agent.agentId === env.agentId && d.agent.attempt === (env.attemptGeneration ?? null));
    if (!d || d.caller !== env.callerId || d.generation !== env.activationGeneration || !sameAgent) throw new ProtocolError("InvalidRequest", "no such draft (it may have expired, or belong to another caller, agent attempt or workspace activation)");
    return d;
  }

  discard(id: string): void {
    this.items.delete(id);
  }

  /** What the user may see of every caller's drafts: counts and states, never content. */
  overview(roots: readonly WorkspaceRoot[]): { id: string; caller: string; agent: Draft["agent"]; root: number; expiresInMs: number; files: number; selectedFiles: number; own: number; other: number; review: number; unattributed: number }[] {
    this.prune();
    const count = (d: Draft, a: Attribution): number => d.files.reduce((n, f) => n + f.hunks.filter((h) => h.attribution === a).length + (f.whole && f.attribution === a ? 1 : 0), 0);
    // A draft of a folder that is no longer open cannot be used and is not listed.
    return [...this.items.values()].flatMap((d) => {
      const root = rootIndexOf(roots, d.rootUri);
      return root === undefined ? [] : [{ id: d.id, caller: d.caller, agent: d.agent, root, expiresInMs: Math.max(0, d.createdAt + TTL_MS - this.now()), files: d.files.length, selectedFiles: d.files.filter((f) => f.selected).length, own: count(d, "own"), other: count(d, "other"), review: count(d, "review"), unattributed: count(d, "unattributed") }];
    });
  }

  clear(): void {
    this.items.clear();
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const [id, d] of this.items) if (d.createdAt < cutoff) this.items.delete(id);
  }
}

/** New-file line numbers of the added lines of every hunk of every file of a unified diff, in order. */
export function addedLinesByHunk(diff: string): Map<string, number[][]> {
  return new Map(readDiff(diff).map((f) => [f.path, f.hunks.map((h) => [...h.keys()])]));
}

/**
 * Who wrote the lines `lines` (1-based) of a file, from the requester's point of view. `own` needs every line to be a verified
 * edit of exactly this caller (and, when the call belongs to a subagent run, exactly this run); anything that mixes authors,
 * involves another attempt of the same caller or has a line with no known author is not silently decided.
 */
export function classify(owners: number[], lines: number[], who: (i: number) => Owner | undefined, me: Owner, touch?: { foreignDeletion: boolean }): { attribution: Attribution; reason?: string } {
  if (lines.length === 0) return { attribution: "unattributed", reason: "removal-only" };
  let own = 0;
  let foreign = 0;
  let unknown = 0;
  let sibling = 0;
  for (const ln of lines) {
    const o = who(owners[ln - 1] ?? 0);
    if (o === undefined) unknown++;
    else if (o.caller !== me.caller) foreign++;
    else if (o.agentId === me.agentId && o.attempt === me.attempt) own++;
    else sibling++;
  }
  if (own === lines.length) {
    // The hunk's neighbourhood holds a deletion made by someone else: a deletion leaves no line to carry an author.
    if (touch?.foreignDeletion === true) return { attribution: "review", reason: "dependent-edit" };
    return { attribution: "own" };
  }
  if (foreign === lines.length) return { attribution: "other", reason: "another-caller" };
  if (unknown === lines.length) return { attribution: "unattributed", reason: "no-verified-record" };
  if (sibling > 0 && own === 0 && foreign === 0 && unknown === 0) return { attribution: "review", reason: "other-attempt" };
  return { attribution: "review", reason: "mixed-authors" };
}

const decode = (b: Uint8Array): string | undefined => (b.subarray(0, 8000).includes(0) ? undefined : new TextDecoder().decode(b));

async function diskAndDirty(c: ToolCtx, uri: string): Promise<{ text: string | undefined; dirty: boolean }> {
  const open = c.files.openDocument(uri);
  const text = await c.files.readDisk(uri).then(decode, () => undefined);
  return { text, dirty: open?.dirty === true };
}

const projectHunk = (h: DraftHunk): Record<string, unknown> => ({ id: h.id, header: h.header, added: h.added, removed: h.removed, attribution: h.attribution, selected: h.selected, ...(h.reason ? { reason: h.reason } : {}) });

function project(d: Draft, now: number, stale: string | undefined): ToolResult {
  const files = d.files.map((f) => ({
    path: f.path, status: f.status, attribution: f.attribution, selected: f.selected, dirty: f.dirty, userStaged: f.staged, whole: f.whole,
    ...(f.blocked ? { blocked: f.blocked } : {}), ...(f.reason ? { reason: f.reason } : {}),
    hunks: f.hunks.slice(0, MAX_HUNKS_SHOWN).map(projectHunk), ...(f.hunks.length > MAX_HUNKS_SHOWN ? { hunksOmitted: f.hunks.length - MAX_HUNKS_SHOWN } : {}),
  }));
  const selected = d.files.filter((f) => f.selected);
  const count = (a: Attribution): number => d.files.reduce((n, f) => n + f.hunks.filter((h) => h.attribution === a).length + (f.whole && f.attribution === a ? 1 : 0), 0);
  const structured = {
    draftId: d.id, expiresInMs: Math.max(0, d.createdAt + TTL_MS - now), base: d.base, agent: d.agent, stale: stale !== undefined, ...(stale ? { staleReason: stale } : {}),
    summary: { files: files.length, selectedFiles: selected.length, own: count("own"), other: count("other"), review: count("review"), unattributed: count("unattributed") },
    filesOmitted: d.filesOmitted, files, next: "git_commit_plan with draftId and a Conventional Commit message, then git_commit_apply (the user approves)",
  };
  const text = `Draft ${d.id}: ${selected.length} of ${files.length} changed file(s) selected (only changes CodeMCP verifiably made for this caller are preselected). Nothing was staged or committed.${d.filesOmitted > 0 ? ` ${d.filesOmitted} more changed file(s) are not part of this draft (at most ${MAX_FILES} are); name paths to draft them.` : ""}${stale ? ` STALE: ${stale}` : ""}`;
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** Why a draft can no longer be used, or undefined when the repository and the selected files are exactly as they were. */
async function staleness(c: ToolCtx, d: Draft): Promise<string | undefined> {
  const idx = rootIndexOf(c.roots, d.rootUri);
  if (idx === undefined) return "the workspace folder of the draft is no longer open";
  const cwd = rootFsPath(c.roots, idx);
  const checkout = await checkoutOf(c, cwd).catch(() => undefined);
  if (checkout !== undefined && checkout !== d.checkout) return "the folder now holds a different Git checkout";
  const now = await snapshot(c, cwd).catch(() => undefined);
  if (now === undefined) return "the repository cannot be read";
  if (now.head !== d.base.head) return "HEAD changed";
  if (now.branch !== d.base.branch) return "the branch changed";
  if (now.indexDigest !== d.base.indexDigest) return "the index changed";
  if (now.inProgress) return `a ${now.inProgress} is in progress`;
  const paths = Object.keys(d.contents);
  if (paths.length > 0) {
    const cur = await worktreeEntries(c, cwd, paths, now.head);
    for (const p of paths) {
      const a = d.contents[p] ?? null;
      const b = cur.get(p) ?? null;
      if (!(a === b || (a !== null && b !== null && a.mode === b.mode && a.oid === b.oid))) return `${p} changed since the draft was made`;
    }
  }
  for (const f of d.files) {
    if (!f.selected) continue;
    if (c.files.openDocument(joinUri(d.rootUri, splitRelative(f.path)))?.dirty) return `${f.path} has unsaved changes in the editor; save it and make a new draft`;
  }
  return undefined;
}

async function build(c: ToolCtx, env: ExecutionEnvelope, a: Record<string, unknown>): Promise<ToolResult> {
  const vcs = need(c);
  const root = typeof a["root"] === "number" ? a["root"] : 0;
  const cwd = rootFsPath(c.roots, root);
  const rootUri = c.roots[root]!.uri;
  const checkout = await checkoutOf(c, cwd);
  const filter = Array.isArray(a["paths"]) ? (a["paths"] as unknown[]).filter((x): x is string => typeof x === "string").map((p) => splitRelative(p).join("/")) : [];
  const base = await snapshot(c, cwd);
  if (base.inProgress) throw new ProtocolError("Conflict", `a ${base.inProgress} is in progress; finish or abort it first`);
  const diff = await diffAgainst(c, cwd, "head", filter, base.head);
  const parsed = changedFiles(vcs, diff);
  const added = addedLinesByHunk(diff.toString("utf8"));
  const staged = new Set(await userStaged(c, cwd));
  const fresh = (await untracked(c, cwd)).filter((p) => filter.length === 0 || filter.some((f) => p === f || p.startsWith(`${f}/`)));
  const me: Owner = { caller: env.callerId, ...(env.agentId !== undefined ? { agentId: env.agentId } : {}), ...(env.attemptGeneration !== undefined ? { attempt: env.attemptGeneration } : {}) };
  const who = (i: number): Owner | undefined => c.changes.ownerAt(i);
  const files: DraftFile[] = [];

  for (const f of parsed.slice(0, MAX_FILES)) {
    const segs = reportedSegments(f.path);
    if (segs === undefined) {
      files.push({ path: f.path, status: f.status, whole: false, attribution: "unattributed", dirty: false, staged: staged.has(f.path), blocked: UNADDRESSABLE, reason: UNADDRESSABLE, hunks: [], selected: false });
      continue;
    }
    const uri = joinUri(rootUri, segs);
    const sensitive = isSensitivePath(segs) ? "credential file" : vcs.forbiddenPath(f.path);
    const { text, dirty } = f.status === "deleted" ? { text: undefined, dirty: false } : await diskAndDirty(c, uri);
    const blocked = sensitive ? `${sensitive}: never committed by CodeMCP` : f.binary ? "binary file" : f.status === "deleted" ? "a deletion has no recorded author" : staged.has(f.path) ? "the user staged changes in this file" : dirty ? "unsaved changes in the editor; save the file first" : f.status === "renamed" || f.status === "copied" || f.status === "modeOnly" ? `${f.status} change` : undefined;
    const attr = text !== undefined ? c.changes.attribute(rootUri, f.path, text) : { owners: [] as number[], tracked: false, gaps: [] as number[] };
    const foreignGap = (g: number): boolean => {
      if (g === 0) return false;
      const o = who(g);
      return g < 0 || o === undefined || o.caller !== me.caller || o.agentId !== me.agentId || o.attempt !== me.attempt;
    };
    const lineSets = added.get(f.path) ?? [];
    const hunks: DraftHunk[] = f.hunks.map((h, i) => {
      // The new-file range of the hunk, context included, is where a neighbouring deletion would have been merged into it.
      const m = /\+(\d+)(?:,(\d+))?/.exec(h.header);
      const first = m ? Number(m[1]) - 1 : 0;
      const last = first + (m?.[2] !== undefined ? Number(m[2]) : 1);
      let foreignDeletion = false;
      for (let gi = Math.max(0, first); gi <= last && gi < attr.gaps.length; gi++) if (foreignGap(attr.gaps[gi]!)) foreignDeletion = true;
      const k = classify(attr.owners, lineSets[i] ?? [], who, me, { foreignDeletion });
      const reason = blocked ?? k.reason;
      return { id: h.id, header: h.header, added: h.added, removed: h.removed, attribution: k.attribution, reason, selected: blocked === undefined && k.attribution === "own" };
    });
    const kinds = new Set(hunks.map((h) => h.attribution));
    const attribution: Attribution = kinds.size === 1 ? [...kinds][0]! : kinds.size === 0 ? "unattributed" : "review";
    files.push({ path: f.path, status: f.status, whole: false, attribution, dirty, staged: staged.has(f.path), blocked, reason: blocked, hunks, selected: hunks.some((h) => h.selected) });
  }
  for (const p of fresh.slice(0, Math.max(0, MAX_FILES - files.length))) {
    const segs = reportedSegments(p);
    if (segs === undefined) {
      files.push({ path: p, status: "untracked", whole: true, attribution: "unattributed", dirty: false, staged: false, blocked: UNADDRESSABLE, reason: UNADDRESSABLE, hunks: [], selected: false });
      continue;
    }
    const uri = joinUri(rootUri, segs);
    const sensitive = isSensitivePath(segs) ? "credential file" : vcs.forbiddenPath(p);
    const { text, dirty } = await diskAndDirty(c, uri);
    const blocked = sensitive ? `${sensitive}: never committed by CodeMCP` : text === undefined ? "binary or unreadable file" : dirty ? "unsaved changes in the editor; save the file first" : undefined;
    const attr = text !== undefined ? c.changes.attribute(rootUri, p, text) : { owners: [] as number[], tracked: false, touchedBy: [0] };
    const lines = attr.owners.map((_, i) => i + 1);
    const k = text === undefined ? { attribution: "unattributed" as Attribution, reason: "unreadable" } : lines.length === 0 ? { attribution: "unattributed" as Attribution, reason: "empty-file" } : classify(attr.owners, lines, who, me);
    files.push({ path: p, status: "untracked", whole: true, attribution: k.attribution, dirty, staged: false, blocked, reason: blocked ?? k.reason, hunks: [], selected: blocked === undefined && k.attribution === "own" });
  }
  const draft = c.drafts.create(env, { rootUri, checkout, base, files, filesOmitted: parsed.length + fresh.length - files.length, contents: {} });
  draft.contents = await baselineContents(c, draft);
  return project(draft, c.drafts.clock(), undefined);
}

/**
 * The working-tree entry of every file the draft can commit as it was when the draft was made; the selection may change, this
 * baseline never does. A blocked file (a credential, for example) is never read.
 */
async function baselineContents(c: ToolCtx, d: Draft): Promise<Record<string, Entry>> {
  const paths = d.files.filter((f) => f.blocked === undefined).map((f) => f.path);
  if (paths.length === 0) return {};
  return Object.fromEntries(await worktreeEntries(c, rootFsPath(c.roots, requireRootIndex(c.roots, d.rootUri)), paths, d.base.head));
}

type PathSel = { path: string; hunks?: string[] };
function pathSels(v: unknown, name: string): PathSel[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 300) throw new ProtocolError("InvalidRequest", `${name} must be a list of at most 300 entries`);
  return v.map((x): PathSel => {
    if (typeof x !== "object" || x === null || !("path" in x) || typeof x.path !== "string") throw new ProtocolError("InvalidRequest", `${name} entries need a path`);
    const hunks = "hunks" in x && Array.isArray(x.hunks) && x.hunks.every((h: unknown) => typeof h === "string") ? (x.hunks as string[]) : undefined;
    if ("hunks" in x && x.hunks !== undefined && hunks === undefined) throw new ProtocolError("InvalidRequest", `${name}: hunks must be a list of hunk ids`);
    return { path: splitRelative(x.path).join("/"), ...(hunks ? { hunks } : {}) };
  });
}

/** `git_draft`: create, show, change the selection of, or discard a commit draft. Never stages or commits. */
export async function gitDraft(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const action = a["action"] === undefined ? "create" : a["action"];
  if (action === "create") return build(c, env, a);
  const id = typeof a["draftId"] === "string" ? a["draftId"] : "";
  const d = c.drafts.get(env, id);
  if (typeof a["root"] === "number" && c.roots[a["root"]]?.uri !== d.rootUri) throw new ProtocolError("InvalidRequest", "the draft belongs to another workspace root; omit root");
  if (action === "discard") {
    c.drafts.discard(d.id);
    return { content: [{ type: "text", text: `Discarded ${d.id}.` }], structuredContent: { draftId: d.id, discarded: true } };
  }
  if (action === "select") {
    // A selection is made against the baseline the draft recorded; a draft whose files moved on is never re-baselined.
    const why = await staleness(c, d);
    if (why !== undefined) return project(d, c.drafts.clock(), why);
    const accept = a["acceptUnverified"] === true;
    const include = a["include"] === undefined ? undefined : pathSels(a["include"], "include");
    const exclude = pathSels(a["exclude"], "exclude");
    const refused: { path: string; hunk?: string; code: string; message: string }[] = [];
    const want = new Map<string, Set<string> | "all">();
    for (const f of d.files) {
      if (include === undefined) {
        want.set(f.path, f.whole ? (f.selected ? "all" : new Set()) : new Set(f.hunks.filter((h) => h.selected).map((h) => h.id)));
      }
    }
    for (const s of include ?? []) {
      const f = d.files.find((x) => x.path === s.path);
      if (!f) { refused.push({ path: s.path, code: "unknown-path", message: "this path is not part of the draft" }); continue; }
      if (f.blocked) { refused.push({ path: s.path, code: "blocked", message: f.blocked }); continue; }
      const ids = f.whole ? [] : s.hunks ?? f.hunks.map((h) => h.id);
      if (f.whole && s.hunks) { refused.push({ path: s.path, code: "whole-file", message: "an untracked file is taken whole" }); continue; }
      const targets = f.whole ? [{ attribution: f.attribution, id: "" }] : ids.map((h) => f.hunks.find((x) => x.id === h) ?? { attribution: "unknown" as const, id: h });
      const ok: string[] = [];
      for (const t of targets) {
        if (t.attribution === "unknown") refused.push({ path: s.path, hunk: t.id, code: "unknown-hunk", message: "no such hunk in the draft" });
        else if (t.attribution === "other") refused.push({ path: s.path, ...(t.id ? { hunk: t.id } : {}), code: "foreign", message: "these lines were written for another caller" });
        else if (t.attribution !== "own" && !accept) refused.push({ path: s.path, ...(t.id ? { hunk: t.id } : {}), code: "unverified", message: `attribution is ${t.attribution}; set acceptUnverified to take it on your own responsibility` });
        else ok.push(t.id);
      }
      if (f.whole) { if (ok.length > 0) want.set(f.path, "all"); } else if (ok.length > 0) want.set(f.path, new Set([...(want.get(f.path) instanceof Set ? (want.get(f.path) as Set<string>) : []), ...ok]));
    }
    for (const s of exclude) {
      const w = want.get(s.path);
      if (w === undefined) continue;
      if (s.hunks === undefined || w === "all") want.delete(s.path);
      else for (const h of s.hunks) w.delete(h);
    }
    if (refused.length > 0) {
      return { content: [{ type: "text", text: `Selection refused for ${refused.length} item(s); the draft is unchanged.\n${refused.slice(0, 20).map((r) => `- ${r.path}${r.hunk ? `#${r.hunk}` : ""}: ${r.message}`).join("\n")}` }], structuredContent: { draftId: d.id, changed: false, refused: refused.slice(0, 50) } };
    }
    for (const f of d.files) {
      const w = want.get(f.path);
      if (f.whole) f.selected = w === "all";
      else for (const h of f.hunks) h.selected = w instanceof Set && w.has(h.id);
      if (!f.whole) f.selected = f.hunks.some((h) => h.selected);
    }
    // the baseline of the draft is deliberately left as it was
  }
  return project(d, c.drafts.clock(), await staleness(c, d));
}

/** The root a draft was made for: a plan made from it must be about that repository, never another root's. */
export function draftRoot(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): number {
  const d = c.drafts.get(env, String(a["draftId"]));
  const root = requireRootIndex(c.roots, d.rootUri);
  if (a["root"] !== undefined && a["root"] !== root) throw new ProtocolError("InvalidRequest", `the draft belongs to root ${root}, not root ${String(a["root"])}`);
  return root;
}

/** The commit groups of a draft for `git_commit_plan`: the selected hunks only, after every precondition is checked again. */
export async function draftGroups(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<PlanGroup[]> {
  const d = c.drafts.get(env, String(a["draftId"]));
  const message = typeof a["message"] === "string" ? a["message"].replace(/\r\n/g, "\n").trim() : "";
  if (message.length === 0) throw new ProtocolError("InvalidRequest", "a draft needs a commit message");
  const why = await staleness(c, d);
  if (why !== undefined) throw new ProtocolError("Conflict", `the draft is stale: ${why}. Make a new draft.`);
  const files: PlanFile[] = d.files.filter((f) => f.selected).map((f) => (f.whole ? { path: f.path } : { path: f.path, hunks: f.hunks.filter((h) => h.selected).map((h) => h.id) }));
  if (files.length === 0) throw new ProtocolError("InvalidRequest", "the draft has nothing selected; only changes CodeMCP verifiably made for you are preselected");
  const evidence = Array.isArray(a["evidence"]) ? (a["evidence"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  return [{ message, files, dependsOn: [], evidence }];
}
