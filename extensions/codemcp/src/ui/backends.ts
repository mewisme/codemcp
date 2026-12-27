// The agent backends and model endpoints contract with the gateway as the editor sees it: types, strict readers for what the
// gateway answers, the checks of what a person types, and the words used for both. Free of `vscode`. An API key or a header value
// never appears in any answer (the gateway only says that one is held) and never in any type here.
import { bad, bool, count, field, list, oneOf, optStr, optTime, parseOr, record, str } from "./wire.js";
import { parseCode, type Coded } from "./wire-text.js";
import { t } from "../i18n.js";

export const BACKEND_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** An endpoint id never holds a colon: `endpoint:account` is the target of an account button. */
export const ENDPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
export const ACCOUNT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** What the gateway accepts for a NEW endpoint id: lowercase letters, digits and dashes. */
export const ENDPOINT_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_ENDPOINTS = 16;
export const MAX_WORKLOAD_MODELS = 8;
export const MAX_ACCOUNT_REQUESTS = 8;
export const isBackendId = (v: unknown): v is string => typeof v === "string" && BACKEND_ID.test(v);
export const isEndpointId = (v: unknown): v is string => typeof v === "string" && ENDPOINT_ID.test(v);

export const FAMILIES = ["openai-chat", "openai-responses", "anthropic"] as const;
export type Family = (typeof FAMILIES)[number];
/** A provider whose address and protocol are known, so adding it only asks for a key. `id` is a valid endpoint id; `label` is a brand name (never translated). */
export interface ProviderPreset { id: string; label: string; family: Family; baseUrl: string }
/** Only providers whose agent loop (streaming, tool calls over several turns) fits the family as the gateway speaks it. */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "openrouter", label: "OpenRouter", family: "openai-chat", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "openai", label: "OpenAI", family: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic", family: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  // Its Chat Completions refuses a tool turn whose reasoning is not sent back, which that family never does; Messages replays it.
  { id: "deepseek", label: "DeepSeek", family: "anthropic", baseUrl: "https://api.deepseek.com/anthropic" },
  { id: "gemini", label: "Google Gemini", family: "openai-chat", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { id: "mistral", label: "Mistral", family: "openai-chat", baseUrl: "https://api.mistral.ai/v1" },
  { id: "xai", label: "xAI (Grok)", family: "openai-chat", baseUrl: "https://api.x.ai/v1" },
  { id: "groq", label: "Groq", family: "openai-chat", baseUrl: "https://api.groq.com/openai/v1" },
];
export const WORKLOADS = ["light", "coding", "reasoning", "multimodal"] as const;
export type Workload = (typeof WORKLOADS)[number];
export const FANOUT_MODES = ["off", "auto", "conservative", "aggressive"] as const;
export const BUDGET_KEYS = ["maxTurns", "maxToolCalls", "maxTokens", "maxWallSeconds"] as const;
export type BudgetKey = (typeof BUDGET_KEYS)[number];
export type Budget = Partial<Record<BudgetKey, number>>;
export const MAX_PATH_DENY = 64;

export interface BackendReadiness extends Coded { id: string; ok: boolean }
/** The settings of a browser backend as the gateway reports them (`backends[].config`); a value the gateway did not send is the empty default. */
export interface WebConfig {
  /** The name of the owner's CodeMCP connector as the site lists it. */
  connectorName: string;
  /** How many agents this backend runs at once; `null` when the gateway did not say. */
  maxAgents: number | null;
  /** The most capable model tier a spawn may pick (1 small .. 4 flagship); `null` when the gateway did not say. */
  maxModelTier: number | null;
  /** The highest reasoning effort a spawn may pick, by its common name; empty when the gateway did not say. */
  maxEffort: string;
}

