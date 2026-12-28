// The model endpoints contract with the gateway as the editor sees it: types, strict readers for what the gateway answers, the
// checks of what a person types, and the words used for both. Free of `vscode`. An API key or a header value never appears in
// any answer (the gateway only says that one is held) and never in any type here.
import { ProtocolError } from "@codemcp/protocol";
import { bad, bool, count, field, list, oneOf, optStr, optTime, parseOr, record, shownStr, str } from "./wire.js";
import { t } from "../i18n.js";

/** An endpoint id never holds a colon: `endpoint:account` is the target of an account button. */
export const ENDPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
export const ACCOUNT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** What the gateway accepts for a NEW endpoint id: lowercase letters, digits and dashes. */
export const MAX_ENDPOINTS = 16;
export const MAX_WORKLOAD_MODELS = 8;
export const MAX_ACCOUNT_REQUESTS = 8;
/** What is shown of a provider's own words. */
const MAX_PROVIDER_TEXT = 500;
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
export const BUDGET_KEYS = ["maxTurns", "maxToolCalls", "maxTokens", "maxWallSeconds"] as const;
export type BudgetKey = (typeof BUDGET_KEYS)[number];
export type Budget = Partial<Record<BudgetKey, number>>;

/** Why the gateway could not read its stored settings; everything it would change is refused until that is repaired. */
export const FAULTS = ["io", "malformed", "newer", "conflict", "missing"] as const;
/** `other` is a code this editor does not know: still a fault, never read as "fine". */
export type Fault = (typeof FAULTS)[number] | "other";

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
/** What you entered or changed about a model, as the gateway stores it. A fact that is not in it follows the provider. */
export interface StoredModel { readonly id: string; readonly capabilities: Readonly<Record<string, unknown>>; readonly [fact: string]: unknown }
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
  /** What is known of each model: what the provider lists with your entries over it. Never written back. */
  models: EndpointModel[];
  storedModels: StoredModel[];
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
  /** Set while the stored endpoints could not be read: `endpoints` then says nothing about what exists, so nothing is changed or cleaned up. */
  fault: Fault | null;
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
export const parseFault = (v: unknown): Fault | null => (v === undefined || v === null ? null : FAULTS.find((f) => f === v) ?? "other");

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

function parseStoredModel(raw: unknown): StoredModel {
  const o = record(raw, "stored model");
  return { ...o, id: str(field(o, "id"), 256, "storedModel.id"), capabilities: { ...record(field(o, "capabilities"), "storedModel.capabilities") } };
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
    message: shownStr(field(o, "message"), MAX_PROVIDER_TEXT, "discovery.message"),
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
    health: { state: oneOf(field(h, "state"), ["healthy", "cooling", "disabled", "nokey"] as const, "health.state"), untilMs: optTime(field(h, "until"), "health.until"), reason: shownStr(field(h, "reason"), MAX_PROVIDER_TEXT, "health.reason"), inFlight: count(field(h, "inFlight"), "health.inFlight") },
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
    // Written back with every change of the profile: an answer without them must not read as "none".
    storedModels: field(o, "storedModels") === undefined ? bad("storedModels") : list(field(o, "storedModels"), 2000, "storedModels", parseStoredModel),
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
    const seen = new Set<string>();
    return {
      endpoints: list(field(o, "endpoints"), 64, "endpoints", parseEndpoint).filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true))),
      templates: field(o, "templates") === undefined ? [] : list(field(o, "templates"), 64, "templates", parseTemplate),
      routing: parseRouting(field(o, "routing")),
      workloads: { light: parseRefs(field(w, "light")), coding: parseRefs(field(w, "coding")), reasoning: parseRefs(field(w, "reasoning")), multimodal: parseRefs(field(w, "multimodal")) },
      defaultEffort: opt(field(policy, "defaultEffort"), (e) => str(e, 32, "defaultEffort")),
      fault: parseFault(field(o, "fault")),
    };
  });
}

/** What removing a profile affects (`model.endpoint.removePreview`). */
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
    return { ok: bool(field(o, "ok"), "ok"), errorClass: optStr(field(o, "errorClass"), 64, "errorClass"), message: shownStr(field(o, "message"), MAX_PROVIDER_TEXT, "message"), modelCount: optCount(field(o, "modelCount"), "modelCount") };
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
/** The gateway's limits for the name of a provider or profile (characters) and for an address (bytes). */
export const MAX_NAME = 64;
const MAX_ADDRESS_BYTES = 512;

/** The name of a provider or profile. */
export function validateName(input: string): string | undefined {
  const v = input.trim();
  return v === "" || [...v].length > MAX_NAME || /\p{Cc}/u.test(v) ? t("ui.model_api.use_a_name_of_1_to_64_characters") : undefined;
}

