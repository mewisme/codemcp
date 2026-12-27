import { createHash } from "node:crypto";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { proposalFromEdits, snapshot } from "./edit.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { requireRootIndex } from "./roots.js";
import { diffOf, type DiffSource } from "./gitops.js";
import { maskSecrets } from "./redact.js";

type Args = Record<string, unknown>;
export type CallTool = (tool: string, args: Args) => Promise<ToolResult>;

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
  /** How the finding came to be: this host's static checks, a reviewer agent or an imported report. */
  source: "static" | "agent" | "imported";
  /** The text of the line at the time of the review; used to notice later edits. */
  lineText: string | null;
  suggestion?: string | undefined;
  fix?: { oldText: string; newText: string } | undefined;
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
  /** The reviewed diff itself: reviewers get exactly this text. */
  diffText: string;
  /** Added lines of the reviewed diff: path → line number → text. */
  added: Map<string, Map<number, string>>;
  files: { path: string; status: "added" | "deleted" | "modified"; binary: boolean }[];
  findings: Finding[];
  assist: { agentId: string; collected: boolean; error?: string }[];
  problems: string[];
}

const TTL_MS = 60 * 60_000;
const MAX_REVIEWS = 20;
const MAX_FINDINGS = 200;
const CHUNK_BYTES = 60_000;
const MAX_REVIEWERS = 4;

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

/** Counts and mode of a review, without checking staleness or collecting reviewers (cheap, for overviews). */
export function reviewOverview(r: Review): Record<string, unknown> {
  const counts = Object.fromEntries(ORDER.map((s) => [s, r.findings.filter((f) => f.severity === s).length]));
  return { id: r.id, description: r.description, head: r.head?.slice(0, 10) ?? null, mode: r.assist.length === 0 ? "static-only" : "model-assisted", counts, reviewers: { started: r.assist.length, collected: r.assist.filter((a) => a.collected).length, failed: r.assist.filter((a) => a.error !== undefined).length }, createdAt: r.createdAt };
}

/** `review_diff`, `review_commit`, `review_branch`: an immutable snapshot of the diff plus the static-only findings. */
export const reviewStart = (kind: "diff" | "commit" | "branch") => async (a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> => {
  const root = typeof a["root"] === "number" ? a["root"] : 0;
  const cwd = rootFsPath(c.roots, root);
  const rootUri = c.roots[root]!.uri;
  const d = await diffOf(c, cwd, sourceOf(a, kind));
  if (d.text.trim() === "") throw new ProtocolError("InvalidRequest", "there is nothing to review: the diff is empty");
  const { added, files } = parseAdded(d.text);
  const base = { rootUri, description: d.description, head: d.head, diffDigest: createHash("sha256").update(d.text).digest("hex").slice(0, 16), diffText: d.text, added, files, assist: [], problems: [] as string[] };
  const findings = sortFindings([...staticFindings({ added, files }), ...diagnosticFindings(c, { added, rootUri })]).slice(0, MAX_FINDINGS);
  const review = c.reviews.create(env, { ...base, findings });
  return summarize(review, env, c, false);
};

const FINDING_SCHEMA = {
  type: "object",
  required: ["findings"],
  additionalProperties: false,
  properties: {
    findings: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        required: ["severity", "title", "path", "line", "confidence", "evidence"],
        additionalProperties: false,
        properties: {
          severity: { enum: ORDER },
          title: { type: "string", minLength: 1, maxLength: 200 },
          path: { type: "string", minLength: 1, maxLength: 512 },
          line: { type: "integer", minimum: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          evidence: { type: "string", minLength: 1, maxLength: 1000 },
          suggestion: { type: "string", maxLength: 1000 },
          fix: { type: "object", required: ["oldText", "newText"], additionalProperties: false, properties: { oldText: { type: "string", minLength: 1, maxLength: 2000 }, newText: { type: "string", maxLength: 2000 } } },
        },
      },
    },
  },
};

const INSTRUCTIONS = "You review a code change. Report only real problems in the ADDED lines of the diff below: bugs, security issues, data loss, broken contracts. Rank each P0 (must fix before merge: data loss, security, crash), P1 (likely bug), P2 (should fix), P3 (minor). Give the file path and the new-side line number of an added line, your confidence and the evidence from the diff. Do not report style, and do not invent problems: an empty list is a valid answer. A fix is optional and must quote the exact existing text (oldText) that appears once in the file.";

