import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { proposalFromEdits } from "./edit.js";
import { victimFor } from "./evict.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { DIFF_NAMES, DIFF_TEXT, digestGit, excluding, gitArgs, NOT_FETCHED, runGitRaw, type GitRun } from "./git.js";
import { isSensitivePath, joinUri, reportedSegments, splitRelative } from "./fsguard.js";
import { maskSecrets, secretValues, StreamMasker } from "./redact.js";
import { relativeToRoot, requireRootIndex, rootIndexOf } from "./roots.js";
import type { NativeApi } from "./native.js";
import { draftGroups, draftRoot } from "./drafts.js";

type Args = Record<string, unknown>;
const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });
const num = (a: Args, k: string, d: number): number => (typeof a[k] === "number" ? (a[k] as number) : d);

/** Diff, planning and commit logic that lives in the native module (`crates/vcs`). */
export interface VcsApi {
  parseDiff(diff: Buffer): DiffFile[];
  /** The content of one file of `diff` with only the named hunks applied to `base`, the content the diff was made from. */
  applyHunks(diff: Buffer, path: string, ids: string[], base: Buffer): Buffer;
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
  /** Byte range of the file in the diff. */
  start: number;
  end: number;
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
    applyHunks(d, p, ids, base) {
      try {
        return api.vcsApplyHunks(d, p, JSON.stringify(ids), base);
      } catch (e) {
        throw vcsError(e);
      }
    },
    validateMessage: (m, c) => call<Violation[]>(() => api.vcsValidateMessage(m, JSON.stringify(c))),
    orderGroups: (d) => call<{ order: number[] } | { violation: Violation }>(() => api.vcsOrderGroups(JSON.stringify(d))),
    forbiddenPath: (p) => api.vcsForbiddenPath(p),
  };
}

export const need = (c: ToolCtx): VcsApi => {
  if (!c.vcs) throw new ProtocolError("UnsupportedCapability", "Git planning needs the native module, which is unavailable");
  return c.vcs;
};

// ---- repository state --------------------------------------------------------------------------------------------

export interface Snapshot {
  head: string | null;
  /** Current branch, or null when HEAD is detached. */
  branch: string | null;
  /** SHA-256 over the listing of the whole index: changes whenever anything in the index changes. */
  indexDigest: string;
  /** merge, rebase, cherry-pick or revert in progress, if any. */
  inProgress: string | null;
}

const text = (r: GitRun): string => r.stdout.toString("utf8");

/** Runs git and refuses on a non-zero exit. */
async function git(c: ToolCtx, cwd: string, args: string[], o: Parameters<typeof runGitRaw>[3] = {}): Promise<GitRun> {
  const r = await runGitRaw(args, cwd, c.signal, o);
  if (r.code !== 0 && /lazy fetching disabled/i.test(r.stderr)) throw new ProtocolError("InvalidRequest", NOT_FETCHED);
  if (r.code !== 0) throw new ProtocolError("InvalidRequest", `git ${args[0]} failed: ${r.stderr.split("\n")[0] ?? ""}`.slice(0, 300));
  return r;
}

/** Where a folder sits in its repository. */
interface Place {
  gitDir: string;
  /** The folder's path from the top of the repository, ending in `/`; empty at the top. The tools name files relative to the folder, trees and `--index-info` relative to the top. */
  prefix: string;
  /** The way from the folder up to the top; empty at the top. */
  up: string;
  /** The repository's object database. */
  objects: string;
}

const places = new Map<string, Place>();

/** The place of `cwd` (cached: it does not move while a workspace is active). */
async function placeOf(c: ToolCtx, cwd: string): Promise<Place> {
  let p = places.get(cwd);
  if (p === undefined) {
    const [gitDir = "", prefix = "", up = "", objects = ""] = text(await git(c, cwd, ["rev-parse", "--absolute-git-dir", "--show-prefix", "--show-cdup", "--git-path", "objects"])).split("\n");
    p = { gitDir, prefix, up, objects: resolve(cwd, objects) };
    places.set(cwd, p);
  }
  return p;
}

/**
 * The git directory of `cwd` as it is now: what a draft or plan records and compares, so that a clone or a linked worktree
 * that has taken the folder's place is never mistaken for the checkout the record was made from.
 */
export async function checkoutOf(c: ToolCtx, cwd: string): Promise<string> {
  places.delete(cwd);
  return (await placeOf(c, cwd)).gitDir;
}

/** The branch HEAD points at, read from the HEAD file (no process); null when detached or unreadable. */
function branchOf(gitDir: string): string | null {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return null;
    const ref = head.slice(5);
    return ref.startsWith("refs/heads/") ? ref.slice(11) : ref.replace(/^refs\//, "");
  } catch {
    return null;
  }
}

/** Digest of the user's index alone (one process): what refreshing it has to compare. */
const indexDigestOf = (c: ToolCtx, cwd: string): Promise<string> => digestGit(["ls-files", "-s", "-z", "--full-name", "--", ":/"], cwd, c.signal);

export async function snapshot(c: ToolCtx, cwd: string): Promise<Snapshot> {
  const { gitDir } = await placeOf(c, cwd);
  const [head, indexDigest] = await Promise.all([runGitRaw(["rev-parse", "--verify", "-q", "HEAD"], cwd, c.signal), indexDigestOf(c, cwd)]);
  const marker = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]].find(([f]) => existsSync(join(gitDir, f!)));
  return { head: head.code === 0 ? text(head).trim() : null, branch: branchOf(gitDir), indexDigest, inProgress: marker?.[1] ?? null };
}

const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const DIFF = ["diff", ...DIFF_TEXT, "--no-renames"];
export const MAX_DIFF = 2_000_000;

/** The id of the tree without files, in the repository's hash. */
const emptyTree = async (c: ToolCtx, cwd: string): Promise<string> => text(await git(c, cwd, ["hash-object", "-t", "tree", "--stdin"], { stdin: "" })).trim();

/**
 * The diff of the folder as Git printed it: its bytes are the change, so it is only decoded to be shown. `head` is the commit
 * HEAD names; before the first commit everything Git tracks is new.
 */
export async function diffAgainst(c: ToolCtx, cwd: string, against: "head" | "index" | "staged", paths: string[], head: string | null): Promise<Buffer> {
  const base = against === "head" ? [head ?? (await emptyTree(c, cwd))] : against === "staged" ? ["--cached"] : [];
  const r = await git(c, cwd, [...DIFF, ...base, "--", ...paths], { maxBytes: MAX_DIFF, env: LITERAL, partial: true });
  if (r.truncated) throw new ProtocolError("InvalidRequest", "the diff is larger than 2 MB; name paths to narrow it");
  return r.stdout;
}