/** Reasoning-effort names an owner may set as the ceiling, lowest first (the gateway checks the same ladder). */
export const EFFORT_CEILINGS = ["low", "medium", "high", "extra-high", "max", "ultra"] as const;
/** The model tiers an owner may set as the ceiling. */
export const MODEL_TIERS = [1, 2, 3, 4] as const;
export interface BackendInfo {
  id: string;
  /** The site or protocol family (`chatgpt-web`, `openai-chat`, ...); display only. */
  family: string;
  kind: "web" | "native";
  terms: { grade: string; needsAcknowledge: boolean };
  /** The categories an agent on this backend may be given at most. */
  scopeCeiling: string[];
  enabled: boolean;
  ready: boolean;
  readiness: BackendReadiness[];
  lastCheckedMs: number | null;
  capacity: number;
  running: number;
  queued: number;
  /** The settings of a browser backend; `null` for a model API or a gateway that did not send them. */
  config: WebConfig | null;
}

export interface Core {
  routingOrder: string[];
  routingSpillover: boolean;
  claimGuard: boolean;
  pathDeny: string[];
  fanoutMode: string;
}

export interface EndpointAccount {
  label: string;
  maxConcurrent: number;
  hasKey: boolean;
  health: { state: "healthy" | "cooling" | "disabled" | "nokey"; untilMs: number | null; reason: string; inFlight: number };
  discovery: Discovery;
}

export const DISCOVERY_STATES = ["never", "loading", "fresh", "stale", "failed"] as const;
/** The model list the gateway holds for one account: when it was fetched, and why the last attempt failed. */
export interface Discovery {
  state: (typeof DISCOVERY_STATES)[number];
  fetchedAtMs: number | null;
  expiresAtMs: number | null;
  refreshing: boolean;
  errorClass: string;
  message: string;
  modelCount: number | null;
}

/** What is known to be accepted as reasoning effort by a model. Levels are offered only for `levels`. */
export interface ModelEffort { support: "unknown" | "unsupported" | "levels"; levels: string[]; from: "provider" | "override" | null }
export interface EndpointModel {
  id: string;
  /** `override`: a model the provider lists whose facts you changed. */
  source: "discovered" | "manual" | "override";
  contextWindow: number | null;
  maxOutput: number | null;
  capabilities: { tools: boolean | null; images: boolean | null; thinking: boolean | null };
  effort: ModelEffort;
  /** The keyed account labels that may be used for this model. */
  accounts: string[];
}
/** `noKey`: no key at the gateway; `delivered`: keyed, nothing discovered; `discovered`: listed but nothing can be routed; `ready`: usable. */
export type ProfileState = "noKey" | "delivered" | "discovered" | "ready";
/** A reusable provider address; holds no key. A profile made from one keeps its own copy of it. */
export interface Template {
  id: string; label: string; family: Family; baseUrl: string; builtIn: boolean; profiles: string[];
  /** Digest of the stored definition; a change or removal names the one it was made from. Empty for a built-in preset. */
  revision: string;
  /** Given by the gateway when it was saved as new; empty for a built-in preset and for one stored before there were ids. */
  creationId: string;
}
export interface Endpoint {
  id: string;
  /** Digest of the stored definition; a write names the one it was made from. */
  revision: string;
  /** Given by the gateway when the profile was made, so a profile made again with this id is another one. */
  creationId: string;
  label: string;
  family: Family;
  baseUrl: string;
  anthropicVersion: string;
  template: { id: string; label: string; family: Family; baseUrl: string } | null;
  state: ProfileState;
  headers: { name: string; hasSecret: boolean }[];
  accounts: EndpointAccount[];
  models: EndpointModel[];
  timeoutMs: number;
}
export interface ModelRef { endpoint: string; model: string; effort: string | null }
export interface RefStatus {
  endpoint: string;
  model: string;
  /** The saved level; `null` is Auto. */
  effort: string | null;
  /** What is actually sent; `null` lets the provider decide. */
  effectiveEffort: string | null;
  effortStatus: "auto" | "ok" | "unsupported" | "unverified";
  routeStatus: "ok" | "noKey" | "noAccess" | "disabled" | "noTools";
}
export interface RoutingInfo {
  revision: number;
  maxRefs: number;
  workloads: Record<Workload, RefStatus[]>;
  defaultEffortIncompatible: { endpoint: string; model: string }[];
}
export interface EndpointsState {
  endpoints: Endpoint[];
  templates: Template[];
  routing: RoutingInfo;
  workloads: Record<Workload, ModelRef[]>;
  defaultEffort: string | null;
  scopeCeiling: string[];
  enabled: boolean;
  budget: Budget;
}
export interface EndpointTest { ok: boolean; errorClass: string; message: string; modelCount: number | null }