function chunks(diff: string): string[] {
  const parts = diff.split(/^(?=diff --git )/m).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur !== "" && cur.length + p.length > CHUNK_BYTES) {
      out.push(cur);
      cur = "";
    }
    cur += p.length > CHUNK_BYTES ? `${p.slice(0, CHUNK_BYTES)}\n[file diff truncated for review]\n` : p;
  }
  if (cur !== "") out.push(cur);
  return out.slice(0, MAX_REVIEWERS);
}

/**
 * `review_assist`: creates browser chat tasks that ask a chat backend to review the snapshot. The masked diff is the text the
 * PERSON sends in a private chat and the person hands the reply back; nothing is sent by this code. Never invents a review.
 */
export async function reviewAssist(a: Args, c: ToolCtx, env: ExecutionEnvelope, call: CallTool): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  if (r.assist.length > 0) throw new ProtocolError("Conflict", "reviewer agents were already started for this review");
  requireRootIndex(c.roots, r.rootUri); // refused before a reviewer is created, not after
  const backend = typeof a["backend"] === "string" ? a["backend"] : "";
  if (backend === "") throw new ProtocolError("InvalidRequest", "backend is required (chatgpt-web)");
  const focus = typeof a["focus"] === "string" ? a["focus"].trim().slice(0, 500) : "";
  for (const part of chunks(maskSecrets(r.diffText, []))) {
    // The focus (the caller's own words) is the last paragraph; everything before it is fixed instructions and data.
    const prompt = `${INSTRUCTIONS}\n\n${part}\n\n${focus !== "" ? focus : "Answer with the findings JSON only."}`;
    try {
      const spawned = (await call("agent_spawn", { backend, prompt, outputSchema: FINDING_SCHEMA })).structuredContent;
      r.assist.push({ agentId: String(spawned["agentId"]), collected: false });
    } catch (e) {
      if (r.assist.length === 0) throw e;
      r.problems.push(`a reviewer task could not be created: ${e instanceof Error ? e.message.slice(0, 160) : "error"}`);
      break;
    }
  }
  return summarize(r, env, c, false);
}

interface AgentFinding {
  severity: Severity;
  title: string;
  path: string;
  line: number;
  confidence: number;
  evidence: string;
  suggestion?: string;
  fix?: { oldText: string; newText: string };
}

const isAgentFinding = (v: unknown): v is AgentFinding => {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return ORDER.includes(o["severity"] as Severity) && typeof o["title"] === "string" && typeof o["path"] === "string" && Number.isInteger(o["line"]) && typeof o["confidence"] === "number" && typeof o["evidence"] === "string";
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
  const s = await summarize(r, env, c, false);
  return { ...s, structuredContent: { ...s.structuredContent, imported, droppedLocations: dropped } };
}

async function collect(r: Review, call: CallTool): Promise<void> {
  for (const ag of r.assist) {
    if (ag.collected) continue;
    let a: Args;
    try {
      a = (await call("agent_get", { agentId: ag.agentId })).structuredContent;
    } catch {
      ag.collected = true;
      ag.error = "the reviewer agent is no longer available";
      continue;
    }
    const state = String(a["state"]);
    if (["queued", "starting", "working", "awaiting_login", "needs_user_action"].includes(state)) continue;
    ag.collected = true;
    const parsed = typeof a["resultJson"] === "object" && a["resultJson"] !== null ? (a["resultJson"] as { findings?: unknown[] }).findings : undefined;
    if (!Array.isArray(parsed)) {
      ag.error = `the reviewer ended ${state} without a valid findings document`;
      continue;
    }
    for (const f of parsed) {
      if (!isAgentFinding(f)) continue;
      const lines = r.added.get(f.path);
      const text = lines?.get(f.line);
      if (text === undefined) {
        r.problems.push(`dropped an agent finding at ${f.path}:${f.line}: not an added line of the reviewed diff`);
        continue;
      }
      if (r.findings.length >= MAX_FINDINGS) break;
      r.findings.push({ id: fid("agent", f.path, f.line, f.title), severity: f.severity, title: f.title, path: f.path, line: f.line, confidence: f.confidence, evidence: f.evidence, source: "agent", lineText: text, suggestion: f.suggestion, fix: f.fix });
    }
    // an idle reviewer holds a session; it has delivered, so close it
    if (state === "idle") await call("agent_cancel", { agentId: ag.agentId }).catch(() => undefined);
  }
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
      prior.fix ??= f.fix;
      prior.suggestion ??= f.suggestion;
      continue;
    }
    byPlace.set(key, { ...f });
  }
  return { findings: sortFindings([...byPlace.values()]), merged };
}

