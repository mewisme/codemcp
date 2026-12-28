import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { readDiff, textLines } from "./diff-lines.js";
import { snapshot } from "./edit.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { canonicalSegments, folderBase, isSensitivePath, splitRelative } from "./fsguard.js";
import { runGitRaw } from "./git.js";
import { requireRootIndex } from "./roots.js";
import { MAX_DIFF, diffOf, unsavedPaths, untracked, type DiffSource } from "./gitops.js";
import { maskSecrets } from "./redact.js";

type Args = Record<string, unknown>;

export type Severity = "P0" | "P1" | "P2" | "P3";
const ORDER: Severity[] = ["P0", "P1", "P2", "P3"];

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  path: string;
  line: number;
  confidence: number;
  evidence: string;
  /** How the finding came to be: this host's static checks or an imported report. */
  source: "static" | "imported";
  /** The text of the line at the time of the review, used to notice later edits; null when the finding is not about one line. */
  lineText: string | null;
}

interface Review {
  id: string;
  caller: string;
  generation: number;
  /** URI of the reviewed folder: the review's paths are relative to it, wherever it is listed now. */
  rootUri: string;
  source: DiffSource;
  createdAt: number;
  description: string;
  head: string | null;
  diffDigest: string;
  /** Added lines of the reviewed diff: path → line number → text. */
  added: Map<string, Map<number, string>>;
  files: { path: string; status: "added" | "deleted" | "modified"; binary: boolean }[];
  /** New files whose content was not reviewed (too large in total, unreadable or not a plain file). */
  unreviewed: string[];
  /** Findings that did not fit in the review. */
  dropped: number;
  findings: Finding[];
}

const TTL_MS = 60 * 60_000;
const MAX_REVIEWS = 20;
const MAX_FINDINGS = 200;
/** New files read for one review; the rest is named as not reviewed. */
const MAX_NEW_FILES = 1000;
const MAX_NAMED = 50;

export class ReviewStore {
  private readonly items = new Map<string, Review>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  create(env: ExecutionEnvelope, r: Omit<Review, "id" | "caller" | "generation" | "createdAt">): Review {
    this.prune();
    while (this.items.size >= MAX_REVIEWS) this.items.delete(this.items.keys().next().value as string);
    const full: Review = { ...r, id: `review-${this.now().toString(36)}-${(++this.seq).toString(36)}`, caller: env.callerId, generation: env.activationGeneration, createdAt: this.now() };
    this.items.set(full.id, full);
    return full;
  }

  get(env: ExecutionEnvelope, id: string): Review {
    this.prune();
    const r = this.items.get(id);
    if (!r || r.caller !== env.callerId || r.generation !== env.activationGeneration) throw new ProtocolError("InvalidRequest", "no such review (it may have expired, or belong to another caller or workspace activation)");
    return r;
  }

  /** Every caller's reviews, for the user-facing overview; never used by tool calls. */
  list(): Review[] {
    this.prune();
    return [...this.items.values()];
  }

  clear(): void {
    this.items.clear();
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const [id, r] of this.items) if (r.createdAt < cutoff) this.items.delete(id);
  }
}

/** The added lines (with their new line numbers) and the files of a unified diff. */
export function parseAdded(diff: string): { added: Map<string, Map<number, string>>; files: Review["files"] } {
  const parsed = readDiff(diff);
  return {
    added: new Map(parsed.filter((f) => f.hunks.length > 0).map((f) => [f.path, new Map(f.hunks.flatMap((h) => [...h]))])),
    files: parsed.map(({ path, status, binary }) => ({ path, status, binary })),
  };
}

const fid = (source: string, path: string, line: number, title: string): string => createHash("sha1").update(`${source}|${path}|${line}|${title.toLowerCase()}`).digest("hex").slice(0, 10);

