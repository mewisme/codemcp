// The managed-agents contract with the gateway as the editor sees it: types, strict parsers for what the gateway answers, and
// the words used for it. Free of `vscode`. Everything that arrives is untrusted JSON until a parser here accepted it: wrong
// types, unknown enum values and oversized strings are rejected, never coerced. The owner view of an agent carries no secret, hash,
// prompt or claim token; `lastVisibleReply` is text read from a web page and `result` is what the child agent itself reported:
// both are data to show as plain text, never markup and never a fact CodeMCP vouches for.
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { ingressLabel } from "./presentation/copy.js";
import { bad, bool, count, field, list, oneOf, optStr, optTime, parseOr, record, str, time } from "./wire.js";
import { parseBackends, parseCore, type BackendInfo, type Core } from "./backends.js";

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

export interface ManagedConfig extends Core {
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
  /** One entry per backend the gateway has; empty when the gateway reports none (an earlier gateway). */
  backends: BackendInfo[];
  /** The cap across all backends (`limits.globalMaxAgents`); `config.maxAgents` is the first backend's. */
  globalMaxAgents: number | null;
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
  /** The backends this agent may run on, in the owner's order (ids). */
  candidates: string[];
  /** One entry per attempt, oldest first: where it ran and what it used. A failover is a later entry on another backend. */
  attempts: AgentAttempt[];
  /** What the agent may do, as the gateway summarised it; empty when it reported none. */
  policySummary: string;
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

export interface AttemptUsage { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; toolCalls: number; latencyMs: number }
export interface AgentAttempt {
  attempt: number;
  backend: string;
  state: string;
  startedMs: number | null;
  route: { endpoint: string; account: string; model: string; effort: string } | null;
  usage: AttemptUsage | null;
}

export interface ManagedAgentPage { agents: ManagedAgent[]; total: number; offset: number; dropped: number }
export interface ManagedCancel { agentId: string; state: ManagedState; confirmed: boolean }
export interface ManagedCheck { ready: boolean; readiness: ReadinessItem[]; lastCheckedMs: number | null }

// ------------------------------------------------------------------------------------------------ parsers

const SCOPE = /^[A-Za-z][A-Za-z0-9._:-]{0,31}$/;
const STATUS_WORD = /^[a-z][a-z_]{0,31}$/;
const KIND_WORD = /^[A-Za-z][A-Za-z0-9._:-]{0,31}$/;
const ID_TEXT = /^[A-Za-z0-9._:-]{1,80}$/;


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
  const adapter = field(o, "adapter");
  const optCount = (k: string): number => (field(o, k) === undefined || field(o, k) === null ? 0 : count(field(o, k), k));
  return {
    ...parseCore(o),
    enabled: bool(field(o, "enabled"), "config.enabled"),
    connectorName: optStr(field(o, "connectorName"), 256, "connectorName"),
    connectorAppId: optStr(field(o, "connectorAppId"), 256, "connectorAppId"),
    adapter: adapter === undefined || adapter === null ? "integrated" : oneOf(adapter, ADAPTERS, "adapter"),
    maxAgents,
    userDataDir: optStr(field(o, "userDataDir"), 2048, "userDataDir"),
    chromePath: optStr(field(o, "chromePath"), 2048, "chromePath"),
    responseGraceMs: optCount("responseGraceMs"),
    noCompletionGraceMs: optCount("noCompletionGraceMs"),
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
      backends: parseBackends(field(o, "backends")),
      globalMaxAgents: ((): number | null => { const l = field(o, "limits"); const g = l === undefined || l === null ? undefined : field(record(l, "limits"), "globalMaxAgents"); return g === undefined || g === null ? null : count(g, "globalMaxAgents"); })(),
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

const useCount = (o: object, k: string): number => (field(o, k) === undefined || field(o, k) === null ? 0 : count(field(o, k), `usage.${k}`));

function parseAttempt(raw: unknown): AgentAttempt {
  const o = record(raw, "attempt");
  const route = field(o, "route");
  const usage = field(o, "usage");
  const state = str(field(o, "state"), 32, "attempt.state");
  if (!STATUS_WORD.test(state)) return bad("attempt.state");
  const r = route === undefined || route === null ? undefined : record(route, "route");
  const u = usage === undefined || usage === null ? undefined : record(usage, "usage");
  return {
    attempt: count(field(o, "attempt"), "attempt.attempt"),
    backend: str(field(o, "backend"), 64, "attempt.backend"),
    state,
    startedMs: optTime(field(o, "startedMs"), "attempt.startedMs"),
    route: r === undefined ? null : { endpoint: optStr(field(r, "endpoint"), 80, "route.endpoint"), account: optStr(field(r, "account"), 80, "route.account"), model: optStr(field(r, "model"), 256, "route.model"), effort: optStr(field(r, "effort"), 32, "route.effort") },
    usage: u === undefined ? null : { requests: useCount(u, "requests"), inputTokens: useCount(u, "inputTokens"), outputTokens: useCount(u, "outputTokens"), cacheReadTokens: useCount(u, "cacheReadTokens"), cacheWriteTokens: useCount(u, "cacheWriteTokens"), reasoningTokens: useCount(u, "reasoningTokens"), toolCalls: useCount(u, "toolCalls"), latencyMs: useCount(u, "latencyMs") },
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
      candidates: list(field(o, "candidates"), 32, "candidates", (c) => (typeof c === "string" ? str(c, 80, "candidate") : str(field(record(c, "candidate"), "backend") ?? field(record(c, "candidate"), "id"), 80, "candidate"))),
      attempts: list(field(o, "attempts"), 50, "attempts", parseAttempt),
      policySummary: optStr(field(o, "policySummary"), 2000, "policySummary"),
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

export function parseManagedDelete(raw: unknown): { agentId: string } | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "delete");
    const agentId = str(field(o, "agentId"), 80, "agentId");
    if (!AGENT_ID.test(agentId)) return bad("agentId");
    if (!bool(field(o, "deleted"), "deleted")) return bad("deleted");
    return { agentId };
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
export const unreadable = (what: string): ProtocolError => new ProtocolError("InvalidRequest", t("ui.managed.the_gateway_sent_this_editor_could", { what }));

// ------------------------------------------------------------------------------------------------ words

export const managedTerms = (): string => t("ui.managed.managed_agents_automate_chatgpt_com_in");
export const managedExplainer = (): string => t("ui.managed.a_managed_agent_is_a_real");
export const childAttested = (): string => t("ui.managed.reported_by_the_child_agent_through");
export const untrustedReplyNote = (): string => t("ui.managed.read_from_the_chatgpt_page_it");
export const approvalByChild = (): string => t("ui.managed.requested_by_an_autonomous_chatgpt_child");

export function browserLabel(a: Adapter): { label: string; detail: string } {
  return a === "installed"
    ? { label: t("ui.managed.chrome_profile_installed_browser"), detail: t("ui.managed.a_separate_chrome_profile_folder_you") }
    : { label: t("ui.managed.vs_code_integrated_browser"), detail: t("ui.managed.the_editor_s_own_browser_tab") };
}

export const READINESS_LABELS = (config: ManagedConfig): Record<ReadinessId, string> => ({
  enabled: t("ui.managed.managed_agents_enabled"),
  browser: config.adapter === "installed" ? t("ui.managed.browser_chrome_profile") : t("ui.managed.browser_vs_code_integrated_browser"),
  signedIn: t("ui.managed.signed_in_to_chatgpt"),
  connector: config.connectorName !== "" ? t("ui.managed.connector_verified", { connectorName: config.connectorName }) : t("ui.managed.connector_verified_2"),
  storage: t("ui.managed.storage"),
});
export const READINESS_ORDER: readonly ReadinessId[] = READINESS_IDS;

const PROBLEM_WORDS = (config: ManagedConfig): Record<ReadinessId, string> => ({
  enabled: t("ui.managed.managed_agents_are_off"),
  browser: config.adapter === "installed" ? t("ui.managed.the_chrome_profile_browser_is_not") : t("ui.managed.the_integrated_browser_is_not_available"),
  signedIn: t("ui.managed.you_are_not_signed_in_to"),
  connector: config.connectorName !== "" ? t("ui.managed.connector_is_not_verified", { connectorName: config.connectorName }) : t("ui.managed.no_connector_is_set"),
  storage: t("ui.managed.managed_agent_storage_has_a_problem"),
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
  queued: { get label() { return t("common.queued"); }, get meaning() { return t("ui.managed.waiting_for_a_free_slot_only"); }, tone: "neutral", icon: "clock", running: false, terminal: false },
  starting: { get label() { return t("common.starting"); }, get meaning() { return t("ui.managed.opening_its_chatgpt_temporary_chat_it"); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  working: { get label() { return t("ui.managed.working"); }, get meaning() { return t("ui.managed.running_on_its_own_in_chatgpt"); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  completion_pending: { get label() { return t("ui.managed.finishing"); }, get meaning() { return t("ui.managed.it_reported_a_result_its_last"); }, tone: "neutral", icon: "sync", running: true, terminal: false },
  idle: { get label() { return t("ui.managed.idle"); }, get meaning() { return t("ui.managed.a_turn_is_done_the_parent"); }, tone: "neutral", icon: "circle-outline", running: false, terminal: false },
  fencing: { get label() { return t("ui.managed.recovering_stopping_the_old_attempt"); }, get meaning() { return t("ui.managed.the_old_attempt_s_access_was"); }, tone: "warn", icon: "debug-restart", running: true, terminal: false },
  backoff: { get label() { return t("ui.managed.recovering_waiting_to_retry"); }, get meaning() { return t("ui.managed.the_attempt_ended_without_a_result"); }, tone: "warn", icon: "debug-restart", running: true, terminal: false },
  completed: { get label() { return t("common.completed"); }, get meaning() { return t("ui.managed.the_child_agent_reported_it_finished"); }, tone: "ok", icon: "pass", running: false, terminal: true },
  partial: { get label() { return t("ui.managed.partly_done"); }, get meaning() { return t("ui.managed.the_child_agent_reported_only_part"); }, tone: "warn", icon: "warning", running: false, terminal: true },
  blocked: { get label() { return t("ui.managed.blocked"); }, get meaning() { return t("ui.managed.the_child_agent_reported_it_could"); }, tone: "warn", icon: "stop-circle", running: false, terminal: true },
  cancelled: { get label() { return t("common.cancelled"); }, get meaning() { return t("ui.managed.cancelled_codemcp_confirmed_the_attempt_ended"); }, tone: "neutral", icon: "circle-slash", running: false, terminal: true },
  failed: { get label() { return t("common.failed"); }, get meaning() { return t("ui.managed.it_ended_without_a_usable_result"); }, tone: "error", icon: "error", running: false, terminal: true },
  interrupted: { get label() { return t("ui.managed.interrupted"); }, get meaning() { return t("ui.managed.a_restart_or_a_change_of"); }, tone: "warn", icon: "debug-disconnect", running: false, terminal: true },
  unknown: { get label() { return t("common.outcome_unknown"); }, get meaning() { return t("ui.managed.codemcp_could_not_verify_how_the"); }, tone: "error", icon: "question", running: false, terminal: true },
};

/** What a state means for one agent: the two states that happen on a backend name it. */
export function stateMeaning(state: ManagedState, backend: string): string {
  if (state === "working") return t("ui.managed.running_on_its_own_on_backend", { backend });
  if (state === "starting") return t("ui.managed.starting_its_session_on_backend", { backend });
  return STATE_INFO[state].meaning;
}

export const isRunning = (s: ManagedState): boolean => STATE_INFO[s].running;
export const isTerminal = (s: ManagedState): boolean => STATE_INFO[s].terminal;
/** Cancel is offered for every state that is not already over. */
export const canCancel = (s: ManagedState): boolean => !STATE_INFO[s].terminal;
/** An agent that never ran (the gateway never started an attempt) may be removed; one that ran is kept as a record. */
export const canDelete = (a: Pick<ManagedAgent, "state" | "attempt">): boolean => a.attempt === 0 && (a.state === "queued" || STATE_INFO[a.state].terminal);

export function resultStatusWord(status: string): string | undefined {
  switch (status) {
    case "completed": return t("common.completed");
    case "partial": return t("ui.managed.partly_done");
    case "blocked": return t("ui.managed.blocked");
    case "cancelled": return t("common.cancelled");
    case "failed": return t("common.failed");
    default: return undefined;
  }
}

/** What happened after Cancel, as the gateway reported it. "Stopped" is only ever said for a confirmed `cancelled`. */
export function cancelOutcome(c: ManagedCancel): { text: string; confirmed: boolean } {
  if (c.state === "cancelled" && c.confirmed) return { text: t("ui.managed.cancelled_codemcp_confirmed_the_agent_ended"), confirmed: true };
  if (c.state === "fencing") return { text: t("ui.managed.cancel_requested_not_confirmed_yet_the"), confirmed: false };
  if (c.state === "unknown") return { text: t("ui.managed.cancel_requested_but_the_outcome_is"), confirmed: false };
  if (isTerminal(c.state)) return { text: t("ui.managed.nothing_to_cancel_the_agent_had", { value: STATE_INFO[c.state].label.toLowerCase() }), confirmed: false };
  return { text: t("ui.managed.cancel_requested_not_confirmed_the_agent", { value: STATE_INFO[c.state].label.toLowerCase() }), confirmed: false };
}

/** The approval "Managed agent" facts the editor learned about a child, by its id. */
export interface ManagedApprovalInfo { summary: string; claimedVia: string; scopes: string[] }

/** What the approval page says about an agent the gateway described: one line of task, the ingress it connected through, its scopes. */
export function approvalInfo(a: ManagedAgent | undefined): ManagedApprovalInfo | undefined {
  if (a === undefined) return undefined;
  return { summary: a.summary.replace(/\s+/g, " ").trim().slice(0, 300), claimedVia: a.claimedVia === null ? "" : ingressLabel(a.claimedVia.via), scopes: a.scopes };
}