async function summarize(r: Review, env: ExecutionEnvelope, c: ToolCtx, withAgents: boolean, call?: CallTool): Promise<ToolResult> {
  if (withAgents && call) await collect(r, call);
  const root = requireRootIndex(c.roots, r.rootUri);
  const { findings, merged } = mergeFindings(r.findings);
  const out: (Finding & { stale: boolean; fixProposalId?: string; fixStatus?: string })[] = [];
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
    const item: (typeof out)[number] = { ...f, stale };
    if (f.fix && !stale) {
      try {
        const t = await resolveTarget(c.files, c.roots, f.path, root, false);
        const text = (await snapshot(c, t.uri)).text;
        const at = text.indexOf(f.fix.oldText);
        if (at < 0 || text.indexOf(f.fix.oldText, at + 1) >= 0) item.fixStatus = at < 0 ? "unverified: the text to replace is not in the file" : "unverified: the text to replace is ambiguous";
        else {
          const p = await proposalFromEdits(c, env, "review-fix", [{ uri: t.uri, edits: [{ start: at, end: at + f.fix.oldText.length, newText: f.fix.newText }], baseText: text }]);
          item.fixProposalId = String(p.structuredContent["proposalId"]);
          item.fixStatus = "proposal created; apply with edit_apply";
        }
      } catch {
        item.fixStatus = "unverified: the proposal could not be built";
      }
    }
    delete (item as { fix?: unknown }).fix;
    // What leaves this host is masked: a review must not become a way to read a credential back out of the diff.
    const m = (t: string): string => maskSecrets(t, []);
    out.push({ ...item, title: m(item.title), evidence: m(item.evidence), lineText: item.lineText === null ? null : m(item.lineText), ...(item.suggestion !== undefined ? { suggestion: m(item.suggestion) } : {}) });
  }
  const live = out.filter((f) => !f.stale);
  const running = r.assist.some((x) => !x.collected);
  const mode = r.assist.length === 0 ? "static-only" : "model-assisted";
  const incomplete = r.assist.some((x) => x.error !== undefined);
  const verdict = running ? "pending" : live.some((f) => f.severity === "P0" || f.severity === "P1") ? "blocking" : incomplete ? "incomplete" : live.some((f) => f.severity === "P2") ? "attention" : "clean";
  const note = mode === "static-only" ? "Static-only: deterministic checks over added lines and editor diagnostics. No model reviewed this change; 'clean' means these checks found nothing." : "Model-assisted: reviewer agents ran over the snapshot; their findings are checked against the added lines before being shown.";
  const counts = Object.fromEntries(ORDER.map((s) => [s, live.filter((f) => f.severity === s).length]));
  return {
    content: [{ type: "text", text: `Review ${r.id} (${r.description}): ${verdict}. ${ORDER.map((s) => `${s}:${String(counts[s])}`).join(" ")}${out.length - live.length > 0 ? `, ${out.length - live.length} stale` : ""}. ${note}\n\n${out.map((f) => `${f.severity} ${f.path}:${f.line}${f.stale ? " (stale)" : ""} ${f.title} [${f.source}, confidence ${f.confidence}]`).join("\n")}` }],
    structuredContent: { reviewId: r.id, verdict, mode, note, snapshot: { description: r.description, head: r.head, diffDigest: r.diffDigest, files: r.files }, counts, findings: out, mergedDuplicates: merged, reviewers: r.assist.map((x) => ({ agentId: x.agentId, collected: x.collected, error: x.error })), problems: r.problems },
  };
}

/** `review_status`: the current findings (collecting finished reviewers), checked again against the files as they are now. */
export async function reviewStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope, call: CallTool): Promise<ToolResult> {
  const r = c.reviews.get(env, typeof a["reviewId"] === "string" ? a["reviewId"] : "");
  return summarize(r, env, c, true, call);
}