/** Deterministic checks over the added lines. These are heuristics and are labelled static-only. */
export function staticFindings(r: Pick<Review, "added" | "files">): Finding[] {
  const out: Finding[] = [];
  const add = (severity: Severity, title: string, path: string, line: number, lineText: string | null, evidence: string, confidence: number): void =>
    void out.push({ id: fid("static", path, line, title), severity, title, path, line, confidence, evidence, source: "static", lineText });
  for (const f of r.files) {
    if (f.status !== "deleted" && isSensitivePath(f.path.split("/"))) add("P1", "A credential or local-state file is part of the change", f.path, 1, null, `${f.path} looks like a credential or local-state file`, 0.8);
  }
  for (const [path, lines] of r.added) {
    for (const [n, text] of lines) {
      if (/^(<{7}|={7}|>{7})( |$)/.test(text)) add("P0", "Unresolved merge conflict marker", path, n, text, "The line is a Git conflict marker.", 0.95);
      else if (maskSecrets(text, []) !== text) add("P0", "Text that looks like a credential is added", path, n, text, `Masked: ${maskSecrets(text, []).slice(0, 160)}`, 0.7);
      else if (/\bdebugger\s*;?\s*$/.test(text)) add("P2", "Leftover debugger statement", path, n, text, "A debugger statement stops execution when a debugger is attached.", 0.8);
    }
  }
  return out;
}

/**
 * Diagnostics on added lines of the reviewed files, as findings. They describe the text in the editor, so one counts only
 * where that text still is the reviewed line.
 */
async function diagnosticFindings(c: ToolCtx, r: Pick<Review, "added" | "rootUri">): Promise<Finding[]> {
  const out: Finding[] = [];
  const texts = new Map<string, string[]>();
  const base = folderBase(r.rootUri) + "/";
  for (const d of c.editor.diagnostics()) {
    if (!d.uri.startsWith(base)) continue;
    const rel = decodeURIComponent(d.uri.slice(base.length));
    const text = r.added.get(rel)?.get(d.line);
    if (text === undefined) continue;
    let now = texts.get(d.uri);
    if (!now) texts.set(d.uri, (now = await snapshot(c, d.uri).then((x) => textLines(x.text), () => [])));
    if (now[d.line - 1] !== text) continue;
    const severity: Severity = d.severity === "error" ? "P1" : d.severity === "warning" ? "P2" : "P3";
    const title = `${d.source ?? "diagnostic"}${d.code !== undefined ? ` ${d.code}` : ""}: ${d.message}`.slice(0, 200);
    out.push({ id: fid("static", rel, d.line, title), severity, title, path: rel, line: d.line, confidence: 0.9, evidence: `Reported by the editor's language tooling on an added line.`, source: "static", lineText: text });
  }
  return out;
}

const sourceOf = (a: Args, kind: "diff" | "commit" | "branch"): DiffSource => {
  if (kind === "commit") return { kind: "commit", rev: typeof a["rev"] === "string" ? a["rev"] : "HEAD" };
  if (kind === "branch") {
    if (typeof a["base"] !== "string") throw new ProtocolError("InvalidRequest", "base is required");
    return { kind: "branch", base: a["base"] };
  }
  const paths = Array.isArray(a["paths"]) ? (a["paths"] as unknown[]).map((p) => (typeof p === "string" ? splitRelative(p).join("/") : "")).filter(Boolean) : [];
  return { kind: "worktree", against: a["against"] === "index" || a["against"] === "staged" ? a["against"] : "head", paths };
};

const sortFindings = (f: Finding[]): Finding[] => [...f].sort((x, y) => ORDER.indexOf(x.severity) - ORDER.indexOf(y.severity) || y.confidence - x.confidence || x.path.localeCompare(y.path) || x.line - y.line);

/** Counts and mode of a review, without checking staleness (cheap, for overviews). */
export function reviewOverview(r: Review): Record<string, unknown> {
  const counts = Object.fromEntries(ORDER.map((s) => [s, r.findings.filter((f) => f.severity === s).length]));
  return { id: r.id, description: r.description, head: r.head?.slice(0, 10) ?? null, mode: "static-only", counts, createdAt: r.createdAt };
}

type Reviewed = Pick<Review, "added" | "files" | "unreviewed"> & { digest: string };

/**
 * Adds the new files Git does not track yet, as `git add` would. `budget` is what the diff left of the size limit. A file that
 * is not read is named in `unreviewed`; a credential file is only named, never read.
 */
