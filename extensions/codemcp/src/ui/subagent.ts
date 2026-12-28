// The subagent contract with the gateway as the editor sees it: types, strict parsers for what the gateway answers, and the
// words used for it. Free of `vscode`. Everything that arrives is untrusted JSON until a parser here accepted it. A run never
// carries its task text, a key or a transcript; `result` is what the model reported: plain text to show, never markup and never
// a fact CodeMCP vouches for.
import { WORKLOADS, parseBudget, parseFault, type Budget, type BudgetKey, type Fault, type Workload } from "./model-api.js";
import { t } from "../i18n.js";
import { scopeInfo } from "./oauth.js";
import { bad, bool, count, field, list, oneOf, optStr, optTime, parseOr, record, shownStr, str, time } from "./wire.js";

/** The id of a run exactly as the gateway mints it; also what a Control Center button may carry as a target. */
export const RUN_ID = /^sub-[0-9a-f]{32}$/;
export const isRunId = (v: unknown): v is string => typeof v === "string" && RUN_ID.test(v);

export const RUN_STATES = ["queued", "running", "completed", "failed", "cancelled", "interrupted", "unknown"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const READINESS = ["ready", "off", "fault", "no_endpoint", "no_credential", "no_route"] as const;
export type Readiness = (typeof READINESS)[number];
/** What a run may be granted at most; `control` is never delegated. */
export const RUN_SCOPES = ["read", "write", "execute", "network"] as const;
export const MAX_PATH_DENY = 64;

export interface RunUsage { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; toolCalls: number }
export interface Run {
  runId: string;
  title: string;
  state: RunState;
  principal: string;
  workload: Workload;
  scopes: string[];
  route: { endpoint: string; account: string; model: string; effort: string } | null;
  budget: Budget;
  usage: RunUsage;
  progress: string;
  /** A code; `reasonText` says it in words. */
  reason: string;
  createdAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
}
export interface RunDetail extends Run {
  result: { text: string; truncated: boolean } | null;
  detail: string;
  events: { atMs: number; kind: string; note: string }[];
}
export interface RunList { runs: Run[]; /** Rows the editor could not read: counted, never shown half-parsed. */ dropped: number }

export interface SubagentConfig { enabled: boolean; scopeCeiling: string[]; budget: Budget; maxRunning: number; pathDeny: string[] }
export interface SubagentStatus {
  enabled: boolean;
  fault: Fault | null;
  config: SubagentConfig;
  /** The hard limits no setting can exceed. */
  limits: { budget: Budget; maxRunning: number };
  readiness: Readiness;
  running: number;
  queued: number;
  maxQueued: number;
}

/** What a change of the settings starts from and which unfinished runs it would end, as the gateway worked it out (`subagent.review`). */
export interface SettingsReview { config: SubagentConfig; revision: string; endsRuns: Pick<Run, "runId" | "title">[] }

// ------------------------------------------------------------------------------------------------ parsers

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const USAGE = ["requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "toolCalls"] as const;
const scopes = (v: unknown, what: string): string[] => [...new Set(list(v, 8, what, (s) => oneOf(s, RUN_SCOPES, what)))];

function readRun(raw: unknown): Run {
  const o = record(raw, "run");
  const runId = field(o, "runId");
  if (!isRunId(runId)) return bad("runId");
  const route = field(o, "route");
  const r = route === undefined || route === null ? null : record(route, "route");
  const usage = record(field(o, "usage"), "usage");
  const reason = optStr(field(o, "reason"), 64, "reason");
  if (reason !== "" && !CODE.test(reason)) return bad("reason");
  return {
    runId,
    title: optStr(field(o, "title"), 400, "title"),
    state: oneOf(field(o, "state"), RUN_STATES, "state"),
    principal: str(field(o, "principal"), 512, "principal"),
    workload: oneOf(field(o, "workload"), WORKLOADS, "workload"),
    scopes: scopes(field(o, "scopes"), "scopes"),
    route: r === null ? null : {
      endpoint: str(field(r, "endpoint"), 80, "route.endpoint"), account: optStr(field(r, "account"), 80, "route.account"),
      model: str(field(r, "model"), 256, "route.model"), effort: optStr(field(r, "effort"), 32, "route.effort"),
    },
    budget: parseBudget(field(o, "budget")),
    usage: Object.fromEntries(USAGE.map((k) => [k, count(field(usage, k), `usage.${k}`)])) as unknown as RunUsage,
    progress: optStr(field(o, "progress"), 4000, "progress"),
    reason,
    createdAtMs: time(field(o, "createdAtMs"), "createdAtMs"),
    startedAtMs: optTime(field(o, "startedAtMs"), "startedAtMs"),
    finishedAtMs: optTime(field(o, "finishedAtMs"), "finishedAtMs"),
  };
}

export const parseRun = (raw: unknown): Run | undefined => parseOr(raw, readRun);

export function parseRunDetail(raw: unknown): RunDetail | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "run");
    const result = field(o, "result");
    const x = result === undefined || result === null ? null : record(result, "result");
    return {
      ...readRun(o),
      result: x === null ? null : { text: str(field(x, "text"), 2_000_000, "result.text"), truncated: bool(field(x, "truncated"), "result.truncated") },
      detail: shownStr(field(o, "detail"), 8000, "detail"),
      events: list(field(o, "events"), 1000, "events", (e) => { const y = record(e, "event"); return { atMs: time(field(y, "atMs"), "event.atMs"), kind: str(field(y, "kind"), 64, "event.kind"), note: optStr(field(y, "note"), 4000, "event.note") }; }),
    };
  });
}