/** Whether a path is one CodeMCP neither commits nor shows the content of, however unusual its name is. */
const isSensitiveName = (name: string): boolean => isSensitivePath(name.split("/"));

/**
 * The files of a diff for a caller. A hunk header repeats a line of the file after its second `@@`: it is dropped for
 * credential files and masked for the others.
 */
export function changedFiles(vcs: VcsApi, diff: Buffer): DiffFile[] {
  const secrets = secretValues(process.env);
  return vcs.parseDiff(diff).map((f) => {
    const secret = isSensitiveName(f.path) || vcs.forbiddenPath(f.path) !== null;
    return { ...f, hunks: f.hunks.map((h) => ({ ...h, header: secret ? h.header.replace(/^(@@ .*? @@).*$/s, "$1") : maskSecrets(h.header, secrets) })) };
  });
}

/** Text of files with the values of secrets masked, also when the text was cut inside one. */
function masked(t: string): string {
  const m = new StreamMasker(secretValues(process.env));
  return m.push(t) + m.flush();
}

export interface ShownPatch {
  text: string;
  truncated: boolean;
  /** Credential files that changed too: their content is not shown. */
  withheld: string[];
}

/**
 * A patch for the client. `names` prints the files it touches (NUL-separated) and `patch` prints it without the given ones:
 * credential files are left out and named, and secrets in the rest are masked, as `read_file` and reviews do.
 */
async function shownPatch(c: ToolCtx, cwd: string, names: string[], patch: (withheld: string[]) => string[], maxBytes: number): Promise<ShownPatch> {
  const withheld = text(await git(c, cwd, names, { maxBytes: MAX_NAMES })).split("\0").map((n) => n.replace(/^\n/, "")).filter((n) => n !== "" && isSensitiveName(n));
  const r = await git(c, cwd, patch(withheld), { maxBytes, partial: true });
  return { text: masked(text(r)), truncated: r.truncated, withheld };
}
const MAX_NAMES = 16_777_216;

const withheldNote = (names: string[]): string => (names.length === 0 ? "" : `\n(changed, but not shown because they hold credentials: ${names.slice(0, 50).join(", ")}${names.length > 50 ? ", …" : ""})`);

/** `git_diff`: unstaged or staged changes. `readable` is the agent's path policy: other files are neither shown nor named. */
export async function gitDiff(c: ToolCtx, cwd: string, o: { staged: boolean; paths: string[]; maxBytes: number }, readable?: (name: string) => boolean): Promise<ToolResult> {
  let { paths } = o;
  if (readable !== undefined) {
    // Names first (no content), keep the readable ones, then diff exactly those.
    paths = text(await git(c, cwd, gitArgs({ op: "diffNames", staged: o.staged, paths }), { maxBytes: MAX_NAMES })).split("\0").filter((n) => n !== "" && readable(n));
    if (paths.length === 0) return { content: [{ type: "text", text: "(no changes)" }], structuredContent: { truncated: false, bytes: 0 } };
  }
  const r = await shownPatch(c, cwd, gitArgs({ op: "diffNames", staged: o.staged, paths }), (exclude) => gitArgs({ op: "diff", staged: o.staged, paths, exclude }), o.maxBytes);
  return { content: [{ type: "text", text: (r.text || "(no changes)") + withheldNote(r.withheld) }], structuredContent: { truncated: r.truncated, bytes: Buffer.byteLength(r.text), ...(r.withheld.length > 0 ? { withheld: r.withheld } : {}) } };
}

const REV = /^[A-Za-z0-9._/~^@{}+-]{1,100}$/;

/** The id of the one commit `rev` names: a range, or the id of a file's content, is refused. */
async function commitOf(c: ToolCtx, cwd: string, rev: string): Promise<string> {
  if (!REV.test(rev) || rev.startsWith("-")) throw new ProtocolError("InvalidRequest", "the revision is not a plain revision");
  return text(await git(c, cwd, ["rev-parse", "--verify", `${rev}^{commit}`])).trim();
}

const SHOW = ["show", "--format=", "--no-show-signature"];

/** What a review looks at. */
export type DiffSource = { kind: "worktree"; against: "head" | "index" | "staged"; paths: string[] } | { kind: "commit"; rev: string } | { kind: "branch"; base: string };

/** The unified diff of a review source plus the repository snapshot it was taken from. */
export async function diffOf(c: ToolCtx, cwd: string, s: DiffSource): Promise<{ text: string; head: string | null; description: string }> {
  const snap = await snapshot(c, cwd);
  if (s.kind === "worktree") return { text: (await diffAgainst(c, cwd, s.against, s.paths, snap.head)).toString("utf8"), head: snap.head, description: `working tree against ${s.against}` };
  const rev = s.kind === "commit" ? s.rev : s.base;
  const commit = await commitOf(c, cwd, rev);
  const args = s.kind === "commit" ? [...SHOW, ...DIFF_TEXT, "--no-renames", "--patch", commit, "--"] : [...DIFF, `${commit}...HEAD`, "--"];
  const r = await git(c, cwd, args, { maxBytes: MAX_DIFF, partial: true });
  if (r.truncated) throw new ProtocolError("InvalidRequest", "the diff is larger than 2 MB; nothing was reviewed. Review smaller commits one at a time");
  return { text: text(r), head: snap.head, description: s.kind === "commit" ? `commit ${rev}` : `branch against ${rev}` };
}

/** Files of the folder whose staged version differs from HEAD. */
export async function userStaged(c: ToolCtx, cwd: string): Promise<string[]> {
  const r = await git(c, cwd, ["diff", ...DIFF_NAMES, "--cached", "--name-only", "-z", "--no-renames"]);
  return text(r).split("\0").filter(Boolean);
}