/** The base URL a key is sent to: HTTPS (plain HTTP only for this machine), no credentials, query or fragment in it. */
export function validateBaseUrl(input: string): string | undefined {
  const v = input.trim();
  if (v === "" || hasControl(v)) return t("ui.model_api.enter_the_address_of_the_api_for");
  let u: URL;
  try { u = new URL(v); } catch { return t("ui.model_api.that_is_not_a_web_address"); }
  // As typed and as it is sent: writing out other scripts makes it longer.
  if ([v, u.href].some((x) => new TextEncoder().encode(x).length > MAX_ADDRESS_BYTES)) return t("ui.model_api.the_address_is_longer_than_512_bytes");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) return t("ui.model_api.use_an_https_address_plain_http_is");
  if (u.username !== "" || u.password !== "") return t("ui.model_api.leave_the_user_name_and_password_out_of");
  if (u.search !== "" || u.hash !== "") return t("ui.model_api.leave_the_query_and_fragment_out_of_the");
  return undefined;
}
export const validateAccountLabel = (input: string): string | undefined => (ACCOUNT_LABEL.test(input.trim()) ? undefined : t("ui.model_api.use_letters_digits_dots_dashes_and_underscores_up_to_32"));
export const validateHeaderName = (input: string): string | undefined => (HEADER_NAME.test(input.trim()) ? undefined : t("ui.model_api.use_letters_digits_dashes_and_underscores_only"));
export function validateWholeNumber(min: number, max: number): (input: string) => string | undefined {
  return (input) => { const n = Number(input.trim()); return input.trim() !== "" && Number.isSafeInteger(n) && n >= min && n <= max ? undefined : t("ui.model_api.enter_a_whole_number_from_to", { min, max }); };
}
export function validateModelId(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 128 || hasControl(v) || /\s/.test(v) ? t("ui.model_api.enter_the_model_id_exactly_as_the_provider_names_it") : undefined;
}
/** An API key or a header value: one line, no surrounding space. Nothing about its shape is guessed (providers differ). */
export function validateSecret(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 4096 || hasControl(v) ? t("ui.model_api.enter_the_value_on_one_line") : undefined;
}
export function validatePathPattern(input: string): string | undefined {
  const v = input.trim();
  return v === "" || v.length > 256 || hasControl(v) ? t("ui.model_api.enter_a_path_pattern_such_as_secrets") : undefined;
}

// ------------------------------------------------------------------------------------------------ words

export const FAMILY_LABEL = (f: Family): string => f === "openai-chat" ? t("ui.model_api.openai_compatible_chat_completions") : f === "openai-responses" ? t("ui.model_api.openai_compatible_responses") : t("ui.model_api.anthropic_compatible");
export const WORKLOAD_LABEL = (w: Workload): string => w === "light" ? t("ui.model_api.light_work") : w === "coding" ? t("ui.model_api.coding") : w === "reasoning" ? t("ui.model_api.reasoning") : t("ui.model_api.images_and_multimodal");
export const BUDGET_LABEL = (k: BudgetKey): string => k === "maxTurns" ? t("ui.model_api.model_requests") : k === "maxToolCalls" ? t("ui.model_api.tool_calls") : k === "maxTokens" ? t("ui.model_api.tokens") : t("ui.model_api.seconds_of_run_time");
export const secretNote = (): string => t("ui.model_api.keys_and_header_values_are_kept_in_the_editor_s_secret_storage");
export const modelsNote = (): string => t("ui.model_api.models_come_from_the_provider_or_from_you");
export const health = (a: EndpointAccount): { label: string; tone: "ok" | "warn" | "error" | "neutral" } =>
  !a.hasKey ? { label: t("ui.model_api.no_key"), tone: "warn" } : a.health.state === "healthy" ? { label: t("ui.model_api.healthy"), tone: "ok" } : a.health.state === "cooling" ? { label: t("ui.model_api.cooling_down"), tone: "warn" } : { label: t("ui.model_api.disabled"), tone: "error" };

/** What a fault means for the reader; the stored files and the keys in the editor are untouched in every case. */
export function faultText(f: Fault): string {
  switch (f) {
    case "io": return t("ui.model_api.fault_io");
    case "malformed": return t("ui.model_api.fault_malformed");
    case "newer": return t("ui.model_api.fault_newer");
    case "conflict": return t("ui.model_api.fault_conflict");
    case "missing": return t("ui.model_api.fault_missing");
    case "other": return t("ui.model_api.fault_unspecified");
  }
}

/** The error the flows and the store report when an answer was unreadable. */
export const unreadable = (what: string): ProtocolError => new ProtocolError("InvalidRequest", t("common.the_gateway_sent_this_editor_could", { what }));
