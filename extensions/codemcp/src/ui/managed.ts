// The managed-agents contract with the gateway as the editor sees it: types, strict parsers for what the gateway answers, and
// the words used for it. Free of `vscode`. Everything that arrives is untrusted JSON until a parser here accepted it: wrong
// types, unknown enum values and oversized strings are rejected, never coerced. The owner view of an agent carries no secret, hash,
// prompt or claim token; `lastVisibleReply` is text read from a web page and `result` is what the child agent itself reported:
// both are data to show as plain text, never markup and never a fact CodeMCP vouches for.
import { ProtocolError } from "@codemcp/protocol";
import { tr } from "../i18n.js";
import { ingressLabel } from "./presentation/copy.js";

export const MANAGED_STATES = ["queued", "starting", "working", "completion_pending", "idle", "fencing", "backoff", "completed", "partial", "blocked", "cancelled", "failed", "interrupted", "unknown"] as const;
export type ManagedState = (typeof MANAGED_STATES)[number];
export const READINESS_IDS = ["enabled", "browser", "signedIn", "connector", "storage"] as const;
export type ReadinessId = (typeof READINESS_IDS)[number];
export const ADAPTERS = ["integrated", "installed"] as const;
export type Adapter = (typeof ADAPTERS)[number];

/** The stable-id shape of a managed agent; also what a Control Center button may carry as a target. */
export const AGENT_ID = /^magent-[A-Za-z0-9._:-]{1,72}$/;
export const isManagedAgentId = (v: unknown): v is string => typeof v === "string" && AGENT_ID.test(v);
export const PAGE_LIMIT = 100;
export const MAX_AGENTS_LIMIT = 4;

export interface ReadinessItem { id: ReadinessId; ok: boolean; detail: string }

export interface ManagedConfig {
  enabled: boolean;
  connectorName: string;
  connectorAppId: string;
  adapter: Adapter;
  maxAgents: number;
  /** The Chrome profile folder exactly as configured; empty when none. */
  userDataDir: string;
  chromePath: string;
  responseGraceMs: number;
  noCompletionGraceMs: number;
}

export interface ManagedStatus {
  enabled: boolean;
  config: ManagedConfig;
  ready: boolean;
  readiness: ReadinessItem[];
  lastCheckedMs: number | null;
  agents: { running: number; queued: number; total: number };
  storageReset?: string;
  storageError?: string;
}

export interface ManagedResult {
  turn: number;
  status: string;
  summary: string;
  resultMarkdown: string;
  /** What the gateway says vouches for the result. Only `child-attested` is understood. */
  provenance: string;
  attempt: number;
  atMs: number;
}

export interface ManagedAgent {
  id: string;
  parentId: string | null;
  rootId: string;
  depth: number;
  backend: string;
  state: ManagedState;
  attempt: number;
  turn: number;
  revision: number;
  summary: string;
  scopes: string[];
  progress: { hasCheckpoint: boolean; reasoning: string[] };
  lastCompletedResponseMs: number | null;
  statusReason: string;
  claimedVia: { atMs: number; via: string } | null;
  /** Untrusted DOM text, diagnostic only. */
  lastVisibleReply: { text: string; atMs: number } | null;
  journal: { facts: number; recent: { kind: string; text: string; attempt: number; atMs: number }[] };
  events: { atMs: number; note: string }[];
  result: ManagedResult | null;
  resultHistory: ManagedResult[];
  createdMs: number;
  updatedMs: number;
  lastActivityMs: number;
}

export interface ManagedAgentPage { agents: ManagedAgent[]; total: number; offset: number; dropped: number }
export interface ManagedCancel { agentId: string; state: ManagedState; confirmed: boolean }
export interface ManagedCheck { ready: boolean; readiness: ReadinessItem[]; lastCheckedMs: number | null }

// ------------------------------------------------------------------------------------------------ parsers

class Bad extends Error {}
const bad = (what: string): never => { throw new Bad(what); };