export async function untracked(c: ToolCtx, cwd: string): Promise<string[]> {
  const r = await git(c, cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return text(r).split("\0").filter(Boolean);
}

/** Whether the editor holds text of a file that is not on disk, so Git does not see it. */
const isUnsaved = (c: ToolCtx, rootUri: string, path: string): boolean => c.files.openDocument(joinUri(rootUri, path.split("/")))?.dirty === true;

/** Files of a folder with unsaved text in the editor: those among `known` and any other open document, below `under` when it names something. */
export function unsavedPaths(c: ToolCtx, root: number, known: readonly string[], under: readonly string[]): string[] {
  const out = new Set(known.filter((p) => isUnsaved(c, c.roots[root]!.uri, p)));
  for (const d of c.editor.activeContext().openDocuments) {
    const at = d.dirty ? relativeToRoot(c.roots, d.uri, root) : undefined;
    if (at?.root === root) out.add(at.path);
  }
  return [...out].filter((p) => under.length === 0 || under.some((u) => p === u || p.startsWith(`${u}/`))).sort();
}

function relPaths(a: Args): string[] {
  const p = a["paths"];
  if (p === undefined) return [];
  if (!Array.isArray(p) || p.some((x) => typeof x !== "string")) throw new ProtocolError("InvalidRequest", "paths must be a list of strings");
  return (p as string[]).map((x) => splitRelative(x).join("/"));
}

// ---- read tools --------------------------------------------------------------------------------------------------

const MAX_UNTRACKED = 500;

/** `git_hunks`: changed files and their hunks with stable ids, plus what is untracked and what the user has staged. */
export async function gitHunks(a: Args, c: ToolCtx): Promise<ToolResult> {
  const vcs = need(c);
  const root = num(a, "root", 0);
  const cwd = rootFsPath(c.roots, root);
  const paths = relPaths(a);
  const against = a["against"] === "index" || a["against"] === "staged" ? (a["against"] as "index" | "staged") : "head";
  const snap = await snapshot(c, cwd);
  const files = changedFiles(vcs, await diffAgainst(c, cwd, against, paths, snap.head));
  const out = files.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status, binary: f.binary, modeChange: f.modeChange, hunks: f.hunks, sensitive: isSensitiveName(f.path) || vcs.forbiddenPath(f.path) !== null, selectable: reportedSegments(f.path) !== undefined }));
  const fresh = await untracked(c, cwd);
  const unsaved = unsavedPaths(c, root, [...out.map((f) => f.path), ...fresh], paths);
  return result({ against, base: snap, files: out, untracked: fresh.slice(0, MAX_UNTRACKED), untrackedTotal: fresh.length, userStaged: await userStaged(c, cwd), unsaved }, `${out.length} changed file(s), ${out.reduce((n, f) => n + f.hunks.length, 0)} hunk(s) against ${against}.${fresh.length > MAX_UNTRACKED ? ` Only the first ${MAX_UNTRACKED} of ${fresh.length} untracked files are listed.` : ""}${unsaved.length > 0 ? ` ${unsaved.length} file(s) have unsaved changes in the editor that are not included.` : ""}`);
}


/** `git_show`: one commit's metadata and bounded patch. */
export async function gitShow(a: Args, c: ToolCtx): Promise<ToolResult> {
  const cwd = rootFsPath(c.roots, num(a, "root", 0));
  const commit = await commitOf(c, cwd, typeof a["rev"] === "string" ? a["rev"] : "HEAD");
  const meta = text(await git(c, cwd, ["show", "-s", "--no-show-signature", "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%B", "--no-color", commit, "--"])).split("\x1f");
  const max = Math.min(num(a, "maxBytes", 200_000), 1_000_000);
  const patch = await shownPatch(c, cwd, [...SHOW, ...DIFF_NAMES, "--no-renames", "--name-only", "-z", commit, "--"], (withheld) => [...SHOW, ...DIFF_TEXT, "--stat", "--patch", commit, "--", ...excluding(withheld)], max);
  return { content: [{ type: "text", text: patch.text + withheldNote(patch.withheld) }], structuredContent: { commit: meta[0]?.trim(), author: meta[1], email: meta[2], date: meta[3], parents: (meta[4] ?? "").split(" ").filter(Boolean), message: masked((meta[5] ?? "").trim()), truncated: patch.truncated, ...(patch.withheld.length > 0 ? { withheld: patch.withheld } : {}) } };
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

/** Conflict regions of a file's text, with the marker lines' positions (1-based, inclusive). An opening marker that is not closed before the next one opens nothing. */
export function conflictRegions(content: string): Region[] {
  const out: Region[] = [];
  let r: Region | undefined;
  let into: string[] = [];
  for (const [i, raw] of content.split("\n").entries()) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const open = /^<{7}(?: (.*))?$/.exec(l);
    if (open) {
      r = { startLine: i + 1, endLine: i + 1, oursLabel: open[1] ?? "", theirsLabel: "", ours: [], base: null, theirs: [] };
      into = r.ours;
      continue;
    }
    if (r === undefined) continue;
    if (into === r.ours && /^\|{7}(?: .*)?$/.test(l)) { into = r.base = []; continue; }
    if (into !== r.theirs && l === "=======") { into = r.theirs; continue; }
    const close = into === r.theirs ? /^>{7}(?: (.*))?$/.exec(l) : null;
    if (close === null) { into.push(l); continue; }
    r.theirsLabel = close[1] ?? "";
    r.endLine = i + 1;
    out.push(r);
    r = undefined;
  }
  return out;
}

/** What `git status` calls a conflict with these sides. Without a base, a side alone is a name only that side has (it renamed a file that the other side renamed too). */
function conflictKind(s: { base: boolean; ours: boolean; theirs: boolean }): string {
  if (s.ours && s.theirs) return s.base ? "both modified" : "both added";
  if (s.ours) return s.base ? "deleted by them" : "added by us";
  if (s.theirs) return s.base ? "deleted by us" : "added by them";
  return "both deleted";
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
    const kind = conflictKind(sides);
    let regions: Region[] = [];
    let note: string | undefined;
    if (isSensitiveName(path)) note = "credential file: contents are not shown";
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
  return proposalFromEdits(c, env, "conflict", [{ uri: t.uri, edits: [{ start, end, newText: hasNewline ? newText : newText.replace(/\r?\n$/, "") }], baseText: content, expectedVersion: open?.version }]);
}

// ---- commit plans ------------------------------------------------------------------------------------------------

export interface PlanFile {
  path: string;
  /** Hunk ids; absent means the whole file. */
  hunks?: string[];
}

export interface PlanGroup {
  message: string;
  files: PlanFile[];
  dependsOn: number[];
  evidence: string[];
}

/** Mode and blob id of a path as `git add` would stage it from the working tree; null when the path is absent. */
export type Entry = { mode: string; oid: string } | null;