// ------------------------------------------------------------------------------------------------ readers

const hasControl = (s: string): boolean => [...s].some((c) => { const n = c.codePointAt(0) ?? 0; return n < 32 || n === 127; });
const opt = <T>(v: unknown, read: (x: unknown) => T): T | null => (v === undefined || v === null ? null : read(v));
const optBool = (v: unknown, what: string): boolean | null => opt(v, (x) => bool(x, what));
const optCount = (v: unknown, what: string): number | null => opt(v, (x) => count(x, what));
const name = (v: unknown, re: RegExp, what: string): string => { const s = str(v, 80, what); return re.test(s) ? s : bad(what); };
/** A text the gateway stores as given (a label); read leniently so one odd label never hides the whole list. */
const oneLine = (v: unknown, max: number, what: string): string => { const s = str(v, max, what); return s === "" || hasControl(s) ? bad(what) : s; };
const scopes = (v: unknown): string[] => list(v, 16, "scopeCeiling", (s) => str(s, 32, "scopeCeiling"));

function parseWebConfig(raw: unknown): WebConfig | null {
  if (raw === undefined || raw === null) return null;
  const o = record(raw, "backend.config");
  const max = field(o, "maxAgents");
  const maxAgents = max === undefined || max === null ? null : count(max, "config.maxAgents");
  if (maxAgents !== null && (maxAgents < 1 || maxAgents > 64)) return bad("config.maxAgents");
  const tier = field(o, "maxModelTier");
  const maxModelTier = tier === undefined || tier === null ? null : count(tier, "config.maxModelTier");
  if (maxModelTier !== null && (maxModelTier < 1 || maxModelTier > 4)) return bad("config.maxModelTier");
  return {
    connectorName: optStr(field(o, "connectorName"), 256, "config.connectorName"),
    maxAgents,
    maxModelTier,
    maxEffort: optStr(field(o, "maxEffort"), 32, "config.maxEffort"),
  };
}

export function parseBackend(raw: unknown): BackendInfo {
  const o = record(raw, "backend");
  const terms = record(field(o, "terms"), "terms");
  const kind = oneOf(field(o, "kind"), ["web", "native"] as const, "backend.kind");
  return {
    id: name(field(o, "id"), BACKEND_ID, "backend.id"),
    family: str(field(o, "family"), 64, "backend.family"),
    kind,
    terms: { grade: optStr(field(terms, "grade"), 32, "terms.grade"), needsAcknowledge: bool(field(terms, "needsAcknowledge"), "terms.needsAcknowledge") },
    scopeCeiling: scopes(field(o, "scopeCeiling")),
    enabled: bool(field(o, "enabled"), "backend.enabled"),
    ready: bool(field(o, "ready"), "backend.ready"),
    readiness: list(field(o, "readiness"), 32, "backend.readiness", (c): BackendReadiness => { const x = record(c, "readiness item"); return { id: str(field(x, "id"), 64, "readiness.id"), ok: bool(field(x, "ok"), "readiness.ok"), detail: optStr(field(x, "detail"), 1000, "readiness.detail"), ...parseCode(x) }; }),
    lastCheckedMs: optTime(field(o, "lastCheckedMs"), "backend.lastCheckedMs"),
    capacity: count(field(o, "capacity"), "backend.capacity"),
    running: count(field(o, "running"), "backend.running"),
    queued: count(field(o, "queued"), "backend.queued"),
    config: kind === "web" ? parseWebConfig(field(o, "config")) : null,
  };
}