function record(v: unknown, what: string): object {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(what);
  return v;
}
const field = (o: object, k: string): unknown => Reflect.get(o, k);
function str(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length > max) return bad(what);
  return v;
}
/** A string that may be absent: the gateway says `null` or leaves it out when there is nothing. */
function optStr(v: unknown, max: number, what: string): string {
  return v === undefined || v === null ? "" : str(v, max, what);
}
function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") return bad(what);
  return v;
}
function count(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return bad(what);
  return v;
}
function time(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return bad(what);
  return v;
}
function optTime(v: unknown, what: string): number | null {
  return v === undefined || v === null ? null : time(v, what);
}
function list<T>(v: unknown, max: number, what: string, each: (x: unknown) => T): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return bad(what);
  return v.map(each);
}
function oneOf<T extends string>(v: unknown, set: readonly T[], what: string): T {
  const found = set.find((s) => s === v);
  if (found === undefined) return bad(what);
  return found;
}
const SCOPE = /^[A-Za-z][A-Za-z0-9._:-]{0,31}$/;
const STATUS_WORD = /^[a-z][a-z_]{0,31}$/;
const KIND_WORD = /^[A-Za-z][A-Za-z0-9._:-]{0,31}$/;
const ID_TEXT = /^[A-Za-z0-9._:-]{1,80}$/;

function parseOr<T>(raw: unknown, f: (raw: unknown) => T): T | undefined {
  try { return f(raw); } catch (e) { if (e instanceof Bad) return undefined; throw e; }
}

function readinessItems(v: unknown): ReadinessItem[] {
  const seen = new Set<string>();
  return list(v, 16, "readiness", (c): ReadinessItem => {
    const x = record(c, "readiness item");
    const id = oneOf(field(x, "id"), READINESS_IDS, "readiness.id");
    if (seen.has(id)) return bad("readiness.id");
    seen.add(id);
    return { id, ok: bool(field(x, "ok"), "readiness.ok"), detail: optStr(field(x, "detail"), 1000, "readiness.detail") };
  });
}

function parseConfig(raw: unknown): ManagedConfig {
  const o = record(raw, "config");
  const maxAgents = count(field(o, "maxAgents"), "maxAgents");
  if (maxAgents < 1 || maxAgents > MAX_AGENTS_LIMIT) return bad("maxAgents");
  return {
    enabled: bool(field(o, "enabled"), "config.enabled"),
    connectorName: optStr(field(o, "connectorName"), 256, "connectorName"),
    connectorAppId: optStr(field(o, "connectorAppId"), 256, "connectorAppId"),
    adapter: oneOf(field(o, "adapter"), ADAPTERS, "adapter"),
    maxAgents,
    userDataDir: optStr(field(o, "userDataDir"), 2048, "userDataDir"),
    chromePath: optStr(field(o, "chromePath"), 2048, "chromePath"),
    responseGraceMs: count(field(o, "responseGraceMs"), "responseGraceMs"),
    noCompletionGraceMs: count(field(o, "noCompletionGraceMs"), "noCompletionGraceMs"),
  };
}

export function parseManagedStatus(raw: unknown): ManagedStatus | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "status");
    const agents = record(field(o, "agents"), "agents");
    const lastChecked = optTime(field(o, "lastCheckedMs"), "lastCheckedMs");
    const status: ManagedStatus = {
      enabled: bool(field(o, "enabled"), "enabled"),
      config: parseConfig(field(o, "config")),
      ready: bool(field(o, "ready"), "ready"),
      readiness: readinessItems(field(o, "readiness")),
      lastCheckedMs: lastChecked,
      agents: { running: count(field(agents, "running"), "running"), queued: count(field(agents, "queued"), "queued"), total: count(field(agents, "total"), "total") },
    };
    const reset = field(o, "storageReset");
    if (reset !== undefined && reset !== null) status.storageReset = str(reset, 1000, "storageReset");
    const error = field(o, "storageError");
    if (error !== undefined && error !== null) status.storageError = str(error, 1000, "storageError");
    return status;
  });
}

export function parseManagedCheck(raw: unknown): ManagedCheck | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "check");
    return { ready: bool(field(o, "ready"), "ready"), readiness: readinessItems(field(o, "readiness")), lastCheckedMs: optTime(field(o, "lastCheckedMs"), "lastCheckedMs") };
  });
}

function parseResult(raw: unknown): ManagedResult {
  const o = record(raw, "result");
  const status = str(field(o, "status"), 32, "result.status");
  if (!STATUS_WORD.test(status)) return bad("result.status");
  return {
    turn: count(field(o, "turn"), "result.turn"),
    status,
    summary: optStr(field(o, "summary"), 100_000, "result.summary"),
    resultMarkdown: optStr(field(o, "resultMarkdown"), 2_000_000, "result.resultMarkdown"),
    provenance: str(field(o, "provenance"), 64, "result.provenance"),
    attempt: count(field(o, "attempt"), "result.attempt"),
    atMs: time(field(o, "at"), "result.at"),
  };
}