/** A file of which a group commits some hunks only: `ids` of the diff `section`, applied to its content in the plan's base commit. */
interface PartialFile {
  group: number;
  path: string;
  section: Buffer;
  isNew: boolean;
  ids: string[];
}

interface CommitPlan {
  id: string;
  digest: string;
  caller: string;
  generation: number;
  /** URI of the planned folder and the git directory of its checkout: both must still hold when the plan is used. */
  rootUri: string;
  checkout: string;
  base: Snapshot;
  groups: PlanGroup[];
  order: number[];
  createdAt: number;
  includeStaged: boolean;
  /** The approved content: the working-tree entry of every planned path at plan time. Apply refuses when any differs. */
  contents: Record<string, Entry>;
  /** What each group commits, by group and path: the approved content, or HEAD's with the chosen hunks up to that group. */
  targets: Record<string, Entry>[];
  /** How to make the content of the targets that are neither: only applying the plan writes them to the repository. */
  parts: PartialFile[];
  /** Tree id of the whole working tree at plan time when test evidence is linked, else null. */
  sourceTree: string | null;
}

const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 20;
const MAX_GROUPS = 20;
const MAX_FILES_PER_GROUP = 200;

/** For the approval prompt: the groups of a stored plan (any caller: the user decides) and whether the repository moved since. */
export async function planDetail(c: ToolCtx, id: string): Promise<{ text: string; stale: boolean }> {
  const p = c.commitPlans.peek(id);
  if (!p) return { text: "This commit plan no longer exists (it expired or the workspace changed), so applying it will fail.", stale: true };
  const idx = rootIndexOf(c.roots, p.rootUri);
  const cwd = idx === undefined ? undefined : rootFsPath(c.roots, idx);
  const intact = cwd !== undefined && (await checkoutOf(c, cwd).catch(() => undefined)) === p.checkout;
  const now = intact ? await snapshot(c, cwd).catch(() => undefined) : undefined;
  const unsaved = Object.keys(p.contents).filter((f) => isUnsaved(c, p.rootUri, f));
  const stale = unsaved.length > 0 || now === undefined || now.head !== p.base.head || now.branch !== p.base.branch || now.indexDigest !== p.base.indexDigest;
  const lines = p.order.map((n, i) => {
    const g = p.groups[n]!;
    return `${i + 1}. ${g.message}\n   ${g.files.map((f) => (f.hunks ? `${f.path} (${f.hunks.length} hunk(s))` : f.path)).join(", ")}${g.evidence.length > 0 ? `\n   evidence: ${g.evidence.join(", ")}` : ""}`;
  });
  return { text: `${!stale ? "" : unsaved.length > 0 ? `STALE: unsaved changes in the editor (${unsaved.join(", ")}); applying will be refused.\n` : "STALE: the repository changed since the plan; applying will be refused.\n"}Branch ${p.base.branch ?? "(detached)"}; commits in order:\n${lines.join("\n")}\nYour own staged changes are not included${p.includeStaged ? " (except those the plan names)" : ""}. Hooks run. Nothing is pushed.`, stale };
}