/** A gateway that has no backends yet says nothing; that is an empty list, not an error. */
export const parseBackends = (v: unknown): BackendInfo[] => {
  const seen = new Set<string>();
  return list(v, 32, "backends", parseBackend).filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)));
};

export function parseCore(o: object): Core {
  const order = field(o, "routingOrder");
  const deny = field(o, "pathDeny");
  const mode = field(o, "fanoutMode");
  return {
    routingOrder: list(order, 32, "routingOrder", (s) => name(s, BACKEND_ID, "routingOrder")),
    routingSpillover: field(o, "routingSpillover") === true,
    claimGuard: field(o, "claimGuard") !== false,
    pathDeny: list(deny, MAX_PATH_DENY, "pathDeny", (s) => str(s, 256, "pathDeny")),
    fanoutMode: mode === undefined || mode === null ? "auto" : oneOf(mode, FANOUT_MODES, "fanoutMode"),
  };
}

function parseModel(raw: unknown): EndpointModel {
  const o = record(raw, "model");
  const caps = field(o, "capabilities") === undefined || field(o, "capabilities") === null ? {} : record(field(o, "capabilities"), "capabilities");
  return {
    id: str(field(o, "id"), 256, "model.id"),
    source: oneOf(field(o, "source"), ["discovered", "manual", "override"] as const, "model.source"),
    contextWindow: optCount(field(o, "contextWindow"), "model.contextWindow"),
    maxOutput: optCount(field(o, "maxOutput"), "model.maxOutput"),
    capabilities: { tools: optBool(field(caps, "tools"), "caps.tools"), images: optBool(field(caps, "images"), "caps.images"), thinking: optBool(field(caps, "thinking"), "caps.thinking") },
    effort: parseEffort(field(o, "effort")),
    accounts: field(o, "accounts") === undefined ? [] : list(field(o, "accounts"), 32, "model.accounts", (a) => str(a, 32, "model.account")),
  };
}

function parseEffort(raw: unknown): ModelEffort {
  if (raw === undefined || raw === null) return { support: "unknown", levels: [], from: null };
  const o = record(raw, "model.effort");
  const support = oneOf(field(o, "support"), ["unknown", "unsupported", "levels"] as const, "effort.support");
  return {
    support,
    levels: support === "levels" ? list(field(o, "levels"), 32, "effort.levels", (l) => str(l, 32, "effort.level")) : [],
    from: opt(field(o, "from"), (f) => oneOf(f, ["provider", "override"] as const, "effort.from")),
  };
}

function parseDiscovery(raw: unknown): Discovery {
  if (raw === undefined || raw === null) return { state: "never", fetchedAtMs: null, expiresAtMs: null, refreshing: false, errorClass: "", message: "", modelCount: null };
  const o = record(raw, "discovery");
  return {
    state: oneOf(field(o, "state"), DISCOVERY_STATES, "discovery.state"),
    fetchedAtMs: optTime(field(o, "fetchedAt"), "discovery.fetchedAt"),
    expiresAtMs: optTime(field(o, "expiresAt"), "discovery.expiresAt"),
    refreshing: field(o, "refreshing") === true,
    errorClass: optStr(field(o, "errorClass"), 64, "discovery.errorClass"),
    message: optStr(field(o, "message"), 500, "discovery.message"),
    modelCount: optCount(field(o, "modelCount"), "discovery.modelCount"),
  };
}