export function parseManagedAgent(raw: unknown): ManagedAgent | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "agent");
    const id = str(field(o, "id"), 80, "id");
    if (!AGENT_ID.test(id)) return bad("id");
    const parent = field(o, "parentId");
    const rootId = str(field(o, "rootId"), 80, "rootId");
    if (!ID_TEXT.test(rootId)) return bad("rootId");
    const parentId = parent === undefined || parent === null ? null : str(parent, 80, "parentId");
    if (parentId !== null && !ID_TEXT.test(parentId)) return bad("parentId");
    const progress = field(o, "progress") === undefined || field(o, "progress") === null ? {} : record(field(o, "progress"), "progress");
    const claimed = field(o, "claimedVia");
    const visible = field(o, "lastVisibleReply");
    const journal = field(o, "journal") === undefined || field(o, "journal") === null ? {} : record(field(o, "journal"), "journal");
    const result = field(o, "result");
    return {
      id,
      parentId,
      rootId,
      depth: count(field(o, "depth"), "depth"),
      backend: str(field(o, "backend"), 64, "backend"),
      state: oneOf(field(o, "state"), MANAGED_STATES, "state"),
      attempt: count(field(o, "attempt"), "attempt"),
      turn: count(field(o, "turn"), "turn"),
      revision: count(field(o, "revision"), "revision"),
      summary: optStr(field(o, "summary"), 20_000, "summary"),
      scopes: [...new Set(list(field(o, "scopes"), 16, "scopes", (s) => { if (typeof s !== "string" || !SCOPE.test(s)) return bad("scopes"); return s; }))],
      progress: {
        hasCheckpoint: field(progress, "hasCheckpoint") === true,
        reasoning: list(field(progress, "reasoning"), 20, "progress.reasoning", (s) => str(s, 4000, "progress.reasoning")),
      },
      lastCompletedResponseMs: optTime(field(o, "lastCompletedResponseMs"), "lastCompletedResponseMs"),
      statusReason: optStr(field(o, "statusReason"), 1000, "statusReason"),
      claimedVia: claimed === undefined || claimed === null ? null : (() => { const c = record(claimed, "claimedVia"); return { atMs: time(field(c, "atMs"), "claimedVia.atMs"), via: str(field(c, "via"), 64, "claimedVia.via") }; })(),
      lastVisibleReply: visible === undefined || visible === null ? null : (() => { const v = record(visible, "lastVisibleReply"); return { text: str(field(v, "text"), 20_000, "lastVisibleReply.text"), atMs: time(field(v, "atMs"), "lastVisibleReply.atMs") }; })(),
      journal: {
        facts: field(journal, "facts") === undefined ? 0 : count(field(journal, "facts"), "journal.facts"),
        recent: list(field(journal, "recent"), 20, "journal.recent", (f) => {
          const x = record(f, "journal fact");
          const kind = str(field(x, "kind"), 32, "journal.kind");
          if (!KIND_WORD.test(kind)) return bad("journal.kind");
          return { kind, text: str(field(x, "text"), 4000, "journal.text"), attempt: count(field(x, "attempt"), "journal.attempt"), atMs: time(field(x, "atMs"), "journal.atMs") };
        }),
      },
      events: list(field(o, "events"), 40, "events", (e) => { const x = record(e, "event"); return { atMs: time(field(x, "atMs"), "event.atMs"), note: str(field(x, "note"), 500, "event.note") }; }),
      result: result === undefined || result === null ? null : parseResult(result),
      resultHistory: list(field(o, "resultHistory"), 50, "resultHistory", parseResult),
      createdMs: time(field(o, "createdMs"), "createdMs"),
      updatedMs: time(field(o, "updatedMs"), "updatedMs"),
      lastActivityMs: time(field(o, "lastActivityMs"), "lastActivityMs"),
    };
  });
}

/** Rows the editor cannot read are dropped and counted, never shown half-parsed. Returns undefined when the envelope itself is unreadable. */
export function parseManagedAgentPage(raw: unknown): ManagedAgentPage | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "agents");
    const rows = field(o, "agents");
    if (!Array.isArray(rows) || rows.length > 500) return bad("agents");
    const agents = rows.flatMap((a) => { const p = parseManagedAgent(a); return p ? [p] : []; });
    const offset = field(o, "offset");
    return { agents, total: count(field(o, "total"), "total"), offset: offset === undefined ? 0 : count(offset, "offset"), dropped: rows.length - agents.length };
  });
}