/** Full text of a stored commit plan for resource reads. */
export function planText(store: CommitPlanStore, env: ExecutionEnvelope, id: string): { text: string; expiresInMs: number } {
  const p = store.get(env, id);
  const body = { planId: p.id, planDigest: p.digest, base: p.base, includeStaged: p.includeStaged, order: p.order, groups: p.groups, contents: p.contents, targets: p.targets, sourceTree: p.sourceTree };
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
    // A plan does not say which subagent run made it, so all runs of one caller count as that caller.
    while (this.items.size >= MAX_PLANS) this.items.delete((victimFor(this.items.values(), { caller: env.callerId, agentId: undefined }, (p) => ({ caller: p.caller, agentId: undefined })) as CommitPlan).id);
    const id = `plan-${this.now().toString(36)}-${(++this.seq).toString(36)}`;
    const digest = createHash("sha256").update(JSON.stringify([plan.rootUri, plan.checkout, plan.base, plan.groups, plan.order, plan.contents, plan.targets, plan.sourceTree])).digest("hex").slice(0, 16);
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
  const fromDraft = typeof a["draftId"] === "string";
  if (fromDraft && a["groups"] !== undefined) throw new ProtocolError("InvalidRequest", "give either draftId or groups, not both");
  const idx = fromDraft ? draftRoot(a, c, env) : num(a, "root", 0);
  const cwd = rootFsPath(c.roots, idx);
  const rootUri = c.roots[idx]!.uri;
  const groups = fromDraft ? await draftGroups(a, c, env) : parseGroups(a);
  const includeStaged = fromDraft ? false : a["includeStaged"] === true;
  const checkout = await checkoutOf(c, cwd);
  const snap = await snapshot(c, cwd);
  const problems: { group: number | null; path?: string; code: string; message: string }[] = [];
  const problem = (group: number | null, code: string, message: string, path?: string): void => void problems.push({ group, code, message, ...(path ? { path } : {}) });
  if (snap.inProgress) problem(null, "in-progress", `a ${snap.inProgress} is in progress; finish or abort it first`);
  if (snap.branch === null) problem(null, "detached-head", "HEAD is detached; check out a branch before committing");
  if (snap.head === null) problem(null, "no-head", "the repository has no commit yet");

  const { prefix } = await placeOf(c, cwd);
  const diff = await diffAgainst(c, cwd, "head", [], snap.head);
  const files = vcs.parseDiff(diff);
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
      if (isUnsaved(c, rootUri, f.path)) { problem(gi + 1, "unsaved", `${f.path} has unsaved changes in the editor, which a commit would leave out; save the file first`, f.path); continue; }
      const d = byPath.get(f.path);
      const isNew = fresh.has(f.path);
      if (!d && !isNew) { problem(gi + 1, "unchanged", `${f.path} has no uncommitted change`, f.path); continue; }
      if (d?.binary && f.hunks) problem(gi + 1, "binary-hunks", `${f.path} is binary; commit it as a whole file`, f.path);
      if (isNew && f.hunks) problem(gi + 1, "new-file-hunks", `${f.path} is untracked; commit it as a whole file`, f.path);
      if (staged.has(f.path) && !includeStaged) problem(gi + 1, "prestaged", `${f.path} has changes the user staged; they would be committed or reshuffled. Set includeStaged to allow it`, f.path);
      if (f.hunks) {
        if (f.hunks.length === 0) problem(gi + 1, "unknown-hunk", `no hunk of ${f.path} is named; name some, or omit hunks to take the whole file`, f.path);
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
      changedPaths.push(prefix + f.path);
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

  // Test evidence must be the caller's own FINISHED, PASSING runs of THIS working tree: a run that is still going, failed,
  // timed out or started on different content proves nothing about what is about to be committed.
  let sourceTree: string | null = null;
  if (groups.some((g) => g.evidence.length > 0)) {
    sourceTree = await worktreeRevision(c, cwd, snap.head).catch(() => null);
    for (const [gi, g] of groups.entries()) {
      for (const rid of g.evidence) {
        const rec = (() => { try { return c.processes.get(env, rid); } catch { return undefined; } })();
        if (!rec || rec.kind !== "test") { problem(gi + 1, "evidence", `${rid} is not one of your test runs`); continue; }
        if (rec.state === "running") { problem(gi + 1, "evidence-running", `${rid} is still running`); continue; }
        if (rec.state !== "exited" || rec.exitCode !== 0) { problem(gi + 1, "evidence-failed", `${rid} did not pass (state ${rec.state}, exit code ${String(rec.exitCode)})`); continue; }
        const at = rec.meta["sourceTree"];
        if (typeof at !== "string" || rec.meta["rootUri"] !== rootUri) problem(gi + 1, "evidence-unbound", `${rid} was not bound to a source revision of this repository`);
        else if (sourceTree === null || at !== sourceTree) problem(gi + 1, "evidence-stale", `${rid} ran on a different working tree than the one being committed; run the tests again`);
      }
    }
  }

  const invalid = (): ToolResult => result({ valid: false, problems, base: snap }, `The plan has ${problems.length} problem(s); fix them and plan again.\n${problems.slice(0, 20).map((p) => `- ${p.group ? `group ${p.group}: ` : ""}${p.message}`).join("\n")}`);
  if (problems.length > 0 || !("order" in ordered) || snap.head === null) return invalid();
  const paths = [...new Set(groups.flatMap((g) => g.files.map((f) => f.path)))];
  const contents = Object.fromEntries(await worktreeEntries(c, cwd, paths, snap.head));
  const { targets, parts } = await groupTargets(c, vcs, cwd, snap.head, diff, byPath, groups, ordered.order, contents, problem);
  // A file the user staged and that is taken by hunks keeps its staged version. That is only harmless when that version is
  // the whole working file or what the plan commits: any other one would show up as a staged change that takes the commit back.
  const partial = [...new Set(groups.flatMap((g) => g.files.filter((f) => f.hunks && staged.has(f.path)).map((f) => f.path)))];
  const index = await indexEntries(c, cwd, partial);
  for (const p of partial) {
    const last = [...ordered.order].reverse().find((gi) => p in targets[gi]!);
    const mine = index.get(p);
    if (!same(mine, contents[p]) && (last === undefined || !same(mine, targets[last]![p]))) problem(null, "prestaged-differs", `the version of ${p} the user staged is neither the file as it is now nor what the plan commits, so it would undo part of the commit; take the whole file, or ask the user to unstage it`, p);
  }
  if (problems.length > 0) return invalid();
  const plan = c.commitPlans.create(env, { rootUri, checkout, base: snap, groups, order: ordered.order, includeStaged, contents, targets, parts, sourceTree });
  return result({ valid: true, planId: plan.id, planDigest: plan.digest, order: ordered.order.map((i) => i + 1), groups: groups.map((g, i) => ({ index: i + 1, message: g.message.split("\n")[0], files: g.files.length, dependsOn: g.dependsOn.map((x) => x + 1), evidence: g.evidence })), base: snap, expiresInMs: PLAN_TTL_MS, apply: "git_commit_apply" }, `Plan ${plan.id} (${groups.length} commit(s)) is valid. Nothing was staged or committed; apply it with git_commit_apply.`);
}

// ---- applying -----------------------------------------------------------------------------------------------------

const fail = (msg: string): ProtocolError => new ProtocolError("Conflict", msg);

const named = (paths: string[]): string => `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", …" : ""}`;

/** The environment of a Git command that works on a throw-away index. */
interface AltIndex extends Record<string, string> {
  GIT_INDEX_FILE: string;
}

/**
 * Runs `f` with a throw-away index that starts at `head` (or empty): the user's index can never be part of it. What Git
 * stores for it (whole files, as they are on disk) is thrown away too, unless `keep` says a commit is made from it.
 */
async function withAltIndex<T>(c: ToolCtx, cwd: string, head: string | null, keep: boolean, f: (env: AltIndex) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "codemcp-index-"));
  const env: AltIndex = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    if (!keep) {
      env["GIT_OBJECT_DIRECTORY"] = join(dir, "objects");
      mkdirSync(env["GIT_OBJECT_DIRECTORY"]);
      // quoted as Git reads it: a path may hold the character that separates the entries
      env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = JSON.stringify((await placeOf(c, cwd)).objects);
    }
    await git(c, cwd, head === null ? ["read-tree", "--empty"] : ["read-tree", head], { env });
    return await f(env);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* a program a hook left running still uses it; what was done counts */ }
  }
}

const same = (a: Entry | undefined, b: Entry | undefined): boolean => {
  const x = a ?? null;
  const y = b ?? null;
  return x === y || (x !== null && y !== null && x.mode === y.mode && x.oid === y.oid);
};

/** Parses `ls-files -s -z` records (mode oid stage) into path entries. */
function parseEntries(out: Buffer): Map<string, Entry> {
  const m = new Map<string, Entry>();
  for (const rec of out.toString("utf8").split("\0").filter(Boolean)) {
    const tab = rec.indexOf("\t");
    const [mode, oid] = rec.slice(0, tab).split(" ");
    if (mode && oid) m.set(rec.slice(tab + 1), { mode, oid });
  }
  return m;
}

/** Characters of paths in one command line: Windows takes 32 767 in all. */
const MAX_PATH_CHARS = 20_000;

/** `paths` in portions a command line can hold. */
function* portions(paths: string[]): Generator<string[]> {
  let part: string[] = [];
  let size = 0;
  for (const p of paths) {
    if (part.length > 0 && size + p.length > MAX_PATH_CHARS) {
      yield part;
      part = [];
      size = 0;
    }
    part.push(p);
    size += p.length + 3; // a space and quotes
  }
  if (part.length > 0) yield part;
}