/** Undefined when the envelope itself is unreadable. */
export function parseRuns(raw: unknown): RunList | undefined {
  return parseOr(raw, (r) => {
    const rows = field(record(r, "runs"), "runs");
    if (!Array.isArray(rows)) return bad("runs");
    const runs = rows.flatMap((x) => { const p = parseRun(x); return p ? [p] : []; });
    return { runs, dropped: rows.length - runs.length };
  });
}

function readConfig(raw: unknown): SubagentConfig {
  const c = record(raw, "config");
  return {
    enabled: bool(field(c, "enabled"), "config.enabled"),
    scopeCeiling: scopes(field(c, "scopeCeiling"), "config.scopeCeiling"),
    budget: parseBudget(field(c, "budget")),
    maxRunning: count(field(c, "maxRunning"), "config.maxRunning"),
    pathDeny: list(field(c, "pathDeny"), MAX_PATH_DENY, "config.pathDeny", (s) => str(s, 256, "config.pathDeny")),
  };
}

export function parseSettingsReview(raw: unknown): SettingsReview | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "review");
    return {
      config: readConfig(field(o, "config")),
      revision: str(field(o, "revision"), 128, "revision"),
      endsRuns: list(field(o, "endsRuns"), 1000, "endsRuns", (x) => {
        const run = record(x, "run");
        const runId = field(run, "runId");
        return isRunId(runId) ? { runId, title: shownStr(field(run, "title"), 400, "title") } : bad("runId");
      }),
    };
  });
}

export function parseSubagentStatus(raw: unknown): SubagentStatus | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "status");
    const l = record(field(o, "limits"), "limits");
    return {
      enabled: bool(field(o, "enabled"), "enabled"),
      fault: parseFault(field(o, "fault")),
      config: readConfig(field(o, "config")),
      limits: { budget: parseBudget(field(l, "budget")), maxRunning: count(field(l, "maxRunning"), "limits.maxRunning") },
      readiness: oneOf(field(o, "readiness"), READINESS, "readiness"),
      running: count(field(o, "running"), "running"),
      queued: count(field(o, "queued"), "queued"),
      maxQueued: count(field(o, "maxQueued"), "maxQueued"),
    };
  });
}

// ------------------------------------------------------------------------------------------------ words