export function parseManagedCancel(raw: unknown): ManagedCancel | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "cancel");
    const agentId = str(field(o, "agentId"), 80, "agentId");
    if (!AGENT_ID.test(agentId)) return bad("agentId");
    return { agentId, state: oneOf(field(o, "state"), MANAGED_STATES, "state"), confirmed: bool(field(o, "confirmed"), "confirmed") };
  });
}

/** Throws the error the flows and the store report when an answer was unreadable. */
export const unreadable = (what: string): ProtocolError => new ProtocolError("InvalidRequest", tr("the gateway sent {0} this editor could not read", what));

// ------------------------------------------------------------------------------------------------ words

export const managedTerms = (): string => tr("Managed agents automate chatgpt.com in a browser. OpenAI's Terms of Use do not permit automated use of ChatGPT. This is your decision and your risk; it can stop working whenever ChatGPT's page changes. CodeMCP never signs in for you and never automates CAPTCHA, MFA or passkeys.");
export const managedExplainer = (): string => tr("A managed agent is a real ChatGPT Temporary Chat in a browser tab that CodeMCP types into by script. Its model calls CodeMCP tools through your own connector, on its own, without you sending anything. It is separate from Chat Tasks, where you send each prompt yourself and paste the reply back.");
export const childAttested = (): string => tr("Reported by the child agent through agent_complete. CodeMCP has not verified it.");
export const untrustedReplyNote = (): string => tr("Read from the ChatGPT page. It is diagnostic text only: it is not the result, it completes nothing and it is never acted on.");
export const approvalByChild = (): string => tr("requested by an autonomous ChatGPT child agent, not by you or a connected client directly");

export function browserLabel(a: Adapter): { label: string; detail: string } {
  return a === "installed"
    ? { label: tr("Chrome profile (installed browser)"), detail: tr("A separate Chrome profile folder you sign in to ChatGPT in once. Pages open in that browser.") }
    : { label: tr("VS Code Integrated Browser"), detail: tr("The editor's own browser tab. Sign in to ChatGPT there once.") };
}

export const READINESS_LABELS = (config: ManagedConfig): Record<ReadinessId, string> => ({
  enabled: tr("Managed agents enabled"),
  browser: config.adapter === "installed" ? tr("Browser (Chrome profile)") : tr("Browser (VS Code Integrated Browser)"),
  signedIn: tr("Signed in to ChatGPT"),
  connector: config.connectorName !== "" ? tr("Connector “{0}” verified", config.connectorName) : tr("Connector verified"),
  storage: tr("Storage"),
});
export const READINESS_ORDER: readonly ReadinessId[] = READINESS_IDS;

const PROBLEM_WORDS = (config: ManagedConfig): Record<ReadinessId, string> => ({
  enabled: tr("managed agents are off"),
  browser: config.adapter === "installed" ? tr("the Chrome profile browser is not available") : tr("the Integrated Browser is not available"),
  signedIn: tr("you are not signed in to ChatGPT"),
  connector: config.connectorName !== "" ? tr("connector “{0}” is not verified", config.connectorName) : tr("no connector is set"),
  storage: tr("managed agent storage has a problem"),
});

/** The first failing readiness item in words, or undefined when none fails (an item the gateway did not report counts as failing). */
export function firstProblem(s: ManagedStatus): string | undefined {
  const words = PROBLEM_WORDS(s.config);
  for (const id of READINESS_ORDER) {
    const item = s.readiness.find((r) => r.id === id);
    if (item === undefined || !item.ok) return words[id];
  }
  return undefined;
}

export interface StateInfo { label: string; meaning: string; tone: "ok" | "warn" | "error" | "neutral"; icon: string; running: boolean; terminal: boolean }