function parseAccount(raw: unknown): EndpointAccount {
  const o = record(raw, "account");
  const h = record(field(o, "health"), "health");
  return {
    label: oneLine(field(o, "label"), 32, "account.label"),
    maxConcurrent: count(field(o, "maxConcurrent"), "account.maxConcurrent"),
    hasKey: bool(field(o, "hasKey"), "account.hasKey"),
    health: { state: oneOf(field(h, "state"), ["healthy", "cooling", "disabled", "nokey"] as const, "health.state"), untilMs: optTime(field(h, "until"), "health.until"), reason: optStr(field(h, "reason"), 300, "health.reason"), inFlight: count(field(h, "inFlight"), "health.inFlight") },
    discovery: parseDiscovery(field(o, "discovery")),
  };
}

function parseTemplate(raw: unknown): Template {
  const o = record(raw, "template");
  return {
    id: name(field(o, "id"), ENDPOINT_ID, "template.id"),
    label: optStr(field(o, "label"), 120, "template.label"),
    family: oneOf(field(o, "family"), FAMILIES, "template.family"),
    baseUrl: str(field(o, "baseUrl"), 2048, "template.baseUrl"),
    builtIn: field(o, "builtIn") === true,
    revision: optStr(field(o, "revision"), 128, "template.revision"),
    creationId: optStr(field(o, "creationId"), 64, "template.creationId"),
    profiles: field(o, "profiles") === undefined ? [] : list(field(o, "profiles"), 64, "template.profiles", (p) => name(p, ENDPOINT_ID, "template.profile")),
  };
}

function parseEndpoint(raw: unknown): Endpoint {
  const o = record(raw, "endpoint");
  return {
    id: name(field(o, "id"), ENDPOINT_ID, "endpoint.id"),
    revision: optStr(field(o, "revision"), 128, "endpoint.revision"),
    creationId: optStr(field(o, "creationId"), 64, "endpoint.creationId"),
    label: optStr(field(o, "label"), 120, "endpoint.label"),
    family: oneOf(field(o, "family"), FAMILIES, "endpoint.family"),
    baseUrl: str(field(o, "baseUrl"), 2048, "endpoint.baseUrl"),
    anthropicVersion: optStr(field(o, "anthropicVersion"), 32, "endpoint.anthropicVersion"),
    template: opt(field(o, "template"), (raw) => { const x = record(raw, "endpoint.template"); return { id: name(field(x, "id"), ENDPOINT_ID, "template.id"), label: optStr(field(x, "label"), 120, "template.label"), family: oneOf(field(x, "family"), FAMILIES, "template.family"), baseUrl: str(field(x, "baseUrl"), 2048, "template.baseUrl") }; }),
    state: field(o, "state") === undefined ? "noKey" : oneOf(field(o, "state"), ["noKey", "delivered", "discovered", "ready"] as const, "endpoint.state"),
    headers: list(field(o, "headers"), 32, "headers", (h) => { const x = record(h, "header"); return { name: name(field(x, "name"), HEADER_NAME, "header.name"), hasSecret: bool(field(x, "hasSecret"), "header.hasSecret") }; }),
    accounts: list(field(o, "accounts"), 32, "accounts", parseAccount),
    models: list(field(o, "models"), 2000, "models", parseModel),
    timeoutMs: count(field(o, "timeoutMs"), "endpoint.timeoutMs"),
  };
}

function parseRefs(v: unknown): ModelRef[] {
  return list(v, 16, "workload", (r) => { const x = record(r, "model ref"); return { endpoint: name(field(x, "endpoint"), ENDPOINT_ID, "ref.endpoint"), model: str(field(x, "model"), 256, "ref.model"), effort: opt(field(x, "effort"), (e) => str(e, 32, "ref.effort")) }; });
}

export function parseBudget(v: unknown): Budget {
  if (v === undefined || v === null) return {};
  const o = record(v, "budget");
  const out: Budget = {};
  for (const k of BUDGET_KEYS) { const n = field(o, k); if (n !== undefined && n !== null) out[k] = count(n, k); }
  return out;
}

