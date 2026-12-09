import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { proposalFromEdits } from "./edit.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { HOOKED_BASE, runGitRaw, type GitRun } from "./git.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import type { NativeApi } from "./native.js";

type Args = Record<string, unknown>;
const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });
const num = (a: Args, k: string, d: number): number => (typeof a[k] === "number" ? (a[k] as number) : d);

/** Diff, planning and commit logic that lives in the native module (`crates/vcs`). */
export interface VcsApi {
  parseDiff(text: string): DiffFile[];
  selectPatch(diffText: string, path: string, ids: string[]): string;
  validateMessage(message: string, changed: string[]): Violation[];
  orderGroups(deps: number[][]): { order: number[] } | { violation: Violation };
  forbiddenPath(path: string): string | null;
}

export interface Violation {
  code: string;
  message: string;
}

export interface DiffHunk {
  id: string;
  header: string;
  added: number;
  removed: number;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "modified" | "added" | "deleted" | "renamed" | "copied" | "modeOnly";
  binary: boolean;
  modeChange: [string, string] | null;
  hunks: DiffHunk[];
}

function vcsError(e: unknown): ProtocolError {
  try {
    const j = JSON.parse((e as Error).message) as { code?: string; message?: string };
    if (j.code === "InvalidRequest") return new ProtocolError("InvalidRequest", j.message ?? "request refused");
  } catch { /* not ours */ }
  return new ProtocolError("Internal", "git analysis failed");
}

export function vcsOf(api: NativeApi | undefined): VcsApi | undefined {
  if (!api || typeof api.vcsParseDiff !== "function") return undefined;
  const call = <T>(f: () => string): T => {
    try {
      return JSON.parse(f()) as T;
    } catch (e) {
      throw vcsError(e);
    }
  };
  return {
    parseDiff: (t) => call<DiffFile[]>(() => api.vcsParseDiff(t)),
    selectPatch(d, p, ids) {
      try {
        return api.vcsSelectPatch(d, p, JSON.stringify(ids));
      } catch (e) {
        throw vcsError(e);
      }
    },
    validateMessage: (m, c) => call<Violation[]>(() => api.vcsValidateMessage(m, JSON.stringify(c))),
    orderGroups: (d) => call<{ order: number[] } | { violation: Violation }>(() => api.vcsOrderGroups(JSON.stringify(d))),
    forbiddenPath: (p) => api.vcsForbiddenPath(p),
  };
}

const need = (c: ToolCtx): VcsApi => {
  if (!c.vcs) throw new ProtocolError("UnsupportedCapability", "Git planning needs the native module, which is unavailable");
  return c.vcs;
};

// ---- repository state --------------------------------------------------------------------------------------------

export interface Snapshot {
  head: string | null;
  /** Current branch, or null when HEAD is detached. */
  branch: string | null;
  /** SHA-256 over `git ls-files -s -z`: changes whenever anything in the index changes. */
  indexDigest: string;
  /** merge, rebase, cherry-pick or revert in progress, if any. */
  inProgress: string | null;
}

const text = (r: GitRun): string => r.stdout.toString("utf8");