/** One entry per state. `needs your action` never appears: a managed agent never waits for you, only for the gateway or ChatGPT. */
export const STATE_INFO: Record<ManagedState, StateInfo> = {
  queued: { get label() { return tr("Queued"); }, get meaning() { return tr("Waiting for a free slot; only a few managed agents run at once."); }, tone: "neutral", icon: "clock", running: false, terminal: false },
  starting: { get label() { return tr("Starting"); }, get meaning() { return tr("Opening its ChatGPT Temporary Chat; it has not connected to CodeMCP yet."); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  working: { get label() { return tr("Working"); }, get meaning() { return tr("Running on its own in ChatGPT and calling CodeMCP tools."); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  completion_pending: { get label() { return tr("Finishing"); }, get meaning() { return tr("It reported a result; its last operations are finishing."); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  idle: { get label() { return tr("Idle"); }, get meaning() { return tr("A turn is done; the parent can send a follow-up until it expires."); }, tone: "neutral", icon: "circle-outline", running: false, terminal: false },
  fencing: { get label() { return tr("Recovering: stopping the old attempt"); }, get meaning() { return tr("The old attempt's access was withdrawn and CodeMCP is closing its chat tab before it starts again."); }, tone: "warn", icon: "debug-restart", running: true, terminal: false },
  backoff: { get label() { return tr("Recovering: waiting to retry"); }, get meaning() { return tr("The attempt ended without a result; a new attempt starts after a short wait."); }, tone: "warn", icon: "debug-restart", running: true, terminal: false },
  completed: { get label() { return tr("Completed"); }, get meaning() { return tr("The child agent reported it finished the work."); }, tone: "ok", icon: "pass", running: false, terminal: true },
  partial: { get label() { return tr("Partly done"); }, get meaning() { return tr("The child agent reported only part of the work."); }, tone: "warn", icon: "warning", running: false, terminal: true },
  blocked: { get label() { return tr("Blocked"); }, get meaning() { return tr("The child agent reported it could not continue."); }, tone: "warn", icon: "stop-circle", running: false, terminal: true },
  cancelled: { get label() { return tr("Cancelled"); }, get meaning() { return tr("Cancelled; CodeMCP confirmed the attempt ended."); }, tone: "neutral", icon: "circle-slash", running: false, terminal: true },
  failed: { get label() { return tr("Failed"); }, get meaning() { return tr("It ended without a usable result."); }, tone: "error", icon: "error", running: false, terminal: true },
  interrupted: { get label() { return tr("Interrupted"); }, get meaning() { return tr("A restart or a change of workspace ended it."); }, tone: "warn", icon: "debug-disconnect", running: false, terminal: true },
  unknown: { get label() { return tr("Outcome unknown"); }, get meaning() { return tr("CodeMCP could not verify how the attempt ended; check the browser tab and Operations."); }, tone: "error", icon: "question", running: false, terminal: true },
};

export const isRunning = (s: ManagedState): boolean => STATE_INFO[s].running;
export const isTerminal = (s: ManagedState): boolean => STATE_INFO[s].terminal;
/** Cancel is offered for every state that is not already over. */
export const canCancel = (s: ManagedState): boolean => !STATE_INFO[s].terminal;

export function resultStatusWord(status: string): string | undefined {
  switch (status) {
    case "completed": return tr("Completed");
    case "partial": return tr("Partly done");
    case "blocked": return tr("Blocked");
    case "cancelled": return tr("Cancelled");
    case "failed": return tr("Failed");
    default: return undefined;
  }
}

/** What happened after Cancel, as the gateway reported it. "Stopped" is only ever said for a confirmed `cancelled`. */
export function cancelOutcome(c: ManagedCancel): { text: string; confirmed: boolean } {
  if (c.state === "cancelled" && c.confirmed) return { text: tr("Cancelled: CodeMCP confirmed the agent ended and its chat tab is closed."), confirmed: true };
  if (c.state === "fencing") return { text: tr("Cancel requested, not confirmed yet: the agent's access was withdrawn and CodeMCP is still closing its chat tab."), confirmed: false };
  if (c.state === "unknown") return { text: tr("Cancel requested, but the outcome is unknown: CodeMCP could not confirm the agent ended. Check Operations and the browser tab."), confirmed: false };
  if (isTerminal(c.state)) return { text: tr("Nothing to cancel: the agent had already ended ({0}).", STATE_INFO[c.state].label.toLowerCase()), confirmed: false };
  return { text: tr("Cancel requested, not confirmed: the agent is now “{0}”.", STATE_INFO[c.state].label.toLowerCase()), confirmed: false };
}

/** The approval "Managed agent" facts the editor learned about a child, by its id. */
export interface ManagedApprovalInfo { summary: string; claimedVia: string; scopes: string[] }

/** What the approval page says about an agent the gateway described: one line of task, the ingress it connected through, its scopes. */
export function approvalInfo(a: ManagedAgent | undefined): ManagedApprovalInfo | undefined {
  if (a === undefined) return undefined;
  return { summary: a.summary.replace(/\s+/g, " ").trim().slice(0, 300), claimedVia: a.claimedVia === null ? "" : ingressLabel(a.claimedVia.via), scopes: a.scopes };
}