function parseRefStatus(raw: unknown): RefStatus {
  const x = record(raw, "ref status");
  return {
    endpoint: name(field(x, "endpoint"), ENDPOINT_ID, "ref.endpoint"),
    model: str(field(x, "model"), 256, "ref.model"),
    effort: opt(field(x, "effort"), (e) => str(e, 32, "ref.effort")),
    effectiveEffort: opt(field(x, "effectiveEffort"), (e) => str(e, 32, "ref.effectiveEffort")),
    effortStatus: oneOf(field(x, "effortStatus"), ["auto", "ok", "unsupported", "unverified"] as const, "ref.effortStatus"),
    routeStatus: oneOf(field(x, "routeStatus"), ["ok", "noKey", "noAccess", "disabled", "noTools"] as const, "ref.routeStatus"),
  };
}

function parseRouting(raw: unknown): RoutingInfo {
  const o = raw === undefined || raw === null ? {} : record(raw, "routing");
  const w = field(o, "workloads") === undefined || field(o, "workloads") === null ? {} : record(field(o, "workloads"), "routing.workloads");
  const statuses = (v: unknown): RefStatus[] => (v === undefined ? [] : list(v, 16, "routing.workload", parseRefStatus));
  return {
    revision: field(o, "revision") === undefined ? 0 : count(field(o, "revision"), "routing.revision"),
    maxRefs: field(o, "maxRefs") === undefined ? MAX_WORKLOAD_MODELS : count(field(o, "maxRefs"), "routing.maxRefs"),
    workloads: { light: statuses(field(w, "light")), coding: statuses(field(w, "coding")), reasoning: statuses(field(w, "reasoning")), multimodal: statuses(field(w, "multimodal")) },
    defaultEffortIncompatible: field(o, "defaultEffortIncompatible") === undefined ? [] : list(field(o, "defaultEffortIncompatible"), 64, "routing.defaultEffortIncompatible", (p) => { const x = record(p, "pair"); return { endpoint: name(field(x, "endpoint"), ENDPOINT_ID, "pair.endpoint"), model: str(field(x, "model"), 256, "pair.model") }; }),
  };
}

export function parseEndpoints(raw: unknown): EndpointsState | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "endpoints");
    const policy = field(o, "policy") === undefined || field(o, "policy") === null ? {} : record(field(o, "policy"), "policy");
    const w = field(policy, "workloads") === undefined || field(policy, "workloads") === null ? {} : record(field(policy, "workloads"), "workloads");
    const ceiling = field(o, "scopeCeiling");
    const seen = new Set<string>();
    return {
      endpoints: list(field(o, "endpoints"), 64, "endpoints", parseEndpoint).filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true))),
      templates: field(o, "templates") === undefined ? [] : list(field(o, "templates"), 64, "templates", parseTemplate),
      routing: parseRouting(field(o, "routing")),
      workloads: { light: parseRefs(field(w, "light")), coding: parseRefs(field(w, "coding")), reasoning: parseRefs(field(w, "reasoning")), multimodal: parseRefs(field(w, "multimodal")) },
      defaultEffort: opt(field(policy, "defaultEffort"), (e) => str(e, 32, "defaultEffort")),
      scopeCeiling: typeof ceiling === "string" ? [str(ceiling, 32, "scopeCeiling")] : scopes(ceiling),
      enabled: bool(field(o, "enabled"), "enabled"),
      budget: parseBudget(field(o, "budget")),
    };
  });
}