/** Runs `git ls-files -s` for exactly `paths`. */
async function indexEntries(c: ToolCtx, cwd: string, paths: string[], env: Record<string, string> = {}): Promise<Map<string, Entry>> {
  const found = new Map<string, Entry>();
  for (const part of portions(paths)) {
    for (const [p, e] of parseEntries((await git(c, cwd, ["ls-files", "-s", "-z", "--", ...part], { env: { ...env, ...LITERAL } })).stdout)) found.set(p, e);
  }
  return found;
}

// `git add` looks inside submodules and so runs the filter programs they configure; `update-index` records their HEAD only.
const UPDATE = ["update-index", "-z", "--add", "--remove", "--replace", "--stdin"];

/**
 * The working-tree state of `paths` exactly as `git add` would stage it (filters, symlinks and modes included). `keep` stores the
 * contents in the repository, for a commit; otherwise it is not written to.
 */
export async function worktreeEntries(c: ToolCtx, cwd: string, paths: string[], head: string | null, keep = false): Promise<Map<string, Entry>> {
  if (paths.length === 0) return new Map();
  return withAltIndex(c, cwd, head, keep, async (env) => {
    // a file comes before the files of a folder that took its name, so it is gone when they are added
    const list = [...paths].sort().map((p) => `${p}\0`);
    if ((await runGitRaw(UPDATE, cwd, c.signal, { env, stdin: list.join("") })).code !== 0) {
      // a path that cannot be staged (it lies behind a link, or a folder is in its place) is not a file of the working tree
      for (const p of list) if ((await runGitRaw(UPDATE, cwd, c.signal, { env, stdin: p })).code !== 0) await git(c, cwd, ["update-index", "-z", "--force-remove", "--stdin"], { env, stdin: p });
    }
    const found = await indexEntries(c, cwd, paths, env);
    return new Map(paths.map((p) => [p, found.get(p) ?? null]));
  });
}

/** One tree id for the whole working tree (tracked and untracked, not ignored): the revision test runs are bound to. */
export async function worktreeRevision(c: ToolCtx, cwd: string, head: string | null): Promise<string> {
  const top = resolve(cwd, (await placeOf(c, cwd)).up);
  return withAltIndex(c, top, head, false, async (env) => {
    const list = async (...which: string[]): Promise<string> => (await git(c, top, ["ls-files", "-z", ...which], { env, maxBytes: MAX_LISTING })).stdout.toString("latin1");
    // Names stay bytes (latin1 keeps each one). A repository inside this one is listed with a slash that update-index refuses.
    const changed = (await list("--modified", "--deleted")) + (await list("--others", "--exclude-standard")).replace(/\/\0/g, "\0");
    await git(c, top, UPDATE, { env, stdin: Buffer.from(changed, "latin1") });
    return text(await git(c, top, ["write-tree"], { env })).trim();
  });
}
const MAX_LISTING = 134_217_728;

/** The id Git gives this file content, in the hash of the repository `like` is an id of. */
const blobId = (content: Buffer, like: string): string => createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/**
 * What every group commits for each of its files. Hunks are applied to HEAD's content at the line the diff names, together
 * with the hunks of the groups before, all of them taken from the one diff the plan was made from: later groups neither look
 * hunks up again nor search for their place. Nothing is written: `parts` says how applying the plan makes the contents that
 * are not a whole file. A diff whose hunks together do not give the approved content is a `problem`.
 */
async function groupTargets(c: ToolCtx, vcs: VcsApi, cwd: string, head: string, diff: Buffer, byPath: Map<string, DiffFile>, groups: PlanGroup[], order: number[], contents: Record<string, Entry>, problem: (group: number | null, code: string, message: string, path?: string) => void): Promise<{ targets: Record<string, Entry>[]; parts: PartialFile[] }> {
  const targets = groups.map((): Record<string, Entry> => ({}));
  const parts: PartialFile[] = [];
  const taken = new Map<string, { base: Buffer; ids: Set<string> }>();
  for (const gi of order) {
    const g = groups[gi]!;
    for (const f of g.files) {
      const approved = contents[f.path] ?? null;
      const d = byPath.get(f.path);
      targets[gi]![f.path] = approved;
      if (d === undefined || !f.hunks || g.files.some((x) => x.path === f.path && !x.hunks)) continue;
      const section = diff.subarray(d.start, d.end);
      try {
        let t = taken.get(f.path);
        if (t === undefined) {
          t = { base: await baseContent(c, cwd, head, f.path, d.status === "added"), ids: new Set() };
          const all = vcs.applyHunks(section, f.path, d.hunks.map((h) => h.id), t.base);
          if (approved === null ? all.length > 0 : blobId(all, head) !== approved.oid) throw new ProtocolError("InvalidRequest", "its hunks do not add up to the file");
          taken.set(f.path, t);
        }
        for (const h of f.hunks) t.ids.add(h);
        if (approved === null || t.ids.size === d.hunks.length) continue;
        const ids = [...t.ids];
        targets[gi]![f.path] = { mode: approved.mode, oid: blobId(vcs.applyHunks(section, f.path, ids, t.base), head) };
        parts.push({ group: gi, path: f.path, section, isNew: d.status === "added", ids });
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code === "Cancelled") throw e;
        problem(gi + 1, "hunks", `${f.path} cannot be committed by hunks (${e.message}); plan again, or take the whole file`, f.path);
      }
    }
  }
  return { targets, parts };
}
const MAX_BASE = 268_435_456;

const baseContent = async (c: ToolCtx, cwd: string, head: string, path: string, isNew: boolean): Promise<Buffer> =>
  isNew ? Buffer.alloc(0) : (await git(c, cwd, ["cat-file", "blob", `${head}:./${path}`], { maxBytes: MAX_BASE })).stdout;

/** Sets exactly these entries in an index. */
async function setEntries(c: ToolCtx, cwd: string, index: string, entries: Record<string, Entry>, head: string): Promise<void> {
  const { prefix } = await placeOf(c, cwd);
  const none = `0 ${"0".repeat(head.length)}`;
  // removals first: a removed file may make room for a folder
  const info = Object.entries(entries).sort(([, x], [, y]) => Number(x !== null) - Number(y !== null)).map(([p, e]) => `${e ? `${e.mode} ${e.oid}` : none}\t${prefix}${p}\0`).join("");
  await git(c, cwd, ["update-index", "-z", "--index-info"], { env: { GIT_INDEX_FILE: index }, stdin: info });
}

