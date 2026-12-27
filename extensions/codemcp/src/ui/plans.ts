// Work plans as the editor shows them: the shapes of the plan store's answers (`plans.call` of the workspace host acts as the
// signed-in user), the plan-mode sessions of the gateway (`plansession.*`), and the rules around them. Free of `vscode` so it is
// testable. Every answer is parsed field by field: whatever does not have the expected shape is dropped, never guessed.
import { ProtocolError } from "@codemcp/protocol";

/** `plan-` and 12 lower-case hex digits, as the store mints them. */
export const PLAN_ID = /^plan-[0-9a-f]{12}$/;
export const isPlanId = (v: unknown): v is string => typeof v === "string" && PLAN_ID.test(v);
/** Ids of ledger items (decisions, steps) and of comments. */
export const ITEM_ID = /^[A-Za-z0-9._-]{1,40}$/;
/** A comment id is whatever the store minted; only its safe shape is checked here. */
export const COMMENT_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** The opaque, masked handle of a plan-mode session as the gateway lists it. */
export const SESSION_HANDLE = /^[A-Za-z0-9._:-]{1,80}$/;

export const PLAN_STATUSES = ["draft", "in_review", "approved", "archived"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export interface PlanApproval { revision: number; ledgerVersion: number; bodyHash: string; ledgerHash: string; approvedAtUnixMs: number; approvedBy: string }

export interface PlanSummary {
  planId: string;
  title: string;
  status: PlanStatus;
  archived: boolean;
  revision: number;
  ledgerVersion: number;
  approved: PlanApproval | null;
  hasNewerDraft: boolean;
  progress: { done: number; total: number } | null;
  /** While the plan is in review: the `handle` of the plan-mode session that submitted it (a `plansession.list` row), else null. */
  submittedSessionHandle: string | null;
  createdBy: string;
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
  /** The folder whose own store holds the plan; absent for a workspace plan. */
  project?: string;
}

export interface LedgerDecision { id: string; decision: string; why: string; rejectedAlternatives: string[]; source: string }
export interface LedgerOpenItem { id: string; text: string; blocking: boolean; recommendedDefault?: string }
export interface LedgerStep { id: string; title: string; description?: string; dependsOn: string[]; parallelizable: boolean; acceptanceCriteria: string[]; verification: { type: string; value: string }[] }
export interface Ledger {
  goal: { text: string; successCriteria: string[] };
  constraints: { fixed: string[]; userSet: string[] };
  lockedDecisions: LedgerDecision[];
  openItems: LedgerOpenItem[];
  assumptions: { text: string; tag: string }[];
  risks: { risk: string; mitigation: string }[];
  sources: { url: string; readOn: string; supports: string; tag: string }[];
  steps: LedgerStep[];
}

export interface PlanRead {
  plan: PlanSummary;
  revision: number;
  body: string;
  bodyHash: string;
  bodyBytes: number;
  ledgerVersion: number;
  ledger: Ledger;
  ledgerHash: string;
  author: string;
  createdAtUnixMs: number;
}

export interface Finding { code: string; message: string; where?: string }
export interface PlanLint { errors: Finding[]; warnings: Finding[]; ok: boolean }
export interface PlanStatusLine { locked: number; open: number; blocking: number; next: string; line: string }
export interface PlanComment { commentId: string; revision: number; anchor?: { line?: number; text?: string }; text: string; author: string; createdAtUnixMs: number; resolved: boolean }
export interface PlanHistory {
  revisions: { revision: number; bodyHash: string; author: string; createdAtUnixMs: number; note?: string }[];
  ledgerVersions: { version: number; ledgerHash: string; author: string; createdAtUnixMs: number }[];
  events: { kind: string; at: number; actor: string; detail: string }[];
}
export interface PlanProgress {
  progressVersion: number;
  steps: { id: string; state: string; evidence?: string }[];
  completion: { outcome: string; summary: string; at: number; attested: boolean } | null;
}

/** Everything the detail view of one plan shows, as of one read. */
export interface PlanDetail {
  read: PlanRead;
  history: PlanHistory;
  comments: PlanComment[];
  lint: PlanLint;
  status: PlanStatusLine;
  /** The approved revision, when the plan has one (what the implementor is told to read). */
  approved?: PlanRead;
  progress?: PlanProgress;
}

export const SESSION_STATES = ["planning", "enrolled", "awaiting-enrollment"] as const;
export type SessionState = (typeof SESSION_STATES)[number];
export interface PlanSession {
  handle: string;
  principal: string;
  transport: string;
  workspace: string;
  state: SessionState;
  main: boolean;
  stamped: boolean;
  enteredAtUnixMs: number;
  lastSeenUnixMs: number;
  idleExpiresAtUnixMs: number;
}

// ------------------------------------------------------------------------------------------------ parsing

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
const each = <T>(v: unknown, f: (r: Record<string, unknown>) => T | undefined): T[] => list(v).flatMap((x) => { const r = rec(x); const out = r ? f(r) : undefined; return out === undefined ? [] : [out]; });

function parseApproval(v: unknown): PlanApproval | null {
  const r = rec(v);
  if (!r) return null;
  return { revision: num(r["revision"]), ledgerVersion: num(r["ledgerVersion"]), bodyHash: str(r["bodyHash"]), ledgerHash: str(r["ledgerHash"]), approvedAtUnixMs: num(r["approvedAtUnixMs"]), approvedBy: str(r["approvedBy"]) };
}

export function parseSummary(v: unknown): PlanSummary | undefined {
  const r = rec(v);
  if (!r || !isPlanId(r["planId"]) || typeof r["title"] !== "string") return undefined;
  const status = (PLAN_STATUSES as readonly unknown[]).includes(r["status"]) ? (r["status"] as PlanStatus) : undefined;
  if (status === undefined) return undefined;
  const p = rec(r["progress"]);
  return {
    planId: r["planId"], title: r["title"], status, archived: r["archived"] === true, revision: num(r["revision"]), ledgerVersion: num(r["ledgerVersion"]),
    approved: parseApproval(r["approved"]), hasNewerDraft: r["hasNewerDraft"] === true, progress: p ? { done: num(p["done"]), total: num(p["total"]) } : null,
    submittedSessionHandle: typeof r["submittedSessionHandle"] === "string" && SESSION_HANDLE.test(r["submittedSessionHandle"]) ? r["submittedSessionHandle"] : null,
    ...(typeof r["project"] === "string" ? { project: r["project"] } : {}),
    createdBy: str(r["createdBy"]), createdAtUnixMs: num(r["createdAtUnixMs"]), updatedAtUnixMs: num(r["updatedAtUnixMs"]),
  };
}

export function parsePlanList(v: unknown): PlanSummary[] | undefined {
  const r = rec(v);
  if (!r || !Array.isArray(r["plans"])) return undefined;
  return each(r["plans"], (x) => parseSummary(x));
}

export function parseLedger(v: unknown): Ledger {
  const r = rec(v) ?? {};
  const goal = rec(r["goal"]) ?? {};
  const constraints = rec(r["constraints"]) ?? {};
  return {
    goal: { text: str(goal["text"]), successCriteria: strings(goal["successCriteria"]) },
    constraints: { fixed: strings(constraints["fixed"]), userSet: strings(constraints["userSet"]) },
    lockedDecisions: each(r["lockedDecisions"], (d) => ({ id: str(d["id"]), decision: str(d["decision"]), why: str(d["why"]), rejectedAlternatives: strings(d["rejectedAlternatives"]), source: str(d["source"]) })),
    openItems: each(r["openItems"], (o) => ({ id: str(o["id"]), text: str(o["text"]), blocking: o["blocking"] === true, ...(typeof o["recommendedDefault"] === "string" ? { recommendedDefault: o["recommendedDefault"] } : {}) })),
    assumptions: each(r["assumptions"], (a) => ({ text: str(a["text"]), tag: str(a["tag"]) })),
    risks: each(r["risks"], (k) => ({ risk: str(k["risk"]), mitigation: str(k["mitigation"]) })),
    sources: each(r["sources"], (s) => ({ url: str(s["url"]), readOn: str(s["readOn"]), supports: str(s["supports"]), tag: str(s["tag"]) })),
    steps: each(r["steps"], (s) => ({
      id: str(s["id"]), title: str(s["title"]), ...(typeof s["description"] === "string" ? { description: s["description"] } : {}), dependsOn: strings(s["dependsOn"]), parallelizable: s["parallelizable"] === true,
      acceptanceCriteria: strings(s["acceptanceCriteria"]), verification: each(s["verification"], (x) => ({ type: str(x["type"]), value: str(x["value"]) })),
    })),
  };
}

export function parsePlanRead(v: unknown): PlanRead | undefined {
  const r = rec(v);
  const plan = r ? parseSummary(r["plan"]) : undefined;
  if (!r || !plan || typeof r["body"] !== "string" || typeof r["bodyHash"] !== "string" || typeof r["ledgerHash"] !== "string") return undefined;
  return {
    plan, revision: num(r["revision"]), body: r["body"], bodyHash: r["bodyHash"], bodyBytes: num(r["bodyBytes"], Buffer.byteLength(r["body"], "utf8")), ledgerVersion: num(r["ledgerVersion"]),
    ledger: parseLedger(r["ledger"]), ledgerHash: r["ledgerHash"], author: str(r["author"]), createdAtUnixMs: num(r["createdAtUnixMs"]),
  };
}

const finding = (r: Record<string, unknown>): Finding | undefined => (typeof r["code"] === "string" && typeof r["message"] === "string" ? { code: r["code"], message: r["message"], ...(typeof r["where"] === "string" ? { where: r["where"] } : {}) } : undefined);

export function parseLint(v: unknown): PlanLint | undefined {
  const r = rec(v);
  if (!r || !Array.isArray(r["errors"]) || !Array.isArray(r["warnings"])) return undefined;
  return { errors: each(r["errors"], finding), warnings: each(r["warnings"], finding), ok: r["ok"] === true };
}

export function parseStatusLine(v: unknown): PlanStatusLine | undefined {
  const r = rec(v);
  if (!r || typeof r["line"] !== "string") return undefined;
  return { locked: num(r["locked"]), open: num(r["open"]), blocking: num(r["blocking"]), next: str(r["next"]), line: r["line"] };
}

export function parseComments(v: unknown): PlanComment[] | undefined {
  const r = rec(v);
  if (!r || !Array.isArray(r["comments"])) return undefined;
  return each(r["comments"], (c) => {
    if (typeof c["commentId"] !== "string" || typeof c["text"] !== "string") return undefined;
    const a = rec(c["anchor"]);
    const anchor = a ? { ...(typeof a["line"] === "number" ? { line: a["line"] } : {}), ...(typeof a["text"] === "string" ? { text: a["text"] } : {}) } : undefined;
    return { commentId: c["commentId"], revision: num(c["revision"]), ...(anchor ? { anchor } : {}), text: c["text"], author: str(c["author"]), createdAtUnixMs: num(c["createdAtUnixMs"]), resolved: c["resolved"] === true };
  });
}

export function parseHistory(v: unknown): PlanHistory | undefined {
  const r = rec(v);
  if (!r) return undefined;
  return {
    revisions: each(r["revisions"], (x) => ({ revision: num(x["revision"]), bodyHash: str(x["bodyHash"]), author: str(x["author"]), createdAtUnixMs: num(x["createdAtUnixMs"]), ...(typeof x["note"] === "string" ? { note: x["note"] } : {}) })),
    ledgerVersions: each(r["ledgerVersions"], (x) => ({ version: num(x["version"]), ledgerHash: str(x["ledgerHash"]), author: str(x["author"]), createdAtUnixMs: num(x["createdAtUnixMs"]) })),
    events: each(r["events"], (x) => ({ kind: str(x["kind"]), at: num(x["at"]), actor: str(x["actor"]), detail: typeof x["detail"] === "string" ? x["detail"] : x["detail"] === undefined ? "" : JSON.stringify(x["detail"]) })),
  };
}

export function parseProgress(v: unknown): PlanProgress | undefined {
  const r = rec(v);
  if (!r) return undefined;
  const c = rec(r["completion"]);
  return {
    progressVersion: num(r["progressVersion"]),
    steps: each(r["steps"], (s) => ({ id: str(s["id"]), state: str(s["state"]), ...(typeof s["evidence"] === "string" ? { evidence: s["evidence"] } : {}) })),
    completion: c ? { outcome: str(c["outcome"]), summary: str(c["summary"]), at: num(c["at"]), attested: c["attested"] === true } : null,
  };
}

export function parseSessions(v: unknown): PlanSession[] | undefined {
  const r = rec(v);
  if (!r || !Array.isArray(r["sessions"])) return undefined;
  return each(r["sessions"], (s) => {
    const state = (SESSION_STATES as readonly unknown[]).includes(s["state"]) ? (s["state"] as SessionState) : undefined;
    if (typeof s["handle"] !== "string" || !SESSION_HANDLE.test(s["handle"]) || state === undefined) return undefined;
    return {
      handle: s["handle"], principal: str(s["principal"]), transport: str(s["transport"]), workspace: str(s["workspace"]), state, main: s["main"] === true, stamped: s["stamped"] === true,
      enteredAtUnixMs: num(s["enteredAtUnixMs"]), lastSeenUnixMs: num(s["lastSeenUnixMs"]), idleExpiresAtUnixMs: num(s["idleExpiresAtUnixMs"]),
    };
  });
}

// ------------------------------------------------------------------------------------------------ loading

/** Calls one plan-store method as the editor user (the workspace host's `plans.call`). */
export type PlanCall = (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** One consistent read of a plan for the detail view and the review page. Fails when the head cannot be read; the rest degrades to empty. */
export async function loadPlanDetail(call: PlanCall, planId: string): Promise<PlanDetail> {
  const [head, history, comments, lint, status] = await Promise.all([
    call("read", { planId }),
    call("history", { planId }),
    call("comments", { planId }),
    call("lint", { planId }),
    call("status", { planId }),
  ]);
  const read = parsePlanRead(head);
  if (!read) throw new Error("the plan store sent a plan this editor could not read");
  const [approved, progress] = read.plan.approved
    ? await Promise.all([call("read", { planId, revision: "approved" }).then(parsePlanRead), call("progress_get", { planId }).then(parseProgress).catch(() => undefined)])
    : [undefined, undefined];
  return {
    read,
    history: parseHistory(history) ?? { revisions: [], ledgerVersions: [], events: [] },
    comments: parseComments(comments) ?? [],
    lint: parseLint(lint) ?? { errors: [], warnings: [], ok: false },
    status: parseStatusLine(status) ?? { locked: 0, open: 0, blocking: 0, next: "", line: "" },
    ...(approved ? { approved } : {}),
    ...(progress ? { progress } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ small rules

/** Whether an error is the store's compare-and-swap refusal ("the plan changed since ..."). */
export const isConflict = (e: unknown): boolean => e instanceof ProtocolError && e.code === "Conflict";

/** A session handle made short for display: enough to tell two rows apart, never the whole value. */
export function maskHandle(handle: string): string {
  return handle.length <= 10 ? "****" : `${handle.slice(0, 4)}****${handle.slice(-4)}`;
}

/** A workspace identity shown in short: its tail, so two workspaces of one machine can be told apart. */
export function shortWorkspace(workspace: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = workspace.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return flat.length <= 12 ? flat : flat.slice(-12);
}

/** The steps a step waits for that are not finished (`done` or `skipped`), in order. */
export function blockedBy(step: LedgerStep, progress: PlanProgress | undefined): string[] {
  const state = new Map((progress?.steps ?? []).map((s) => [s.id, s.state]));
  return step.dependsOn.filter((d) => { const s = state.get(d); return s !== "done" && s !== "skipped"; });
}
