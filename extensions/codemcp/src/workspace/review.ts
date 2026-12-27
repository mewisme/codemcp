import { createHash } from "node:crypto";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { snapshot } from "./edit.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { requireRootIndex } from "./roots.js";
import { diffOf, type DiffSource } from "./gitops.js";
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
  /** The text of the line at the time of the review; used to notice later edits. */
  lineText: string | null;
}

interface Review {
  id: string;
  caller: string;
  generation: number;
  /** URI of the reviewed folder: the review's paths are relative to it, wherever it is listed now. */
  rootUri: string;
  createdAt: number;
  description: string;
  head: string | null;
  diffDigest: string;
  /** Added lines of the reviewed diff: path → line number → text. */
  added: Map<string, Map<number, string>>;
  files: { path: string; status: "added" | "deleted" | "modified"; binary: boolean }[];
  findings: Finding[];
}

const TTL_MS = 60 * 60_000;
const MAX_REVIEWS = 20;
const MAX_FINDINGS = 200;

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

const unquote = (p: string): string => (p.startsWith('"') ? (JSON.parse(p) as string) : p);

/** The added lines (with their new line numbers) and the files of a unified diff. */
export function parseAdded(diff: string): { added: Map<string, Map<number, string>>; files: Review["files"] } {
  const added = new Map<string, Map<number, string>>();
  const files: Review["files"] = [];
  let cur: Map<number, string> | undefined;
  let line = 0;
  let pending: { path: string; status: "added" | "deleted" | "modified"; binary: boolean } | undefined;
  const flush = (): void => {
    if (pending) files.push(pending);
    pending = undefined;
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flush();
      cur = undefined;
      const m = /^diff --git (?:"a\/.*"|a\/\S+) ((?:"b\/.*")|b\/.+)$/.exec(raw);
      const path = m ? unquote(m[1]!).replace(/^b\//, "") : "";
      pending = { path, status: "modified", binary: false };
    } else if (pending && raw.startsWith("new file mode")) pending.status = "added";
    else if (pending && raw.startsWith("deleted file mode")) pending.status = "deleted";
    else if (pending && (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch"))) pending.binary = true;
    else if (raw.startsWith("@@ ")) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      line = h ? Number(h[1]) : 0;
      if (pending && !cur) {
        cur = new Map();
        added.set(pending.path, cur);
      }
    } else if (cur && line > 0) {
      if (raw.startsWith("+") && !raw.startsWith("+++")) cur.set(line++, raw.slice(1));
      else if (raw.startsWith(" ")) line++;
    }
  }
  flush();
  return { added, files: files.filter((f) => f.path !== "") };
}

const fid = (source: string, path: string, line: number, title: string): string => createHash("sha1").update(`${source}|${path}|${line}|${title.toLowerCase()}`).digest("hex").slice(0, 10);

/** Deterministic checks over the added lines. These are heuristics and are labelled static-only. */
export function staticFindings(r: Pick<Review, "added" | "files">): Finding[] {
  const out: Finding[] = [];
  const add = (severity: Severity, title: string, path: string, line: number, lineText: string, evidence: string, confidence: number): void =>
    void out.push({ id: fid("static", path, line, title), severity, title, path, line, confidence, evidence, source: "static", lineText });
  for (const f of r.files) {
    if (f.status !== "deleted" && isSensitivePath(splitRelative(f.path))) add("P1", "A credential or local-state file is part of the change", f.path, 1, "", `${f.path} looks like a credential or local-state file`, 0.8);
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

/** Diagnostics on added lines of the reviewed files, as findings. */
export function diagnosticFindings(c: ToolCtx, r: Pick<Review, "added" | "rootUri">): Finding[] {
  const out: Finding[] = [];
  const base = r.rootUri.replace(/\/+$/, "") + "/";
  for (const d of c.editor.diagnostics()) {
    if (!d.uri.startsWith(base)) continue;
    const rel = decodeURIComponent(d.uri.slice(base.length));
    const text = r.added.get(rel)?.get(d.line);
    if (text === undefined) continue;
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

/** `review_diff`, `review_commit`, `review_branch`: an immutable snapshot of the diff plus the static-only findings. */
export const reviewStart = (kind: "diff" | "commit" | "branch") => async (a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> => {
  const root = typeof a["root"] === "number" ? a["root"] : 0;
  const cwd = rootFsPath(c.roots, root);
  const rootUri = c.roots[root]!.uri;
  const d = await diffOf(c, cwd, sourceOf(a, kind));
  if (d.text.trim() === "") throw new ProtocolError("InvalidRequest", "there is nothing to review: the diff is empty");
  const { added, files } = parseAdded(d.text);
  const base = { rootUri, description: d.description, head: d.head, diffDigest: createHash("sha256").update(d.text).digest("hex").slice(0, 16), added, files };
  const findings = sortFindings([...staticFindings({ added, files }), ...diagnosticFindings(c, { added, rootUri })]).slice(0, MAX_FINDINGS);
  const review = c.reviews.create(env, { ...base, findings });
  return summarize(review, c);
};

/** `review_import`: findings from a SARIF 2.1.0 report the caller supplies. Paths outside the workspace are dropped. */
export async function reviewImport(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  requireRootIndex(c.roots, r.rootUri); // refused before anything is added to the review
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
  let imported = 0;
  let dropped = 0;
  for (const run of runs.slice(0, 20)) {
    const tool = String(((run as { tool?: { driver?: { name?: unknown } } }).tool?.driver?.name) ?? "external tool").slice(0, 60);
    for (const res of (((run as { results?: unknown[] }).results) ?? []).slice(0, 500)) {
      const x = res as { level?: string; message?: { text?: string }; ruleId?: string; locations?: { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number } } }[] };
      const loc = x.locations?.[0]?.physicalLocation;
      const uri = loc?.artifactLocation?.uri ?? "";
      const line = loc?.region?.startLine;
      const rel = uri.replace(/^file:\/\/\//, "").replace(/\\/g, "/");
      const parts = rel.split("/");
      if (!Number.isInteger(line) || (line as number) < 1 || rel === "" || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || parts.some((p) => p === ".." || p === "")) {
        dropped++;
        continue;
      }
      const severity: Severity = x.level === "error" ? "P1" : x.level === "warning" ? "P2" : "P3";
      const title = `${tool}${x.ruleId ? ` ${x.ruleId}` : ""}: ${String(x.message?.text ?? "finding")}`.slice(0, 200);
      if (r.findings.length >= MAX_FINDINGS) break;
      r.findings.push({ id: fid("imported", rel, line as number, title), severity, title, path: parts.join("/"), line: line as number, confidence: 0.6, evidence: `Imported from ${tool}; not verified by CodeMCP.`, source: "imported", lineText: r.added.get(parts.join("/"))?.get(line as number) ?? null });
      imported++;
    }
  }
  r.findings = sortFindings(r.findings);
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

async function summarize(r: Review, c: ToolCtx): Promise<ToolResult> {
  const root = requireRootIndex(c.roots, r.rootUri);
  const { findings, merged } = mergeFindings(r.findings);
  const out: (Finding & { stale: boolean })[] = [];
  for (const f of findings) {
    let stale = false;
    if (f.lineText !== null) {
      try {
        const t = await resolveTarget(c.files, c.roots, f.path, root, false);
        const now = (await snapshot(c, t.uri)).text.split(/\r?\n/)[f.line - 1];
        stale = now !== f.lineText;
      } catch {
        stale = true;
      }
    }
    // What leaves this host is masked: a review must not become a way to read a credential back out of the diff.
    const m = (t: string): string => maskSecrets(t, []);
    out.push({ ...f, stale, title: m(f.title), evidence: m(f.evidence), lineText: f.lineText === null ? null : m(f.lineText) });
  }
  const live = out.filter((f) => !f.stale);
  const verdict = live.some((f) => f.severity === "P0" || f.severity === "P1") ? "blocking" : live.some((f) => f.severity === "P2") ? "attention" : "clean";
  const note = "Static-only: deterministic checks over added lines and editor diagnostics. No model reviewed this change; 'clean' means these checks found nothing.";
  const counts = Object.fromEntries(ORDER.map((s) => [s, live.filter((f) => f.severity === s).length]));
  return {
    content: [{ type: "text", text: `Review ${r.id} (${r.description}): ${verdict}. ${ORDER.map((s) => `${s}:${String(counts[s])}`).join(" ")}${out.length - live.length > 0 ? `, ${out.length - live.length} stale` : ""}. ${note}\n\n${out.map((f) => `${f.severity} ${f.path}:${f.line}${f.stale ? " (stale)" : ""} ${f.title} [${f.source}, confidence ${f.confidence}]`).join("\n")}` }],
    structuredContent: { reviewId: r.id, verdict, mode: "static-only", note, snapshot: { description: r.description, head: r.head, diffDigest: r.diffDigest, files: r.files }, counts, findings: out, mergedDuplicates: merged },
  };
}

/** `review_status`: the current findings, checked again against the files as they are now. */
export async function reviewStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  return summarize(r, c);
}