/** Revision of the repository at `cwd` for a test run's record; undefined when it is not a usable git repository. */
export async function sourceRevisionOf(c: ToolCtx, cwd: string): Promise<string | undefined> {
  try {
    const head = await runGitRaw(["rev-parse", "--verify", "-q", "HEAD"], cwd, c.signal);
    return await worktreeRevision(c, cwd, head.code === 0 ? text(head).trim() : null);
  } catch {
    return undefined;
  }
}

/**
 * Brings the user's real index in line with a new commit for `own` (the entries just committed whose staged version is not
 * the user's to keep), under Git's own lock protocol: the lock file is created exclusively, the index is checked to be exactly what we last saw, the new
 * index is written to the lock file and renamed over the index. Another Git client either fails on the lock or has
 * its change noticed; nothing is reset by path and nothing else the user staged is touched.
 */
async function refreshUserIndex(c: ToolCtx, cwd: string, own: Record<string, Entry>, newHead: string, expectedDigest: string): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
  if (Object.keys(own).length === 0) return { ok: true, digest: expectedDigest };
  const { gitDir } = await placeOf(c, cwd);
  const indexPath = join(gitDir, "index");
  const lockPath = `${indexPath}.lock`;
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch {
    return { ok: false, reason: "another Git process holds the index lock" };
  }
  let renamed = false;
  const tmp = mkdtempSync(join(tmpdir(), "codemcp-uidx-"));
  try {
    if ((await indexDigestOf(c, cwd)) !== expectedDigest) return { ok: false, reason: "the index was changed by someone else" };
    const tmpIndex = join(tmp, "index");
    if (existsSync(indexPath)) copyFileSync(indexPath, tmpIndex);
    await setEntries(c, cwd, tmpIndex, own, newHead);
    writeSync(fd, readFileSync(tmpIndex));
    closeSync(fd);
    fd = -1;
    renameSync(lockPath, indexPath);
    renamed = true;
    return { ok: true, digest: await indexDigestOf(c, cwd) };
  } catch (e) {
    return { ok: false, reason: e instanceof ProtocolError ? e.message : "the index could not be updated" };
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* already closed */ }
    if (!renamed) try { unlinkSync(lockPath); } catch { /* gone */ }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/**
 * `git_commit_apply`: creates the planned commits from an alternate index that starts at HEAD, so what the user staged
 * never enters a commit and their index is left as it was. What gets committed is exactly what was approved: the
 * working-tree content of every planned path is compared with the entries recorded at plan time (blob ids and modes)
 * before anything happens and again for each group, the entries computed at plan time are what is staged, and every created
 * commit must carry exactly the tree that was staged. Preconditions are checked again immediately before each effect; any mismatch stops the run,
 * and a run that stops after some commits reports exactly which exist.
 */