/** What removing a profile affects (`managed.endpoint.removePreview`). */
export interface RemovePreview {
  accounts: { label: string; hasKey: boolean }[];
  headers: { name: string; hasSecret: boolean }[];
  manualModels: string[];
  cachedModels: number;
  routing: { workload: string; position: number; model: string; remaining: { endpoint: string; model: string }[]; usesGatewaySelection: boolean }[];
  template: { id: string; label: string } | null;
  /** The routing revision `routing` was read at. */
  revision: number;
}
export function parseRemovePreview(raw: unknown): RemovePreview | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "preview");
    return {
      accounts: list(field(o, "accounts"), 32, "preview.accounts", (a) => { const x = record(a, "account"); return { label: oneLine(field(x, "label"), 32, "account.label"), hasKey: bool(field(x, "hasKey"), "account.hasKey") }; }),
      headers: list(field(o, "headers"), 32, "preview.headers", (h) => { const x = record(h, "header"); return { name: name(field(x, "name"), HEADER_NAME, "header.name"), hasSecret: bool(field(x, "hasSecret"), "header.hasSecret") }; }),
      manualModels: list(field(o, "manualModels"), 2000, "preview.manualModels", (m) => str(m, 256, "model")),
      cachedModels: count(field(o, "cachedModels"), "preview.cachedModels"),
      routing: list(field(o, "routing"), 64, "preview.routing", (v) => {
        const x = record(v, "route");
        return {
          workload: str(field(x, "workload"), 32, "route.workload"),
          position: count(field(x, "position"), "route.position"),
          model: str(field(x, "model"), 256, "route.model"),
          remaining: list(field(x, "remaining"), 16, "route.remaining", (n) => { const y = record(n, "pair"); return { endpoint: str(field(y, "endpoint"), 48, "pair.endpoint"), model: str(field(y, "model"), 256, "pair.model") }; }),
          usesGatewaySelection: bool(field(x, "usesGatewaySelection"), "route.usesGatewaySelection"),
        };
      }),
      template: opt(field(o, "template"), (v) => { const x = record(v, "template"); return { id: str(field(x, "id"), 48, "template.id"), label: optStr(field(x, "label"), 120, "template.label") }; }),
      revision: count(field(o, "revision"), "preview.revision"),
    };
  });
}

export function parseEndpointTest(raw: unknown): EndpointTest | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "test");
    return { ok: bool(field(o, "ok"), "ok"), errorClass: optStr(field(o, "errorClass"), 64, "errorClass"), message: optStr(field(o, "message"), 500, "message"), modelCount: optCount(field(o, "modelCount"), "modelCount") };
  });
}

export function parseDiscovered(raw: unknown): EndpointModel[] | undefined {
  return parseOr(raw, (r) => {
    const models = field(record(r, "discover"), "models");
    // A failed discovery answers `ok: false` with no list: that is not an empty list of models.
    return Array.isArray(models) ? list(models, 2000, "models", parseModel) : bad("models");
  });
}

// ------------------------------------------------------------------------------------------------ checks of typed values

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The base URL a key is sent to: HTTPS (plain HTTP only for this machine), no credentials, query or fragment in it. */
export function validateBaseUrl(input: string): string | undefined {
  const v = input.trim();
  if (v === "" || v.length > 2048 || hasControl(v)) return t("ui.backends.enter_the_address_of_the_api_for");
  let u: URL;
  try { u = new URL(v); } catch { return t("ui.backends.that_is_not_a_web_address"); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) return t("ui.backends.use_an_https_address_plain_http_is");
  if (u.username !== "" || u.password !== "") return t("ui.backends.leave_the_user_name_and_password_out_of");
  if (u.search !== "" || u.hash !== "") return t("ui.backends.leave_the_query_and_fragment_out_of_the");
  return undefined;
}
export const validateEndpointId = (input: string): string | undefined => (ENDPOINT_SLUG.test(input.trim()) ? undefined : t("ui.backends.use_lowercase_letters_digits_and_dashes_up_to_32"));
export const validateAccountLabel = (input: string): string | undefined => (ACCOUNT_LABEL.test(input.trim()) ? undefined : t("ui.backends.use_letters_digits_dots_dashes_and_underscores_up_to_32"));
export const validateHeaderName = (input: string): string | undefined => (HEADER_NAME.test(input.trim()) ? undefined : t("ui.backends.use_letters_digits_dashes_and_underscores_only"));
export function validateWholeNumber(min: number, max: number): (input: string) => string | undefined {
  return (input) => { const n = Number(input.trim()); return input.trim() !== "" && Number.isSafeInteger(n) && n >= min && n <= max ? undefined : t("ui.backends.enter_a_whole_number_from_to", { min, max }); };
}
export function validateModelId(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 128 || hasControl(v) || /\s/.test(v) ? t("ui.backends.enter_the_model_id_exactly_as_the_provider_names_it") : undefined;
}
/** An API key or a header value: one line, no surrounding space. Nothing about its shape is guessed (providers differ). */
export function validateSecret(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 4096 || hasControl(v) ? t("ui.backends.enter_the_value_on_one_line") : undefined;
}
export function validatePathPattern(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 256 || hasControl(v) ? t("ui.backends.enter_a_path_pattern_such_as_secrets") : undefined;
}