export interface StateInfo { label: string; tone: "ok" | "warn" | "error" | "neutral"; icon: string }
export function stateInfo(s: RunState): StateInfo {
  switch (s) {
    case "queued": return { label: t("common.queued"), tone: "neutral", icon: "clock" };
    case "running": return { label: t("common.running"), tone: "neutral", icon: "sync" };
    case "completed": return { label: t("common.completed"), tone: "ok", icon: "pass" };
    case "failed": return { label: t("common.failed"), tone: "error", icon: "error" };
    case "cancelled": return { label: t("common.cancelled"), tone: "neutral", icon: "circle-slash" };
    case "interrupted": return { label: t("common.interrupted"), tone: "warn", icon: "debug-disconnect" };
    case "unknown": return { label: t("common.outcome_unknown"), tone: "error", icon: "question" };
  }
}

/** Only a run that has not ended can be cancelled. */
export const isActive = (s: RunState): boolean => s === "queued" || s === "running";

/** Why a run ended as it did, in words. A code this build does not know is shown as it is. */
export function reasonText(code: string): string {
  switch (code) {
    case "cancelled": return t("ui.subagent.reason_cancelled");
    case "access_ended": return t("ui.subagent.reason_access_ended");
    case "settings_changed": return t("ui.subagent.reason_settings_changed");
    case "workspace_changed": return t("ui.subagent.reason_workspace_changed");
    case "shutdown": return t("ui.subagent.reason_shutdown");
    case "no_route": return t("ui.subagent.reason_no_route");
    case "no_completion": return t("ui.subagent.reason_no_completion");
    case "output_limit": return t("ui.subagent.reason_output_limit");
    case "budget_exhausted": return t("ui.subagent.reason_budget_exhausted");
    case "context_exceeded": return t("ui.subagent.reason_context_exceeded");
    case "invalid_model": return t("ui.subagent.reason_invalid_model");
    case "invalid_budget": return t("ui.subagent.reason_invalid_budget");
    case "tool_fate_unknown": return t("ui.subagent.reason_tool_fate_unknown");
    case "internal": return t("ui.subagent.reason_internal");
    default: return code.startsWith("provider_") ? t("ui.subagent.reason_provider", { problem: code.slice("provider_".length).replace(/_/g, " ") }) : code.replace(/_/g, " ");
  }
}

/** What counts against each limit of the budget, the way the gateway counts it. */
export function used(run: Pick<Run, "usage" | "startedAtMs" | "finishedAtMs">, key: BudgetKey, now: number): number {
  const u = run.usage;
  switch (key) {
    case "maxTurns": return u.requests;
    case "maxToolCalls": return u.toolCalls;
    case "maxTokens": return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
    case "maxWallSeconds": return run.startedAtMs === null ? 0 : Math.max(0, Math.round(((run.finishedAtMs ?? now) - run.startedAtMs) / 1000));
  }
}

export const scopeWords = (xs: readonly string[]): string => (xs.length === 0 ? t("common.no_permissions") : xs.map((x) => scopeInfo(x).word).join(", "));
/** The confirming button of a lower ceiling that ends runs. */
export const removeAndCancelButton = (xs: readonly string[]): string => t("ui.subagent_flow.remove_scopes_and_cancel_runs_button", { scopes: scopeWords(xs).toLocaleLowerCase() });
/** Every such button there can be, one for each set of permissions in the order of `RUN_SCOPES`. */
export const removeAndCancelButtons = (): string[] =>
  Array.from({ length: 2 ** RUN_SCOPES.length - 1 }, (_, i) => removeAndCancelButton(RUN_SCOPES.filter((_s, bit) => ((i + 1) >> bit) % 2 === 1)));

/** What the approval page says about the run that asks. */
export interface RunApprovalInfo { title: string; model: string; scopes: string[] }
export const approvalInfo = (r: Run | undefined): RunApprovalInfo | undefined =>
  r === undefined ? undefined : { title: r.title.replace(/\s+/g, " ").trim().slice(0, 300), model: r.route === null ? "" : `${r.route.endpoint} / ${r.route.model}`, scopes: r.scopes };