async function addNewFiles(c: ToolCtx, cwd: string, root: number, paths: string[], budget: number, r: Reviewed): Promise<void> {
  const names = (await untracked(c, cwd)).filter((p) => paths.length === 0 || paths.some((f) => p === f || p.startsWith(`${f}/`)));
  const digest = createHash("sha256").update(r.digest);
  for (const [i, path] of names.entries()) {
    digest.update(`\0${path}\0`);
    if (isSensitivePath(path.split("/"))) {
      r.files.push({ path, status: "added", binary: false });
      continue;
    }
    const bytes = i < MAX_NEW_FILES ? await readNewFile(c, root, path, budget) : undefined;
    if (!bytes) {
      r.unreviewed.push(path);
      continue;
    }
    budget -= bytes.length;
    digest.update(bytes);
    const binary = bytes.subarray(0, 8000).includes(0);
    r.files.push({ path, status: "added", binary });
    if (!binary) r.added.set(path, new Map(textLines(new TextDecoder().decode(bytes)).map((l, n) => [n + 1, l])));
  }
  r.digest = digest.digest("hex");
}

async function readNewFile(c: ToolCtx, root: number, path: string, max: number): Promise<Uint8Array | undefined> {
  try {
    const t = await resolveTarget(c.files, c.roots, path, root, true);
    const s = await c.files.stat(t.uri);
    return s.kind === "file" && s.size <= max ? await c.files.readDisk(t.uri) : undefined;
  } catch {
    return undefined;
  }
}