// ------------------------------------------------------------------------------------------------ words

export const FAMILY_LABEL = (f: Family): string => f === "openai-chat" ? t("ui.backends.openai_compatible_chat_completions") : f === "openai-responses" ? t("ui.backends.openai_compatible_responses") : t("ui.backends.anthropic_compatible");
export const WORKLOAD_LABEL = (w: Workload): string => w === "light" ? t("ui.backends.light_work") : w === "coding" ? t("ui.backends.coding") : w === "reasoning" ? t("ui.backends.reasoning") : t("ui.backends.images_and_multimodal");
export const FANOUT_LABEL = (m: string): string => m === "off" ? t("ui.backends.off_no_agent_starts_helpers") : m === "conservative" ? t("ui.backends.conservative") : m === "aggressive" ? t("ui.backends.aggressive") : t("ui.backends.automatic");
export const BUDGET_LABEL = (k: BudgetKey): string => k === "maxTurns" ? t("ui.backends.model_requests") : k === "maxToolCalls" ? t("ui.backends.tool_calls") : k === "maxTokens" ? t("ui.backends.tokens") : t("ui.backends.seconds_of_run_time");
export const spilloverExplainer = (): string => t("ui.backends.when_every_backend_before_one_that_can_take_a_task_is_busy");
export const routingExplainer = (): string => t("ui.backends.the_order_is_the_failover_order");
export const claimGuardExplainer = (): string => t("ui.backends.while_an_agent_is_still_connecting");
export const secretNote = (): string => t("ui.backends.keys_and_header_values_are_kept_in_the_editor_s_secret_storage");
export const modelsNote = (): string => t("ui.backends.models_come_from_the_provider_or_from_you");
export const termsFor = (b: BackendInfo): string => (b.family === "chatgpt-web" ? t("ui.managed.managed_agents_automate_chatgpt_com_in") : t("ui.backends.this_backend_automates_a_website", { family: b.family }));
export const health = (a: EndpointAccount): { label: string; tone: "ok" | "warn" | "error" | "neutral" } =>
  !a.hasKey ? { label: t("ui.backends.no_key"), tone: "warn" } : a.health.state === "healthy" ? { label: t("ui.backends.healthy"), tone: "ok" } : a.health.state === "cooling" ? { label: t("ui.backends.cooling_down"), tone: "warn" } : { label: t("ui.backends.disabled"), tone: "error" };

/** The scopes a ceiling or an agent may name, in words; unknown ones are shown as they are. */
export const scopeWords = (xs: readonly string[]): string => (xs.length === 0 ? t("presentation.managed_page.no_permissions") : xs.join(", "));

// ------------------------------------------------------------------------------------------------ what a person types for a browser backend

/** The connector name rule of the gateway: at most 64 characters, no control characters. */
export function validateConnectorName(input: string): string | undefined {
  const s = input.trim();
  if (s === "") return t("ui.managed_flow.enter_the_name_of_your_connector");
  if (s.length > 64) return t("ui.managed_flow.use_at_most_64_characters");
  if (hasControl(s)) return t("ui.managed_flow.use_plain_text_on_one_line");
  return undefined;
}