/** Runs git and refuses on a non-zero exit. */
async function git(c: ToolCtx, cwd: string, args: string[], o: Parameters<typeof runGitRaw>[3] = {}): Promise<GitRun> {
  const r = await runGitRaw(["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "diff.external=", "-c", "core.hooksPath=", "-c", "protocol.ext.allow=never", ...args], cwd, c.signal, o);
  if (r.code !== 0) throw new ProtocolError("InvalidRequest", `git ${args[0]} failed: ${r.stderr.split("\n")[0] ?? ""}`.slice(0, 300));
  return r;
}

async function snapshot(c: ToolCtx, cwd: string): Promise<Snapshot> {
  const head = await runGitRaw(["rev-parse", "--verify", "-q", "HEAD"], cwd, c.signal);
  const branch = await runGitRaw(["symbolic-ref", "-q", "--short", "HEAD"], cwd, c.signal);
  const index = await git(c, cwd, ["ls-files", "-s", "-z"]);
  const gitDir = text(await git(c, cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  const marker = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]].find(([f]) => existsSync(join(gitDir, f!)));
  return { head: head.code === 0 ? text(head).trim() : null, branch: branch.code === 0 ? text(branch).trim() : null, indexDigest: createHash("sha256").update(index.stdout).digest("hex"), inProgress: marker?.[1] ?? null };
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short"];
const MAX_DIFF = 2_000_000;

async function diffAgainst(c: ToolCtx, cwd: string, against: "head" | "index" | "staged", paths: string[], extraEnv?: Record<string, string>): Promise<string> {
  const base = against === "head" ? ["HEAD"] : against === "staged" ? ["--cached"] : [];
  const r = await git(c, cwd, [...DIFF, ...base, "--", ...paths], { maxBytes: MAX_DIFF, env: extraEnv });
  if (r.truncated) throw new ProtocolError("InvalidRequest", "the diff is larger than 2 MB; name paths to narrow it");
  return text(r);
}

const REV = /^[A-Za-z0-9._/~^@{}+-]{1,100}$/;

/** What a review looks at. */
export type DiffSource = { kind: "worktree"; against: "head" | "index" | "staged"; paths: string[] } | { kind: "commit"; rev: string } | { kind: "branch"; base: string };

/** The unified diff of a review source plus the repository snapshot it was taken from. */
export async function diffOf(c: ToolCtx, cwd: string, s: DiffSource): Promise<{ text: string; head: string | null; description: string }> {
  const snap = await snapshot(c, cwd);
  if (s.kind === "worktree") return { text: await diffAgainst(c, cwd, s.against, s.paths), head: snap.head, description: `working tree against ${s.against}` };
  const rev = s.kind === "commit" ? s.rev : s.base;
  if (!REV.test(rev) || rev.startsWith("-")) throw new ProtocolError("InvalidRequest", "the revision is not a plain revision");
  const args = s.kind === "commit" ? ["show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--patch", rev, "--"] : [...DIFF, `${rev}...HEAD`, "--"];
  const r = await git(c, cwd, args, { maxBytes: MAX_DIFF });
  if (r.truncated) throw new ProtocolError("InvalidRequest", "the diff is larger than 2 MB");
  return { text: text(r), head: snap.head, description: s.kind === "commit" ? `commit ${rev}` : `branch against ${rev}` };
}

async function userStaged(c: ToolCtx, cwd: string): Promise<string[]> {
  const r = await git(c, cwd, ["diff", "--cached", "--name-only", "-z", "--no-renames"]);
  return text(r).split("\0").filter(Boolean);
}

async function untracked(c: ToolCtx, cwd: string): Promise<string[]> {
  const r = await git(c, cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return text(r).split("\0").filter(Boolean);
}

function relPaths(a: Args): string[] {
  const p = a["paths"];
  if (p === undefined) return [];
  if (!Array.isArray(p) || p.some((x) => typeof x !== "string")) throw new ProtocolError("InvalidRequest", "paths must be a list of strings");
  return (p as string[]).map((x) => splitRelative(x).join("/"));
}

// ---- read tools --------------------------------------------------------------------------------------------------

/** `git_hunks`: changed files and their hunks with stable ids, plus what is untracked and what the user has staged. */
export async function gitHunks(a: Args, c: ToolCtx): Promise<ToolResult> {
  const vcs = need(c);
  const cwd = rootFsPath(c.roots, num(a, "root", 0));
  const against = a["against"] === "index" || a["against"] === "staged" ? (a["against"] as "index" | "staged") : "head";
  const files = vcs.parseDiff(await diffAgainst(c, cwd, against, relPaths(a)));
  const snap = await snapshot(c, cwd);
  const out = files.map((f) => ({ ...f, sensitive: isSensitivePath(splitRelative(f.path)) || vcs.forbiddenPath(f.path) !== null }));
  return result({ against, base: snap, files: out, untracked: (await untracked(c, cwd)).slice(0, 500), userStaged: await userStaged(c, cwd) }, `${out.length} changed file(s), ${out.reduce((n, f) => n + f.hunks.length, 0)} hunk(s) against ${against}.`);
}


/** `git_show`: one commit's metadata and bounded patch. */
export async function gitShow(a: Args, c: ToolCtx): Promise<ToolResult> {
  const cwd = rootFsPath(c.roots, num(a, "root", 0));
  const rev = typeof a["rev"] === "string" ? a["rev"] : "HEAD";
  if (!REV.test(rev) || rev.startsWith("-")) throw new ProtocolError("InvalidRequest", "rev is not a plain revision");
  const meta = text(await git(c, cwd, ["show", "-s", "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%B", "--no-color", rev, "--"])).split("\x1f");
  const max = Math.min(num(a, "maxBytes", 200_000), 1_000_000);
  const patch = await git(c, cwd, ["show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", "--patch", rev, "--"], { maxBytes: max });
  return { content: [{ type: "text", text: text(patch) }], structuredContent: { commit: meta[0]?.trim(), author: meta[1], email: meta[2], date: meta[3], parents: (meta[4] ?? "").split(" ").filter(Boolean), message: (meta[5] ?? "").trim(), truncated: patch.truncated } };
}

interface Region {
  startLine: number;
  endLine: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string[];
  base: string[] | null;
  theirs: string[];
}

/** Conflict regions of a file's text, with the marker lines' positions (1-based, inclusive). */
export function conflictRegions(content: string): Region[] {
  const lines = content.split("\n");
  const out: Region[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^<{7}(?: (.*))?$/.exec((lines[i] ?? "").replace(/\r$/, ""));
    if (!open) continue;
    let section: "ours" | "base" | "theirs" = "ours";
    const r: Region = { startLine: i + 1, endLine: i + 1, oursLabel: open[1] ?? "", theirsLabel: "", ours: [], base: null, theirs: [] };
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = (lines[j] ?? "").replace(/\r$/, "");
      if (/^\|{7}(?: .*)?$/.test(l) && section === "ours") { section = "base"; r.base = []; continue; }
      if (/^={7}$/.test(l) && section !== "theirs") { section = "theirs"; continue; }
      const close = /^>{7}(?: (.*))?$/.exec(l);
      if (close && section === "theirs") { r.theirsLabel = close[1] ?? ""; r.endLine = j + 1; break; }
      (section === "ours" ? r.ours : section === "base" ? r.base! : r.theirs).push(l);
    }
    if (r.endLine > r.startLine) {
      out.push(r);
      i = j;
    }
  }
  return out;
}

/** `git_conflicts`: files with unmerged entries, which sides exist and the conflict regions with all three texts. */
export async function gitConflicts(a: Args, c: ToolCtx): Promise<ToolResult> {
  const idx = num(a, "root", 0);
  const cwd = rootFsPath(c.roots, idx);
  const raw = text(await git(c, cwd, ["ls-files", "-u", "-z"]));
  const byPath = new Map<string, Set<number>>();
  for (const rec of raw.split("\0").filter(Boolean)) {
    const [meta, path] = rec.split("\t");
    const stage = Number((meta ?? "").split(" ")[2]);
    if (path === undefined || !Number.isInteger(stage)) continue;
    byPath.set(path, (byPath.get(path) ?? new Set()).add(stage));
  }
  const files: Record<string, unknown>[] = [];
  for (const [path, stages] of [...byPath].slice(0, 50)) {
    const sides = { base: stages.has(1), ours: stages.has(2), theirs: stages.has(3) };
    const kind = sides.ours && sides.theirs ? (sides.base ? "both modified" : "both added") : sides.ours ? "deleted by them" : "deleted by us";
    let regions: Region[] = [];
    let note: string | undefined;
    if (isSensitivePath(splitRelative(path))) note = "credential file: contents are not shown";
    else {
      try {
        const t = await resolveTarget(c.files, c.roots, path, idx, true);
        const open = c.files.openDocument(t.uri);
        const bytes = open ? undefined : await c.files.readDisk(t.uri);
        const content = open ? open.text : new TextDecoder().decode(bytes);
        regions = conflictRegions(content).slice(0, 100);
        if (regions.length === 0 && sides.ours && sides.theirs) note = "no conflict markers in the working file (binary, or already edited)";
      } catch {
        note = "the working file cannot be read";
      }
    }
    files.push({ path, kind, stages: sides, regionCount: regions.length, regions: regions.map((r, i) => ({ index: i + 1, ...r })), ...(note ? { note } : {}) });
  }
  return result({ count: byPath.size, files, truncated: byPath.size > 50 }, byPath.size === 0 ? "No conflicts." : `${byPath.size} conflicted file(s).`);
}

/** `git_resolve_preview`: one region resolved to ours, theirs, both or the base text, as an edit proposal (nothing changes). */
export async function gitResolvePreview(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const idx = num(a, "root", 0);
  const t = await resolveTarget(c.files, c.roots, typeof a["path"] === "string" ? a["path"] : "", idx, true);
  if (isSensitivePath(splitRelative(t.rel))) throw new ProtocolError("InvalidRequest", "credential files cannot be edited");
  const open = c.files.openDocument(t.uri);
  const content = open ? open.text : new TextDecoder().decode(await c.files.readDisk(t.uri));
  const regions = conflictRegions(content);
  const n = num(a, "region", 0);
  const r = regions[n - 1];
  if (!r) throw new ProtocolError("InvalidRequest", `the file has ${regions.length} conflict region(s); region must be between 1 and ${regions.length}`);
  const choice = a["choice"];
  const pick = choice === "ours" ? r.ours : choice === "theirs" ? r.theirs : choice === "both" ? [...r.ours, ...r.theirs] : choice === "base" ? r.base : undefined;
  if (pick === undefined || pick === null) throw new ProtocolError("InvalidRequest", choice === "base" ? "this region has no base text (the conflict was not produced with diff3 markers)" : "choice must be ours, theirs, both or base");
  // The region spans lines startLine..endLine; replace exactly those lines (and their terminators) with the chosen text.
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split("\n");
  const start = lines.slice(0, r.startLine - 1).reduce((s, l) => s + l.length + 1, 0);
  const regionText = lines.slice(r.startLine - 1, r.endLine).join("\n");
  const hasNewline = r.endLine < lines.length;
  const end = start + regionText.length + (hasNewline ? 1 : 0);
  const newText = pick.map((l) => l + eol).join("") + (hasNewline ? "" : "");
  return proposalFromEdits(c, env, "conflict", [{ uri: t.uri, edits: [{ start, end, newText: hasNewline ? newText : newText.replace(/\r?\n$/, "") }], expectedVersion: open?.version }]);
}

// ---- commit plans ------------------------------------------------------------------------------------------------

interface PlanFile {
  path: string;
  /** Hunk ids; absent means the whole file. */
  hunks?: string[];
}

interface PlanGroup {
  message: string;
  files: PlanFile[];
  dependsOn: number[];
  evidence: string[];
}

interface CommitPlan {
  id: string;
  digest: string;
  caller: string;
  generation: number;
  root: number;
  base: Snapshot;
  groups: PlanGroup[];
  order: number[];
  createdAt: number;
  includeStaged: boolean;
}

const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 20;
const MAX_GROUPS = 20;
const MAX_FILES_PER_GROUP = 200;

/** For the approval prompt: the groups of a stored plan (any caller: the user decides) and whether the repository moved since. */
export async function planDetail(c: ToolCtx, id: string): Promise<{ text: string; stale: boolean }> {
  const p = c.commitPlans.peek(id);
  if (!p) return { text: "This commit plan no longer exists (it expired or the workspace changed), so applying it will fail.", stale: true };
  const now = await snapshot(c, rootFsPath(c.roots, p.root)).catch(() => undefined);
  const stale = now === undefined || now.head !== p.base.head || now.branch !== p.base.branch || now.indexDigest !== p.base.indexDigest;
  const lines = p.order.map((n, i) => {
    const g = p.groups[n]!;
    return `${i + 1}. ${g.message}\n   ${g.files.map((f) => (f.hunks ? `${f.path} (${f.hunks.length} hunk(s))` : f.path)).join(", ")}${g.evidence.length > 0 ? `\n   evidence: ${g.evidence.join(", ")}` : ""}`;
  });
  return { text: `${stale ? "STALE: the repository changed since the plan; applying will be refused.\n" : ""}Branch ${p.base.branch ?? "(detached)"}; commits in order:\n${lines.join("\n")}\nYour own staged changes are not included${p.includeStaged ? " (except those the plan names)" : ""}. Hooks run. Nothing is pushed.`, stale };
}

/** Full text of a stored commit plan for resource reads. */
export function planText(store: CommitPlanStore, env: ExecutionEnvelope, id: string): { text: string; expiresInMs: number } {
  const p = store.get(env, id);
  const body = { planId: p.id, planDigest: p.digest, base: p.base, includeStaged: p.includeStaged, order: p.order, groups: p.groups };
  return { text: JSON.stringify(body, null, 2), expiresInMs: Math.max(0, p.createdAt + PLAN_TTL_MS - store.clock()) };
}

/** In-memory commit plans; bound to caller and activation and to the repository state they were built from. */
export class CommitPlanStore {
  private readonly items = new Map<string, CommitPlan>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  clock(): number {
    return this.now();
  }

  /** Any caller's plan, for the user-facing approval prompt; never used by tool calls. */
  peek(id: string): CommitPlan | undefined {
    this.prune();
    return this.items.get(id);
  }

  create(env: ExecutionEnvelope, plan: Omit<CommitPlan, "id" | "caller" | "generation" | "createdAt" | "digest">): CommitPlan {
    this.prune();
    while (this.items.size >= MAX_PLANS) this.items.delete(this.items.keys().next().value as string);
    const id = `plan-${this.now().toString(36)}-${(++this.seq).toString(36)}`;
    const digest = createHash("sha256").update(JSON.stringify([plan.base, plan.groups, plan.order])).digest("hex").slice(0, 16);
    const full: CommitPlan = { ...plan, id, digest, caller: env.callerId, generation: env.activationGeneration, createdAt: this.now() };
    this.items.set(id, full);
    return full;
  }

  get(env: ExecutionEnvelope, id: string): CommitPlan {
    this.prune();
    const p = this.items.get(id);
    if (!p || p.caller !== env.callerId || p.generation !== env.activationGeneration) throw new ProtocolError("InvalidRequest", "no such commit plan (it may have expired, or belong to another caller or workspace activation)");
    return p;
  }

  discard(id: string): void {
    this.items.delete(id);
  }

  clear(): void {
    this.items.clear();
  }

  private prune(): void {
    const cutoff = this.now() - PLAN_TTL_MS;
    for (const [id, p] of this.items) if (p.createdAt < cutoff) this.items.delete(id);
  }
}

function parseGroups(a: Args): PlanGroup[] {
  const raw = a["groups"];
  if (!Array.isArray(raw) || raw.length === 0) throw new ProtocolError("InvalidRequest", "groups must be a non-empty list");
  if (raw.length > MAX_GROUPS) throw new ProtocolError("InvalidRequest", `at most ${MAX_GROUPS} groups`);
  return raw.map((g: unknown, i): PlanGroup => {
    if (typeof g !== "object" || g === null || !("message" in g) || !("files" in g) || typeof g.message !== "string" || !Array.isArray(g.files)) throw new ProtocolError("InvalidRequest", `group ${i + 1} needs a message and files`);
    if (g.files.length === 0 || g.files.length > MAX_FILES_PER_GROUP) throw new ProtocolError("InvalidRequest", `group ${i + 1} needs between 1 and ${MAX_FILES_PER_GROUP} files`);
    const files = g.files.map((f: unknown): PlanFile => {
      if (typeof f !== "object" || f === null || !("path" in f) || typeof f.path !== "string") throw new ProtocolError("InvalidRequest", `group ${i + 1} has a file without a path`);
      const hunks = "hunks" in f && Array.isArray(f.hunks) && f.hunks.every((h: unknown) => typeof h === "string") ? (f.hunks as string[]) : undefined;
      if ("hunks" in f && f.hunks !== undefined && hunks === undefined) throw new ProtocolError("InvalidRequest", `group ${i + 1}: hunks must be a list of hunk ids`);
      return { path: splitRelative(f.path).join("/"), ...(hunks ? { hunks } : {}) };
    });
    const dependsOn = "dependsOn" in g && Array.isArray(g.dependsOn) ? g.dependsOn.filter((x: unknown): x is number => Number.isInteger(x)).map((x: number) => x - 1) : [];
    const evidence = "evidence" in g && Array.isArray(g.evidence) ? g.evidence.filter((x: unknown): x is string => typeof x === "string") : [];
    return { message: g.message.replace(/\r\n/g, "\n").trim(), files, dependsOn, evidence };
  });
}

/**
 * `git_commit_plan`: checks a proposed set of commits against the real repository and returns a plan id when every
 * check passes (and the violations when not). Nothing is staged or committed.
 */
export async function gitCommitPlan(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const vcs = need(c);
  const idx = num(a, "root", 0);
  const cwd = rootFsPath(c.roots, idx);
  const groups = parseGroups(a);
  const includeStaged = a["includeStaged"] === true;
  const snap = await snapshot(c, cwd);
  const problems: { group: number | null; path?: string; code: string; message: string }[] = [];
  const problem = (group: number | null, code: string, message: string, path?: string): void => void problems.push({ group, code, message, ...(path ? { path } : {}) });
  if (snap.inProgress) problem(null, "in-progress", `a ${snap.inProgress} is in progress; finish or abort it first`);
  if (snap.branch === null) problem(null, "detached-head", "HEAD is detached; check out a branch before committing");
  if (snap.head === null) problem(null, "no-head", "the repository has no commit yet");

  const files = vcs.parseDiff(await diffAgainst(c, cwd, "head", []));
  const byPath = new Map(files.map((f) => [f.path, f]));
  const fresh = new Set(await untracked(c, cwd));
  const staged = new Set(await userStaged(c, cwd));
  const claimed = new Map<string, number>();
  const hunkOwner = new Map<string, number>();

  groups.forEach((g, gi) => {
    const changedPaths: string[] = [];
    for (const f of g.files) {
      const sensitive = isSensitivePath(splitRelative(f.path)) ? "a credential file" : vcs.forbiddenPath(f.path);
      if (sensitive) { problem(gi + 1, "forbidden-path", `${f.path} is ${sensitive} and is never committed by CodeMCP`, f.path); continue; }
      const d = byPath.get(f.path);
      const isNew = fresh.has(f.path);
      if (!d && !isNew) { problem(gi + 1, "unchanged", `${f.path} has no uncommitted change`, f.path); continue; }
      if (d?.binary && f.hunks) problem(gi + 1, "binary-hunks", `${f.path} is binary; commit it as a whole file`, f.path);
      if (isNew && f.hunks) problem(gi + 1, "new-file-hunks", `${f.path} is untracked; commit it as a whole file`, f.path);
      if (staged.has(f.path) && !includeStaged) problem(gi + 1, "prestaged", `${f.path} has changes the user staged; they would be committed or reshuffled. Set includeStaged to allow it`, f.path);
      if (f.hunks) {
        for (const h of f.hunks) {
          if (!d?.hunks.some((x) => x.id === h)) problem(gi + 1, "unknown-hunk", `hunk ${h} is not in the current diff of ${f.path}`, f.path);
          const key = `${f.path}#${h}`;
          const prev = hunkOwner.get(key);
          if (prev !== undefined && prev !== gi) problem(gi + 1, "duplicate-hunk", `hunk ${h} of ${f.path} is already in group ${prev + 1}`, f.path);
          hunkOwner.set(key, gi);
        }
      } else {
        const prev = claimed.get(f.path);
        if (prev !== undefined && prev !== gi) problem(gi + 1, "duplicate-file", `${f.path} is already committed whole by group ${prev + 1}`, f.path);
        claimed.set(f.path, gi);
      }
      changedPaths.push(f.path);
    }
    for (const v of vcs.validateMessage(g.message, changedPaths)) problem(gi + 1, v.code, v.message);
  });
  // a file taken whole by one group cannot also have hunks in another
  for (const [key, gi] of hunkOwner) {
    const path = key.slice(0, key.lastIndexOf("#"));
    const whole = claimed.get(path);
    if (whole !== undefined && whole !== gi) problem(gi + 1, "duplicate-file", `${path} is committed whole by group ${whole + 1}`, path);
  }
  const ordered = vcs.orderGroups(groups.map((g) => g.dependsOn));
  if ("violation" in ordered) problem(null, ordered.violation.code, ordered.violation.message);

  // test evidence must be the caller's own finished, passing runs
  groups.forEach((g, gi) => {
    for (const rid of g.evidence) {
      const rec = (() => { try { return c.processes.get(env, rid); } catch { return undefined; } })();
      if (!rec || rec.kind !== "test") problem(gi + 1, "evidence", `${rid} is not one of your test runs`);
    }
  });

  if (problems.length > 0 || !("order" in ordered)) {
    return result({ valid: false, problems, base: snap }, `The plan has ${problems.length} problem(s); fix them and plan again.\n${problems.slice(0, 20).map((p) => `- ${p.group ? `group ${p.group}: ` : ""}${p.message}`).join("\n")}`);
  }
  const plan = c.commitPlans.create(env, { root: idx, base: snap, groups, order: ordered.order, includeStaged });
  return result({ valid: true, planId: plan.id, planDigest: plan.digest, order: ordered.order.map((i) => i + 1), groups: groups.map((g, i) => ({ index: i + 1, message: g.message.split("\n")[0], files: g.files.length, dependsOn: g.dependsOn.map((x) => x + 1), evidence: g.evidence })), base: snap, expiresInMs: PLAN_TTL_MS, apply: "git_commit_apply" }, `Plan ${plan.id} (${groups.length} commit(s)) is valid. Nothing was staged or committed; apply it with git_commit_apply.`);
}

// ---- applying -----------------------------------------------------------------------------------------------------

const fail = (msg: string): ProtocolError => new ProtocolError("Conflict", msg);

async function withAltIndex<T>(c: ToolCtx, cwd: string, f: (alt: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "codemcp-index-"));
  const alt = join(dir, "index");
  try {
    // The alternate index starts from HEAD, not from the user's index: their staged work can never join the commit.
    await git(c, cwd, ["read-tree", "HEAD"], { env: { GIT_INDEX_FILE: alt } });
    return await f(alt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function stageGroup(c: ToolCtx, vcs: VcsApi, cwd: string, alt: string, g: PlanGroup): Promise<string[]> {
  const env = { GIT_INDEX_FILE: alt };
  const paths = g.files.map((f) => f.path);
  const diffText = await diffAgainst(c, cwd, "head", paths);
  const touched: string[] = [];
  for (const f of g.files) {
    if (f.hunks) {
      let patch: string;
      try {
        patch = vcs.selectPatch(diffText, f.path, f.hunks);
      } catch {
        throw fail(`${f.path} changed since the plan was made: a planned hunk is no longer in its diff`);
      }
      const r = await runGitRaw(["--no-pager", "-c", "core.fsmonitor=false", "apply", "--cached", "--recount", "--whitespace=nowarn", "-"], cwd, c.signal, { env, stdin: patch });
      if (r.code !== 0) throw fail(`the hunks of ${f.path} no longer apply: ${r.stderr.split("\n")[0] ?? ""}`.slice(0, 300));
    } else {
      const r = await runGitRaw(["--no-pager", "-c", "core.fsmonitor=false", "add", "--force", "--", f.path], cwd, c.signal, { env });
      if (r.code !== 0) throw fail(`${f.path} could not be staged: ${r.stderr.split("\n")[0] ?? ""}`.slice(0, 300));
    }
    touched.push(f.path);
  }
  return touched;
}

/**
 * `git_commit_apply`: creates the planned commits from an alternate index that starts at HEAD, so what the user staged
 * never enters a commit and their index is left as it was. Preconditions are checked again immediately before each
 * effect; any mismatch stops the run, and a run that stops after some commits reports exactly which exist.
 */
export async function gitCommitApply(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const vcs = need(c);
  const plan = c.commitPlans.get(env, typeof a["planId"] === "string" ? a["planId"] : "");
  if (typeof a["planDigest"] === "string" && a["planDigest"] !== plan.digest) throw fail("planDigest does not match this plan");
  const cwd = rootFsPath(c.roots, plan.root);
  const before = await snapshot(c, cwd);
  if (before.head !== plan.base.head || before.branch !== plan.base.branch || before.indexDigest !== plan.base.indexDigest) {
    c.commitPlans.discard(plan.id);
    throw fail("the repository changed since the plan was made (HEAD, branch or the index differ); nothing was committed. Plan again.");
  }
  if (before.inProgress) throw fail(`a ${before.inProgress} is in progress; nothing was committed`);
  if (before.branch === null) throw fail("HEAD is detached; nothing was committed");

  const created: { group: number; commit: string; paths: string[]; verified: boolean }[] = [];
  let head = before.head;
  let userIndexOnly = await userStaged(c, cwd);
  for (const gi of plan.order) {
    const g = plan.groups[gi]!;
    const step = `commit ${created.length + 1} of ${plan.order.length} (group ${gi + 1})`;
    const stop = (e: unknown): never => {
      c.commitPlans.discard(plan.id);
      const done = created.map((x) => `${x.commit.slice(0, 10)} (group ${x.group})`).join(", ") || "none";
      if (e instanceof ProtocolError && created.length === 0) throw e;
      const why = e instanceof ProtocolError ? e.message : "an unexpected failure";
      throw new ProtocolError("Conflict", `${step} failed: ${why}. Commits created before the failure: ${done}. Nothing was amended, reset or retried; inspect the repository.`);
    };
    try {
      const now = await snapshot(c, cwd);
      if (now.head !== head || now.branch !== before.branch) throw fail("HEAD moved while the plan was being applied");
      if (created.length === 0 && now.indexDigest !== plan.base.indexDigest) throw fail("the index changed while the plan was being applied");
      const staged = await withAltIndex(c, cwd, async (alt) => {
        const touched = await stageGroup(c, vcs, cwd, alt, g);
        // exactly the group's paths differ from HEAD in the alternate index
        const diff = text(await git(c, cwd, ["diff", "--cached", "--name-only", "-z", "--no-renames"], { env: { GIT_INDEX_FILE: alt } })).split("\0").filter(Boolean).sort();
        const expected = [...new Set(touched)].sort();
        if (diff.length === 0) throw fail("the group stages no change (it may already be committed)");
        if (diff.some((p) => !expected.includes(p))) throw fail("the staged set contains paths outside the group");
        const msg = vcs.validateMessage(g.message, diff);
        if (msg.length > 0) throw fail(`the message no longer fits the staged change: ${msg[0]!.message}`);
        const commit = await runGitRaw([...HOOKED_BASE, "commit", "-q", "-F", "-", "--allow-empty-message"], cwd, c.signal, { env: { GIT_INDEX_FILE: alt }, stdin: g.message + "\n", timeoutMs: 180_000 });
        if (commit.code !== 0) throw fail(`git commit refused: ${(commit.stderr.split("\n").find((l) => l.trim() !== "") ?? "no reason given").trim()}`.slice(0, 300));
        return diff;
      });
      // verify what was created
      const newHead = text(await git(c, cwd, ["rev-parse", "HEAD"])).trim();
      const parents = text(await git(c, cwd, ["rev-list", "--parents", "-n", "1", newHead])).trim().split(" ").slice(1);
      const changed = text(await git(c, cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", newHead])).split("\0").filter(Boolean).sort();
      const verified = parents.length === 1 && parents[0] === head && changed.join("\0") === [...staged].sort().join("\0");
      if (!verified) throw new ProtocolError("Conflict", `the commit ${newHead.slice(0, 10)} was created but does not match the plan (a hook may have changed it); inspect it`);
      // bring the user's index in line with the new HEAD for the committed paths only (they were not staged by the user)
      const own = staged.filter((p) => !userIndexOnly.includes(p));
      if (own.length > 0) await git(c, cwd, ["reset", "-q", "--", ...own]);
      created.push({ group: gi + 1, commit: newHead, paths: staged, verified });
      head = newHead;
      userIndexOnly = userIndexOnly.filter((p) => !staged.includes(p));
    } catch (e) {
      stop(e);
    }
  }
  const after = await snapshot(c, cwd);
  // the user's own staged entries must be exactly what they were
  const stagedAfter = await userStaged(c, cwd);
  const preserved = userIndexOnly.every((p) => stagedAfter.includes(p));
  c.commitPlans.discard(plan.id);
  return result(
    {
      applied: true,
      commits: created.map((x) => ({ ...x, subject: plan.groups[x.group - 1]!.message.split("\n")[0], independentlyTested: false, evidence: plan.groups[x.group - 1]!.evidence.map((rid) => { try { const r = c.processes.get(env, rid); return { runId: rid, state: r.state, exitCode: r.exitCode }; } catch { return { runId: rid, state: "unknown" }; } }) })),
      head: after.head,
      branch: after.branch,
      userStagedPreserved: preserved,
      remainingUncommitted: (await untracked(c, cwd)).length + (await userStaged(c, cwd)).length,
    },
    `Created ${created.length} commit(s) on ${String(after.branch)}: ${created.map((x) => x.commit.slice(0, 10)).join(", ")}. Nothing was pushed.`,
  );
}