/** `review_diff`, `review_commit`, `review_branch`: an immutable snapshot of the diff plus the static-only findings. */
export const reviewStart = (kind: "diff" | "commit" | "branch") => async (a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> => {
  const root = typeof a["root"] === "number" ? a["root"] : 0;
  const cwd = rootFsPath(c.roots, root);
  const rootUri = c.roots[root]!.uri;
  const source = sourceOf(a, kind);
  const d = await diffOf(c, cwd, source);
  const reviewed: Reviewed = { ...parseAdded(d.text), unreviewed: [], digest: createHash("sha256").update(d.text).digest("hex") };
  if (source.kind === "worktree" && source.against !== "staged") await addNewFiles(c, cwd, root, source.paths, MAX_DIFF - Buffer.byteLength(d.text), reviewed);
  if (reviewed.files.length === 0 && reviewed.unreviewed.length === 0) throw new ProtocolError("InvalidRequest", "there is nothing to review: the diff is empty");
  const { added, files, unreviewed, digest } = reviewed;
  const findings = sortFindings([...staticFindings({ added, files }), ...(await diagnosticFindings(c, { added, rootUri }))]);
  const review = c.reviews.create(env, { rootUri, source, description: d.description, head: d.head, diffDigest: digest.slice(0, 16), added, files, unreviewed, dropped: Math.max(0, findings.length - MAX_FINDINGS), findings: findings.slice(0, MAX_FINDINGS) });
  return summarize(review, c);
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The value below `v` at these keys (positions in a list too); undefined when the document is shaped otherwise there. */
function at(v: unknown, ...keys: string[]): unknown {
  for (const k of keys) v = typeof v === "object" && v !== null && Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined;
  return v;
}

/**
 * The path below the reviewed folder that a report's URI names; undefined when it lies outside or cannot be read. A file URI is
 * absolute and has to lie in the folder; anything else is relative to it.
 */
function reportedPath(uri: string, folder: string, files: ToolCtx["files"]): string | undefined {
  let rel: string;
  try {
    if (/^file:/i.test(uri)) return canonicalSegments(folder, fileURLToPath(uri), files.caseInsensitive, files.pathSep)?.join("/") || undefined;
    rel = decodeURIComponent(uri);
  } catch {
    if (/^file:/i.test(uri)) return undefined;
    rel = uri; // a tool that writes plain paths: a percent sign is part of the name
  }
  rel = rel.replace(/\\/g, "/");
  return /^[A-Za-z]:/.test(rel) || rel.split("/").some((p) => p === ".." || p === "") ? undefined : rel;
}

/** `review_import`: findings from a SARIF 2.1.0 report the caller supplies. Paths outside the workspace are dropped. */
export async function reviewImport(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  const folder = rootFsPath(c.roots, requireRootIndex(c.roots, r.rootUri)); // refused before anything is added to the review
  const raw = typeof a["sarif"] === "string" ? a["sarif"] : "";
  if (raw.length === 0 || raw.length > 1_000_000) throw new ProtocolError("InvalidRequest", "sarif must be a JSON document of at most 1 MB");
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new ProtocolError("InvalidRequest", "sarif is not valid JSON");
  }
  const runs = typeof doc === "object" && doc !== null && Array.isArray((doc as { runs?: unknown }).runs) ? ((doc as { runs: unknown[] }).runs) : undefined;
  if (!runs) throw new ProtocolError("InvalidRequest", "sarif has no runs");
  // Read to the end first, so that a report refused halfway adds nothing.
  const found: Finding[] = [];
  let dropped = 0;
  for (const [i, run] of runs.slice(0, 20).entries()) {
    if (!isRecord(run)) throw new ProtocolError("InvalidRequest", `sarif: run ${i + 1} is not an object`);
    const results = run["results"] ?? [];
    if (!Array.isArray(results)) throw new ProtocolError("InvalidRequest", `sarif: the results of run ${i + 1} are not a list`);
    const name = at(run, "tool", "driver", "name");
    const tool = (typeof name === "string" ? name : "external tool").slice(0, 60);
    for (const [j, x] of results.slice(0, 500).entries()) {
      if (!isRecord(x)) throw new ProtocolError("InvalidRequest", `sarif: result ${j + 1} of run ${i + 1} is not an object`);
      const loc = at(x, "locations", "0", "physicalLocation");
      const named = at(loc, "artifactLocation", "uri");
      const path = reportedPath(typeof named === "string" ? named : "", folder, c.files);
      const line = at(loc, "region", "startLine");
      if (!Number.isInteger(line) || (line as number) < 1 || path === undefined) {
        dropped++;
        continue;
      }
      const severity: Severity = x["level"] === "error" ? "P1" : x["level"] === "warning" ? "P2" : "P3";
      const rule = x["ruleId"];
      const message = at(x, "message", "text");
      const title = `${tool}${typeof rule === "string" && rule !== "" ? ` ${rule}` : ""}: ${typeof message === "string" ? message : "finding"}`.slice(0, 200);
      found.push({ id: fid("imported", path, line as number, title), severity, title, path, line: line as number, confidence: 0.6, evidence: `Imported from ${tool}; not verified by CodeMCP.`, source: "imported", lineText: r.added.get(path)?.get(line as number) ?? null });
    }
  }
  const imported = Math.min(found.length, Math.max(0, MAX_FINDINGS - r.findings.length));
  r.dropped += found.length - imported;
  r.findings = sortFindings([...r.findings, ...found.slice(0, imported)]);
  const s = await summarize(r, c);
  return { ...s, structuredContent: { ...s.structuredContent, imported, droppedLocations: dropped } };
}

/** Merges duplicates (same place and title) and contradictory severities (the more severe wins). */
export function mergeFindings(list: Finding[]): { findings: Finding[]; merged: number } {
  const byPlace = new Map<string, Finding>();
  let merged = 0;
  for (const f of sortFindings(list)) {
    const key = `${f.path}:${f.line}:${f.title.toLowerCase().replace(/\s+/g, " ")}`;
    const prior = byPlace.get(key);
    if (prior) {
      merged++;
      prior.confidence = Math.max(prior.confidence, f.confidence);
      continue;
    }
    byPlace.set(key, { ...f });
  }
  return { findings: sortFindings([...byPlace.values()]), merged };
}

/**
 * Lines of a reviewed file as they are now in the place that was reviewed: the index for staged changes, the file on disk for the
 * working tree. Undefined when the file is not there.
 */
async function currentLines(c: ToolCtx, root: number, source: DiffSource & { kind: "worktree" }, path: string): Promise<string[] | undefined> {
  try {
    if (source.against === "staged") {
      const r = await runGitRaw(["--no-pager", "cat-file", "blob", `:./${path}`], rootFsPath(c.roots, root), c.signal);
      return r.code === 0 ? textLines(r.stdout.toString("utf8")) : undefined;
    }
    const t = await resolveTarget(c.files, c.roots, path, root, true);
    return textLines(new TextDecoder().decode(await c.files.readDisk(t.uri)));
  } catch {
    if (c.signal.aborted) throw new ProtocolError("Cancelled", "the review was cancelled");
    return undefined;
  }
}

const named = (paths: string[]): string => `${paths.slice(0, MAX_NAMED).join(", ")}${paths.length > MAX_NAMED ? ` and ${paths.length - MAX_NAMED} more` : ""}`;

async function summarize(r: Review, c: ToolCtx): Promise<ToolResult> {
  const root = requireRootIndex(c.roots, r.rootUri);
  const { findings, merged } = mergeFindings(r.findings);
  const { source } = r;
  const current = new Map<string, string[] | undefined>();
  const out: (Finding & { stale: boolean })[] = [];
  for (const f of findings) {
    let stale = false;
    // A commit or a branch never changes under its review; only the index and the working tree can move on.
    if (source.kind === "worktree" && f.lineText !== null) {
      if (!current.has(f.path)) current.set(f.path, await currentLines(c, root, source, f.path));
      stale = current.get(f.path)?.[f.line - 1] !== f.lineText;
    }
    // What leaves this host is masked: a review must not become a way to read a credential back out of the diff.
    const m = (t: string): string => maskSecrets(t, []);
    out.push({ ...f, stale, title: m(f.title), evidence: m(f.evidence), lineText: f.lineText === null ? null : m(f.lineText) });
  }
  const live = out.filter((f) => !f.stale);
  const blocks = (f: Finding): boolean => f.severity === "P0" || f.severity === "P1";
  const outdated = out.filter((f) => f.stale && blocks(f)).length;
  const verdict = live.some(blocks) ? "blocking" : outdated > 0 ? "outdated" : r.unreviewed.length > 0 || r.dropped > 0 ? "incomplete" : live.some((f) => f.severity === "P2") ? "attention" : "clean";
  const unsaved = source.kind === "worktree" && source.against !== "staged" ? unsavedPaths(c, root, r.files.map((f) => f.path), source.paths) : [];
  const problems = [
    ...(outdated > 0 ? [`${outdated} P0 or P1 finding(s) are stale: the lines changed or moved, which does not prove they were fixed. Start a new review.`] : []),
    ...(r.unreviewed.length > 0 ? [`${r.unreviewed.length} new file(s) were not reviewed (over the 2 MB limit of a review, unreadable or not a plain file): ${named(r.unreviewed)}`] : []),
    ...(r.dropped > 0 ? [`${r.dropped} finding(s) beyond the first ${MAX_FINDINGS} are not listed`] : []),
    ...(unsaved.length > 0 ? [`Unsaved changes in the editor are not part of this review: ${named(unsaved)}`] : []),
  ];
  const note = "Static-only: deterministic checks over added lines and editor diagnostics. No model reviewed this change; 'clean' means these checks found nothing.";
  const counts = Object.fromEntries(ORDER.map((s) => [s, live.filter((f) => f.severity === s).length]));
  return {
    content: [{ type: "text", text: `Review ${r.id} (${r.description}): ${verdict}. ${ORDER.map((s) => `${s}:${String(counts[s])}`).join(" ")}${out.length - live.length > 0 ? `, ${out.length - live.length} stale` : ""}. ${note}${problems.map((p) => `\nProblem: ${p}`).join("")}\n\n${out.map((f) => `${f.severity} ${f.path}:${f.line}${f.stale ? " (stale)" : ""} ${f.title} [${f.source}, confidence ${f.confidence}]`).join("\n")}` }],
    structuredContent: { reviewId: r.id, verdict, mode: "static-only", note, problems, unreviewed: r.unreviewed.slice(0, 500), unsaved, snapshot: { description: r.description, head: r.head, diffDigest: r.diffDigest, files: r.files }, counts, findings: out, mergedDuplicates: merged },
  };
}

/** `review_status`: the current findings, checked again against what was reviewed as it is now. */
export async function reviewStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  return summarize(r, c);
}