export async function gitCommitApply(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const vcs = need(c);
  const plan = c.commitPlans.get(env, typeof a["planId"] === "string" ? a["planId"] : "");
  if (typeof a["planDigest"] === "string" && a["planDigest"] !== plan.digest) throw fail("planDigest does not match this plan");
  if (typeof a["root"] === "number" && c.roots[a["root"]]?.uri !== plan.rootUri) throw new ProtocolError("InvalidRequest", "the plan was made for another workspace root; omit root");
  const cwd = rootFsPath(c.roots, requireRootIndex(c.roots, plan.rootUri));
  if ((await checkoutOf(c, cwd)) !== plan.checkout) {
    c.commitPlans.discard(plan.id);
    throw fail("the folder now holds a different Git checkout than the one the plan was made from; nothing was committed. Plan again.");
  }
  const before = await snapshot(c, cwd);
  if (before.head !== plan.base.head || before.branch !== plan.base.branch || before.indexDigest !== plan.base.indexDigest) {
    c.commitPlans.discard(plan.id);
    throw fail("the repository changed since the plan was made (HEAD, branch or the index differ); nothing was committed. Plan again.");
  }
  if (before.inProgress) throw fail(`a ${before.inProgress} is in progress; nothing was committed`);
  if (before.branch === null) throw fail("HEAD is detached; nothing was committed");
  // The approved content is immutable: a file edited, replaced or relinked after the plan is never committed as if approved.
  const planned = Object.keys(plan.contents);
  const unsaved = planned.filter((p) => isUnsaved(c, plan.rootUri, p));
  if (unsaved.length > 0) throw fail(`unsaved changes in the editor would be left out of the commit: ${named(unsaved)}; nothing was committed. Save the files and plan again.`);
  const now = await worktreeEntries(c, cwd, planned, before.head);
  const edited = planned.filter((p) => !same(now.get(p), plan.contents[p]));
  if (edited.length > 0) {
    c.commitPlans.discard(plan.id);
    throw fail(`files changed after the plan was approved: ${named(edited)}; nothing was committed. Plan again.`);
  }
  if (plan.sourceTree !== null && (await worktreeRevision(c, cwd, before.head)) !== plan.sourceTree) {
    c.commitPlans.discard(plan.id);
    throw fail("the working tree changed since the plan, so the linked test runs no longer describe it; nothing was committed. Run the tests and plan again.");
  }

  const created: { group: number; commit: string; tree: string; paths: string[]; verified: boolean }[] = [];
  let head = before.head;
  let expectedDigest = before.indexDigest;
  // staged versions that stay as they are: all but those of files a group takes whole
  const kept = new Set(await userStaged(c, cwd));
  const keptBefore = await indexEntries(c, cwd, [...kept]);
  const { prefix } = await placeOf(c, cwd);
  let indexNote: string | undefined;
  // A commit that exists is always reported: what follows one also runs when the call was cancelled meanwhile.
  const settling = (): ToolCtx => ({ ...c, signal: AbortSignal.timeout(60_000) });
  for (const gi of plan.order) {
    const g = plan.groups[gi]!;
    const step = `commit ${created.length + 1} of ${plan.order.length} (group ${gi + 1})`;
    const stop = (e: unknown): never => {
      c.commitPlans.discard(plan.id);
      const done = created.map((x) => `${x.commit.slice(0, 10)} (group ${x.group})`).join(", ") || "none";
      if (e instanceof ProtocolError && created.length === 0) throw e;
      const why = e instanceof ProtocolError ? e.message : "an unexpected failure";
      throw new ProtocolError("Conflict", `${step} failed: ${why}. Commits created before the failure: ${done}.${indexNote === undefined ? "" : ` Your index was not refreshed (${indexNote}).`} Nothing was amended, reset or retried; inspect the repository.`);
    };
    try {
      const cur = await snapshot(c, cwd);
      if (cur.head !== head || cur.branch !== before.branch) throw fail("HEAD moved while the plan was being applied");
      if (cur.indexDigest !== expectedDigest) throw fail("the index changed while the plan was being applied");
      const target = plan.targets[gi]!;
      const files = Object.keys(target);
      const parts = plan.parts.filter((p) => p.group === gi);
      const partial = new Set(parts.map((p) => p.path));
      const onDisk = new Map([...(await worktreeEntries(c, cwd, files.filter((p) => !partial.has(p)), head, true)), ...(await worktreeEntries(c, cwd, [...partial], head))]);
      const off = files.filter((p) => !same(onDisk.get(p), plan.contents[p]));
      if (off.length > 0) throw fail(`${off.join(", ")} changed after the plan was approved`);
      for (const p of parts) {
        const content = vcs.applyHunks(p.section, p.path, p.ids, await baseContent(c, cwd, plan.base.head!, p.path, p.isNew));
        if (text(await git(c, cwd, ["hash-object", "-w", "--stdin"], { stdin: content })).trim() !== target[p.path]?.oid) throw fail(`${p.path} could not be stored as it was approved`);
      }
      const staged = await withAltIndex(c, cwd, head, true, async (aenv) => {
        await setEntries(c, cwd, aenv.GIT_INDEX_FILE, target, head!);
        // exactly the group's paths differ from HEAD in the alternate index, anywhere in the repository
        const diff = text(await git(c, cwd, ["diff", "--no-relative", "--cached", "--name-only", "-z", "--no-renames"], { env: aenv })).split("\0").filter(Boolean).sort();
        if (diff.length === 0) throw fail("the group stages no change (it may already be committed)");
        if (diff.some((p) => !p.startsWith(prefix) || !(p.slice(prefix.length) in target))) throw fail("the staged set contains paths outside the group");
        const msg = vcs.validateMessage(g.message, diff);
        if (msg.length > 0) throw fail(`the message no longer fits the staged change: ${msg[0]!.message}`);
        const tree = text(await git(c, cwd, ["write-tree"], { env: aenv })).trim();
        // It can fail with the commit made: a post-commit hook was still running when the call was cancelled or ran out of time.
        const failure = await runGitRaw(["commit", "-q", "-F", "-", "--allow-empty-message"], cwd, c.signal, { hooks: true, env: aenv, stdin: g.message + "\n", timeoutMs: 180_000 }).then(
          (r) => (r.code === 0 ? undefined : fail(`git commit refused: ${(r.stderr.split("\n").find((l) => l.trim() !== "") ?? "no reason given").trim()}`.slice(0, 300))),
          (e: unknown) => (e instanceof ProtocolError ? e : new ProtocolError("Internal", "git could not be run")),
        );
        return { paths: diff.map((p) => p.slice(prefix.length)), tree, failure };
      });
      // verify what was created: its parent, and that its tree is exactly the staged one (a hook cannot have changed it)
      const s = settling();
      const ids = text(await git(s, cwd, ["rev-parse", "HEAD", "HEAD^{tree}", "HEAD^@"])).trim().split("\n");
      const newHead = ids[0] ?? "";
      if (staged.failure !== undefined && newHead === head) throw staged.failure;
      const verified = ids[1] === staged.tree && ids.length === 3 && ids[2] === head;
      if (!verified) throw new ProtocolError("Conflict", `the commit ${newHead.slice(0, 10)} was created but does not match the approved plan (a hook may have changed it, or HEAD moved); inspect it`);
      // bring the user's index in line with the new HEAD (lock protocol): for the committed files the user had not staged,
      // and for those taken whole, whose staged version would otherwise be a staged change that takes the commit back
      for (const f of g.files) if (!f.hunks) kept.delete(f.path);
      const own = Object.fromEntries(Object.entries(target).filter(([p]) => !kept.has(p)));
      created.push({ group: gi + 1, commit: newHead, tree: staged.tree, paths: staged.paths, verified });
      head = newHead;
      const refreshed = await refreshUserIndex(s, cwd, own, newHead, expectedDigest);
      if (refreshed.ok) expectedDigest = refreshed.digest;
      else indexNote = refreshed.reason;
      if (staged.failure !== undefined) throw new ProtocolError(staged.failure.code, `its commit was created, but then ${staged.failure.message}`);
    } catch (e) {
      stop(e);
    }
  }
  const s = settling();
  const after = await snapshot(s, cwd);
  // the user's own staged entries must be exactly what they were
  const stagedAfter = await userStaged(s, cwd);
  const keptAfter = await indexEntries(s, cwd, [...kept]);
  const preserved = [...kept].every((p) => same(keptAfter.get(p), keptBefore.get(p)));
  const finalNow = await worktreeEntries(s, cwd, planned, after.head);
  const sourceUnchanged = planned.every((p) => same(finalNow.get(p), plan.contents[p]) || created.some((x) => x.paths.includes(p)));
  c.commitPlans.discard(plan.id);
  return result(
    {
      applied: true,
      commits: created.map((x) => ({ ...x, subject: plan.groups[x.group - 1]!.message.split("\n")[0], independentlyTested: false, evidence: plan.groups[x.group - 1]!.evidence.map((rid) => { try { const r = c.processes.get(env, rid); return { runId: rid, state: r.state, exitCode: r.exitCode, boundToSource: plan.sourceTree !== null }; } catch { return { runId: rid, state: "unknown", boundToSource: false }; } }) })),
      head: after.head,
      branch: after.branch,
      userStagedPreserved: preserved,
      userIndexRefreshed: indexNote === undefined,
      ...(indexNote ? { userIndexNote: `The commits exist, but your index was not refreshed (${indexNote}); the committed paths may show as staged reversals until you run \`git status\` or reset them yourself.` } : {}),
      sourceUnchangedDuringApply: sourceUnchanged,
      remainingUncommitted: (await untracked(s, cwd)).length + stagedAfter.length,
    },
    `Created ${created.length} commit(s) on ${String(after.branch)}: ${created.map((x) => x.commit.slice(0, 10)).join(", ")}. Nothing was pushed.${indexNote ? ` Your index was not refreshed: ${indexNote}.` : ""}`,
  );
}
