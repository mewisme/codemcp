// What happens when the person changes the agent backends, the order they are tried in, the model endpoints, their accounts and
// models, or the default models of a kind of work. Free of `vscode` so the rules are testable. Every question goes through the
// dialog helpers (the Control Center page when the page asked, otherwise the editor's own), the gateway is called only after an
// explicit answer, removing anything asks first with a destructive button, and a secret is typed in a hidden field and travels
// only through `EndpointCredentials` (never through this file's gateway calls, state, settings or messages). A text from the
// gateway is neutralised before it is put in a message.
import { t } from "../i18n.js";
import {
  BUDGET_KEYS, BUDGET_LABEL, FAMILIES, MAX_ACCOUNT_REQUESTS, MAX_ENDPOINTS, MAX_WORKLOAD_MODELS, FAMILY_LABEL, FANOUT_LABEL, FANOUT_MODES, MAX_PATH_DENY, PROVIDER_PRESETS, WORKLOADS, WORKLOAD_LABEL, parseDiscovered, parseEndpointTest,
  termsFor, validateConnectorName, validateAccountLabel, validateHeaderName, validateBaseUrl, validateEndpointId, validateModelId, validatePathPattern, validateSecret, validateWholeNumber,
  EFFORT_CEILINGS, MODEL_TIERS,
  type BackendInfo, type Budget, type BudgetKey, type Endpoint, type EndpointModel, type EndpointsState, type Family, type ModelRef, type ProviderPreset, type Workload,
} from "./backends.js";
import { keyOfAccount, type EndpointCredentials } from "./endpoint-credentials.js";
import { MAX_AGENTS_LIMIT } from "./managed.js";
import type { UiState } from "./models.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";
import { unreadable } from "./managed.js";
import { providerName } from "./presentation/copy.js";
import { codedText } from "./wire-text.js";

export interface BackendsFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A yes/no question with Cancel as the default; `button` names the confirming answer. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** A text question; `password` hides what is typed. `undefined` when dismissed. */
  input(opts: { title: string; prompt: string; value?: string; password?: boolean; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  progress<T>(title: string, work: () => Promise<T>): Promise<T>;
}

export interface BackendsFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: BackendsFlowUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the managed status and the endpoint list so a decision is made on current facts. */
  refresh(): Promise<void>;
  credentials: Pick<EndpointCredentials, "setKey" | "setHeaderValue" | "removeKey" | "removeHeaderValue" | "dropEndpoint">;
}

const backendLabel = (b: BackendInfo): string => providerName(b.id);
const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : t("ui.managed_flow.the_request_failed"), 240);
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONCURRENCY = 4;

/** Sends one gateway request; a refusal is shown as what the gateway said and nothing changes. Returns the answer, or `undefined` after a refusal. */
async function call(d: BackendsFlowDeps, method: string, payload: Record<string, unknown>, failure: string): Promise<Record<string, unknown> | undefined> {
  try {
    const out = await d.gateway(method, payload);
    await d.refresh();
    return out;
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    await d.refresh().catch(() => undefined);
    return undefined;
  }
}

async function facts(d: BackendsFlowDeps): Promise<{ backends: BackendInfo[]; core: NonNullable<UiState["managed"]>["config"] | undefined }> {
  await d.refresh();
  const m = d.state().managed;
  return { backends: m?.backends ?? [], core: m?.config };
}

async function endpointsOf(d: BackendsFlowDeps): Promise<EndpointsState | undefined> {
  await d.refresh();
  const e = d.state().endpoints;
  if (e === undefined) d.ui.warn(t("ui.backends_flow.the_gateway_has_not_reported_the_model_endpoints"));
  return e;
}

async function pickBackend(d: BackendsFlowDeps, id: string | undefined, title: string, fits: (b: BackendInfo) => boolean): Promise<BackendInfo | undefined> {
  const { backends } = await facts(d);
  if (id !== undefined) {
    const b = backends.find((x) => x.id === id);
    if (!b) d.ui.warn(t("ui.backends_flow.that_backend_no_longer_exists"));
    return b;
  }
  const eligible = backends.filter(fits);
  if (eligible.length === 0) { d.ui.info(t("ui.backends_flow.no_backend_fits")); return undefined; }
  if (eligible.length === 1) return eligible[0];
  const picked = await d.ui.choose<string>(title, t("ui.backends_flow.choose_a_backend"), eligible.map((b) => ({ label: shown(b.id, 64), description: shown(b.family, 40), value: b.id })));
  return eligible.find((b) => b.id === picked);
}

// ------------------------------------------------------------------------------------------------ backends

/** Turns a backend on. A backend whose terms need acknowledging shows them first, with Cancel as the default answer. */
export async function enableBackend(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await pickBackend(d, id, t("ui.backends_flow.turn_on_a_backend"), (x) => !x.enabled);
  if (!b) return;
  if (b.enabled) { d.ui.info(t("ui.backends_flow.that_backend_is_already_on")); return; }
  // A browser backend cannot work without the name of the owner's connector: ask for it before anything else is decided.
  let name: string | undefined;
  if (b.config !== null && b.config.connectorName === "") {
    name = await askConnectorName(d, b, "");
    if (name === undefined) return;
  }
  if (b.terms.needsAcknowledge && !(await d.ui.confirm(t("ui.backends_flow.turn_on_backend", { backend: shown(b.id, 64) }), `${termsFor(b)} ${t("ui.backends_flow.nothing_starts_until_an_agent_asks_for_this_backend")}`, t("ui.managed_flow.i_understand_enable")))) return;
  const out = await call(d, "managed.configure", { backend: b.id, patch: { enabled: true, ...(b.terms.needsAcknowledge ? { acknowledgeTerms: true } : {}), ...(name !== undefined ? { connectorName: name } : {}) } }, t("ui.backends_flow.the_backend_was_not_turned_on"));
  if (out !== undefined) d.ui.info(t("ui.backends_flow.backend_is_on_use_check_readiness", { backend: shown(b.id, 64) }));
}

export async function disableBackend(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await pickBackend(d, id, t("ui.backends_flow.turn_off_a_backend"), (x) => x.enabled);
  if (!b) return;
  if (!b.enabled) { d.ui.info(t("ui.backends_flow.that_backend_is_already_off")); return; }
  const busy = b.running + b.queued;
  const detail = `${t("ui.backends_flow.no_new_agent_can_start_on_it")} ${busy > 0 ? t("ui.managed_flow.agents_are_still_running_or_queued", { count: busy }) : t("ui.managed_flow.no_agent_is_running")}`;
  if (!(await d.ui.confirm(t("ui.backends_flow.turn_off_backend", { backend: shown(b.id, 64) }), detail, t("common.turn_off")))) return;
  if ((await call(d, "managed.configure", { backend: b.id, patch: { enabled: false } }, t("ui.backends_flow.the_backend_was_not_turned_off"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_is_off", { backend: shown(b.id, 64) }));
}

// ------------------------------------------------------------------------------------------------ browser backend settings

async function askConnectorName(d: BackendsFlowDeps, b: BackendInfo, current: string): Promise<string | undefined> {
  const text = await d.ui.input({
    title: t("ui.backends_flow.backend_connector_name", { backend: backendLabel(b) }),
    prompt: t("ui.backends_flow.the_name_of_your_codemcp_connector_as_this_site_lists_it"),
    ...(current !== "" ? { value: current } : {}),
    validate: validateConnectorName,
  });
  return text === undefined || validateConnectorName(text) !== undefined ? undefined : text.trim();
}

/** The settings of one browser backend, or undefined (after saying so) for a backend that has none. */
async function webBackend(d: BackendsFlowDeps, id: string | undefined, title: string): Promise<(BackendInfo & { config: NonNullable<BackendInfo["config"]> }) | undefined> {
  const b = await pickBackend(d, id, title, (x) => x.config !== null);
  if (!b) return undefined;
  if (b.config === null) { d.ui.warn(t("ui.backends_flow.that_backend_has_no_browser_settings")); return undefined; }
  return { ...b, config: b.config };
}

/** Sets the name of the owner's CodeMCP connector as the site lists it. */
export async function setConnectorName(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await webBackend(d, id, t("ui.backends_flow.set_the_connector_name_of_a_backend"));
  if (!b) return;
  const name = await askConnectorName(d, b, b.config.connectorName);
  if (name === undefined) return;
  if ((await call(d, "managed.configure", { backend: b.id, patch: { connectorName: name } }, t("ui.backends_flow.the_connector_name_was_not_saved"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_connector_is_not_checked_until_you_check_readiness", { backend: shown(b.id, 64), value: shown(name, 64) }));
}

/** How many agents one browser backend runs at once. */
export async function setBackendConcurrency(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await webBackend(d, id, t("ui.backends_flow.set_how_many_agents_a_backend_runs_at_once"));
  if (!b) return;
  const picked = await d.ui.choose<number>(t("ui.backends_flow.backend_agents_at_once", { backend: backendLabel(b) }), t("ui.managed_flow.choose_how_many_may_run_at"), Array.from({ length: MAX_AGENTS_LIMIT }, (_, i): Choice<number> => ({
    label: String(i + 1), description: i + 1 === b.config.maxAgents ? t("ui.browser_settings.current") : "", detail: i === 0 ? t("ui.managed_flow.one_at_a_time") : t("ui.managed_flow.up_to_chat_tabs_at_once", { value: i + 1 }), value: i + 1,
  })));
  if (picked === undefined) return;
  if (picked === b.config.maxAgents) { d.ui.info(t("ui.managed_flow.that_is_already_the_limit")); return; }
  if ((await call(d, "managed.configure", { backend: b.id, patch: { maxAgents: picked } }, t("ui.managed_flow.the_limit_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_runs_up_to_agents", { backend: shown(b.id, 64), count: picked }));
}

/** The most capable model a spawn on a browser backend may pick: a subagent seldom needs a flagship. */
export async function setModelCeiling(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await webBackend(d, id, t("ui.backends_flow.set_the_model_ceiling_of_a_backend"));
  if (!b) return;
  const current = b.config.maxModelTier ?? 3;
  const detail = { 1: t("ui.backends_flow.tier_small"), 2: t("ui.backends_flow.tier_everyday"), 3: t("ui.backends_flow.tier_balanced"), 4: t("ui.backends_flow.tier_flagship") } as const;
  const picked = await d.ui.choose<number>(t("ui.backends_flow.backend_model_ceiling", { backend: backendLabel(b) }), t("ui.backends_flow.choose_the_most_capable_model_a_spawn_may_pick"), MODEL_TIERS.map((n): Choice<number> => ({ label: String(n), description: n === current ? t("ui.browser_settings.current") : "", detail: detail[n], value: n })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(t("ui.managed_flow.that_is_already_the_limit")); return; }
  if ((await call(d, "managed.configure", { backend: b.id, patch: { maxModelTier: picked } }, t("ui.managed_flow.the_limit_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_model_ceiling_is", { backend: shown(b.id, 64), value: picked }));
}

/** The highest reasoning effort a spawn on a browser backend may pick. */
export async function setEffortCeiling(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await webBackend(d, id, t("ui.backends_flow.set_the_effort_ceiling_of_a_backend"));
  if (!b) return;
  const current = b.config.maxEffort === "" ? "high" : b.config.maxEffort;
  const picked = await d.ui.choose<string>(t("ui.backends_flow.backend_effort_ceiling", { backend: backendLabel(b) }), t("ui.backends_flow.choose_the_highest_effort_a_spawn_may_pick"), EFFORT_CEILINGS.map((e): Choice<string> => ({ label: e, description: e === current ? t("ui.browser_settings.current") : "", detail: e === "high" ? t("ui.backends_flow.effort_default") : "", value: e })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(t("ui.managed_flow.that_is_already_the_limit")); return; }
  if ((await call(d, "managed.configure", { backend: b.id, patch: { maxEffort: picked } }, t("ui.managed_flow.the_limit_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_effort_ceiling_is", { backend: shown(b.id, 64), value: picked }));
}

/** Runs the non-sending preflight of one backend behind a progress notification and says what it found. */
export async function checkBackend(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await pickBackend(d, id, t("ui.backends_flow.check_a_backend"), (x) => x.enabled);
  if (!b) return;
  if (!b.enabled) { d.ui.warn(t("ui.backends_flow.turn_the_backend_on_before_checking")); return; }
  try {
    await d.ui.progress(t("ui.backends_flow.checking_backend", { backend: shown(b.id, 64) }), () => d.gateway("managed.check", { backend: b.id }));
  } catch (e) { d.ui.warn(t("common.failure_detail", { failure: t("ui.backends_flow.the_check_failed"), detail: reasonOf(e) })); return; }
  await d.refresh();
  const after = d.state().managed?.backends.find((x) => x.id === b.id);
  const failed = after?.readiness.find((r) => !r.ok);
  if (after?.ready === true && failed === undefined) d.ui.info(t("ui.backends_flow.backend_is_ready", { backend: shown(b.id, 64) }));
  else d.ui.warn(t("ui.backends_flow.backend_is_not_ready", { backend: shown(b.id, 64), problem: failed === undefined ? t("presentation.managed_page.the_gateway_has_not_verified_every") : `${shown(failed.id, 40)}${codedText(failed) !== "" ? `: ${shown(codedText(failed), 200)}` : ""}` }));
}

/** Moves a backend one place in the failover order; a backend that is not in the order is added at the end first. */
export async function moveBackend(d: BackendsFlowDeps, id: string | undefined, direction: "up" | "down"): Promise<void> {
  const b = await pickBackend(d, id, direction === "up" ? t("ui.backends_flow.move_a_backend_up") : t("ui.backends_flow.move_a_backend_down"), () => true);
  if (!b) return;
  const { backends, core } = await facts(d);
  const known = new Set(backends.map((x) => x.id));
  const order = (core?.routingOrder ?? []).filter((x) => known.has(x));
  let at = order.indexOf(b.id);
  if (at < 0) { if (direction === "down") { d.ui.info(t("presentation.backends_page.move_it_up_to_add_it_to_the_order")); return; } order.push(b.id); at = order.length - 1; }
  const to = direction === "up" ? at - 1 : at + 1;
  if (to < 0 || to >= order.length) { d.ui.info(direction === "up" ? t("presentation.backends_page.it_is_already_first") : t("presentation.backends_page.it_is_already_last")); return; }
  [order[at], order[to]] = [order[to] as string, order[at] as string];
  await call(d, "managed.configure", { patch: { routingOrder: order } }, t("ui.backends_flow.the_order_was_not_changed"));
}

const CEILINGS: string[][] = [["read"], ["read", "write"], ["read", "write", "execute"], ["read", "write", "execute", "network"], ["read", "write", "execute", "network", "control"]];
const ceilingText = (c: readonly string[]): string => (c.length === 5 ? t("ui.backends_flow.everything_including_control") : c.join(", "));

/** Sets the most an agent on this backend may be given. Widening it to commands, the network or control asks first. */
export async function setScopeCeiling(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await pickBackend(d, id, t("ui.backends_flow.set_the_scope_limit_of_a_backend"), (x) => x.kind === "native");
  if (!b) return;
  const picked = await d.ui.choose<string[]>(t("ui.backends_flow.scope_limit_of_backend", { backend: shown(b.id, 64) }), t("ui.backends_flow.the_most_an_agent_on_this_backend_may_be_given"), CEILINGS.map((c) => ({ label: ceilingText(c), description: c.join(" · ") === b.scopeCeiling.join(" · ") ? t("ui.backends_flow.current") : "", value: c })));
  if (picked === undefined) return;
  const widening = picked.some((s) => (s === "execute" || s === "network" || s === "control") && !b.scopeCeiling.includes(s));
  if (widening && !(await d.ui.confirm(t("ui.backends_flow.let_agents_on_backend_do_more", { backend: shown(b.id, 64) }), t("ui.backends_flow.agents_on_this_backend_may_now_be_given", { scopes: ceilingText(picked) }), t("ui.backends_flow.allow_this")))) return;
  if ((await call(d, "managed.configure", { backend: b.id, patch: { scopeCeiling: picked } }, t("ui.backends_flow.the_scope_limit_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.scope_limit_is_now", { scopes: ceilingText(picked) }));
}

/** Sets one ceiling of the default budget of an agent on this backend. */
export async function setBudget(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await pickBackend(d, id, t("ui.backends_flow.set_the_budget_of_a_backend"), (x) => x.kind === "native");
  if (!b) return;
  const current: Budget = d.state().endpoints?.budget ?? {};
  const key = await d.ui.choose<BudgetKey>(t("ui.backends_flow.budget_of_backend", { backend: shown(b.id, 64) }), t("ui.backends_flow.what_an_agent_may_use_before_it_is_stopped"), BUDGET_KEYS.map((k) => ({ label: BUDGET_LABEL(k), description: current[k] === undefined ? t("ui.backends_flow.default") : String(current[k]), value: k })));
  if (key === undefined) return;
  const raw = await d.ui.input({ title: BUDGET_LABEL(key), prompt: t("ui.backends_flow.enter_the_new_ceiling_as_a_whole_number"), ...(current[key] !== undefined ? { value: String(current[key]) } : {}), validate: validateWholeNumber(1, 1_000_000_000) });
  if (raw === undefined) return;
  if ((await call(d, "managed.configure", { backend: b.id, patch: { budget: { ...current, [key]: Number(raw.trim()) } } }, t("ui.backends_flow.the_budget_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.budget_changed"));
}

// ------------------------------------------------------------------------------------------------ placement settings

export async function setMaxAgents(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  const cap = d.state().managed?.globalMaxAgents ?? core?.maxAgents;
  const raw = await d.ui.input({ title: t("ui.backends_flow.agents_running_at_once"), prompt: t("ui.backends_flow.how_many_managed_agents_may_run_at_the_same_time", { max: MAX_AGENTS_LIMIT }), ...(cap !== undefined ? { value: String(cap) } : {}), validate: validateWholeNumber(1, MAX_AGENTS_LIMIT) });
  if (raw === undefined) return;
  await call(d, "managed.configure", { patch: { maxAgents: Number(raw.trim()) } }, t("ui.backends_flow.the_limit_was_not_changed"));
}

export async function setFanout(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  const mode = await d.ui.choose<string>(t("ui.backends_flow.helper_agents"), t("ui.backends_flow.whether_an_agent_may_start_helper_agents"), FANOUT_MODES.map((m) => ({ label: FANOUT_LABEL(m), description: m === core?.fanoutMode ? t("ui.backends_flow.current") : "", value: m })));
  if (mode === undefined) return;
  await call(d, "managed.configure", { patch: { fanoutMode: mode } }, t("ui.backends_flow.the_setting_was_not_changed"));
}

export async function toggleSpillover(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  if (core === undefined) { d.ui.warn(t("ui.backends_flow.the_gateway_has_not_reported_the_settings")); return; }
  await call(d, "managed.configure", { patch: { routingSpillover: !core.routingSpillover } }, t("ui.backends_flow.the_setting_was_not_changed"));
}

/** Turning the claim guard off removes a protection, so it asks first; turning it on does not. */
export async function toggleClaimGuard(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  if (core === undefined) { d.ui.warn(t("ui.backends_flow.the_gateway_has_not_reported_the_settings")); return; }
  if (core.claimGuard && !(await d.ui.confirm(t("ui.backends_flow.turn_the_guard_off_question"), t("ui.backends_flow.until_an_agent_connects_its_session_could_use_your_connector_s_rights"), t("ui.backends_flow.turn_the_guard_off")))) return;
  await call(d, "managed.configure", { patch: { claimGuard: !core.claimGuard } }, t("ui.backends_flow.the_setting_was_not_changed"));
}

export async function addPathDeny(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  const current = core?.pathDeny ?? [];
  if (current.length >= MAX_PATH_DENY) { d.ui.warn(t("ui.backends_flow.the_list_is_full")); return; }
  const raw = await d.ui.input({ title: t("ui.backends_flow.deny_a_path_to_agents"), prompt: t("ui.backends_flow.a_pattern_relative_to_the_workspace_root"), validate: (v) => validatePathPattern(v) ?? (current.includes(v.trim()) ? t("ui.backends_flow.that_pattern_is_already_listed") : undefined) });
  if (raw === undefined) return;
  await call(d, "managed.configure", { patch: { pathDeny: [...current, raw.trim()] } }, t("ui.backends_flow.the_list_was_not_changed"));
}

export async function removePathDeny(d: BackendsFlowDeps): Promise<void> {
  const { core } = await facts(d);
  const current = core?.pathDeny ?? [];
  if (current.length === 0) { d.ui.info(t("presentation.backends_page.no_path_is_denied_to_agents")); return; }
  const pattern = await d.ui.choose<string>(t("ui.backends_flow.remove_a_denied_path"), t("ui.backends_flow.choose_the_pattern_to_remove"), current.map((p) => ({ label: shown(p, 120), value: p })));
  if (pattern === undefined) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.stop_denying_the_path", { path: shown(pattern, 120) }), t("ui.backends_flow.agents_may_reach_it_again_subject_to_their_other_limits"), t("ui.backends_flow.remove_the_path")))) return;
  await call(d, "managed.configure", { patch: { pathDeny: current.filter((p) => p !== pattern) } }, t("ui.backends_flow.the_list_was_not_changed"));
}

// ------------------------------------------------------------------------------------------------ endpoints

const wireModel = (m: EndpointModel): Record<string, unknown> => ({
  id: m.id,
  source: m.source,
  ...(m.contextWindow !== null ? { contextWindow: m.contextWindow } : {}),
  ...(m.maxOutput !== null ? { maxOutput: m.maxOutput } : {}),
  capabilities: { ...(m.capabilities.tools !== null ? { tools: m.capabilities.tools } : {}), ...(m.capabilities.images !== null ? { images: m.capabilities.images } : {}), ...(m.capabilities.thinking !== null ? { thinking: m.capabilities.thinking } : {}) },
});
/** The non-secret fields of an endpoint, as `managed.endpoint.upsert` takes them. Header NAMES only; no value exists here. */
const wireEndpoint = (e: Endpoint): Record<string, unknown> => ({
  id: e.id, label: e.label, family: e.family, baseUrl: e.baseUrl, timeoutMs: e.timeoutMs,
  headers: e.headers.map((h) => ({ name: h.name })),
  accounts: e.accounts.map((a) => ({ label: a.label, maxConcurrent: a.maxConcurrent })),
  // Only what you entered or changed: the models the provider lists are the gateway's own to keep.
  models: e.models.filter((m) => m.source !== "discovered").map(wireModel),
});

async function upsert(d: BackendsFlowDeps, e: Endpoint, failure: string): Promise<boolean> {
  return (await call(d, "managed.endpoint.upsert", { endpoint: wireEndpoint(e) }, failure)) !== undefined;
}

async function pickEndpoint(d: BackendsFlowDeps, id: string | undefined, title: string): Promise<Endpoint | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  if (id !== undefined) {
    const e = s.endpoints.find((x) => x.id === id);
    if (!e) d.ui.warn(t("ui.backends_flow.that_endpoint_no_longer_exists"));
    return e;
  }
  if (s.endpoints.length === 0) { d.ui.info(t("presentation.backends_page.no_model_endpoint_yet")); return undefined; }
  if (s.endpoints.length === 1) return s.endpoints[0];
  const picked = await d.ui.choose<string>(title, t("ui.backends_flow.choose_an_endpoint"), s.endpoints.map((e) => ({ label: shown(e.label !== "" ? e.label : e.id, 60), description: shown(e.id, 48), value: e.id })));
  return s.endpoints.find((e) => e.id === picked);
}

const splitTarget = (target: string): [string, string] | undefined => { const i = target.indexOf(":"); return i > 0 ? [target.slice(0, i), target.slice(i + 1)] : undefined; };

const secretPrompt = (what: string): { title: string; prompt: string; password: true; validate: typeof validateSecret } => ({ title: what, prompt: t("ui.backends_flow.it_is_kept_in_the_editor_s_secret_storage_and_never_shown_again"), password: true, validate: validateSecret });

/** Asks for an API key and stores and sends it; says only what happened. */
async function askKey(d: BackendsFlowDeps, endpoint: string, account: string): Promise<boolean> {
  const value = await d.ui.input(secretPrompt(t("ui.backends_flow.api_key_for_account_on_endpoint", { account: shown(account, 32), endpoint: shown(endpoint, 48) })));
  if (value === undefined) return false;
  try { await d.credentials.setKey(endpoint, account, value); } catch (e) { d.ui.warn(reasonOf(e)); await d.refresh().catch(() => undefined); return false; }
  await d.refresh();
  const sent = d.state().endpoints?.endpoints.find((x) => x.id === endpoint)?.accounts.find((a) => a.label === account)?.hasKey === true;
  d.ui.info(sent ? t("ui.backends_flow.the_key_was_saved_and_sent_to_the_gateway") : t("ui.backends_flow.the_key_was_saved_and_will_be_sent_when_the_gateway_is_attached"));
  return true;
}

const DEFAULT_ACCOUNT = "main";
type NewEndpoint = Pick<Endpoint, "id" | "label" | "family" | "baseUrl"> & { account: string };

/** A known provider: nothing to type but the key. A second endpoint of the same provider gets the next free id. */
function presetEndpoint(p: ProviderPreset, taken: ReadonlySet<string>): NewEndpoint {
  let n = 1;
  while (taken.has(n === 1 ? p.id : `${p.id}-${n}`)) n += 1;
  return { id: n === 1 ? p.id : `${p.id}-${n}`, label: n === 1 ? p.label : `${p.label} ${n}`, family: p.family, baseUrl: p.baseUrl, account: DEFAULT_ACCOUNT };
}

async function askCustomEndpoint(d: BackendsFlowDeps, taken: ReadonlySet<string>): Promise<NewEndpoint | undefined> {
  const family = await d.ui.choose<Family>(t("ui.backends_flow.add_a_model_endpoint"), t("ui.backends_flow.which_protocol_does_the_api_speak"), FAMILIES.map((f) => ({ label: FAMILY_LABEL(f), value: f })));
  if (family === undefined) return undefined;
  const id = await d.ui.input({ title: t("ui.backends_flow.name_the_endpoint"), prompt: t("ui.backends_flow.a_short_id_you_will_see_in_lists"), validate: (v) => validateEndpointId(v) ?? (taken.has(v.trim()) ? t("ui.backends_flow.an_endpoint_with_that_id_exists") : undefined) });
  if (id === undefined) return undefined;
  const baseUrl = await d.ui.input({ title: t("ui.backends_flow.address_of_the_api"), prompt: t("ui.backends_flow.the_base_address_for_example_https_api_example_com_v1"), validate: validateBaseUrl });
  if (baseUrl === undefined) return undefined;
  const account = await d.ui.input({ title: t("ui.backends_flow.first_account"), prompt: t("ui.backends_flow.a_label_for_the_first_account_a_key_is_asked_next"), value: DEFAULT_ACCOUNT, validate: validateAccountLabel });
  if (account === undefined) return undefined;
  return { id: id.trim(), label: id.trim(), family, baseUrl: baseUrl.trim(), account: account.trim() };
}

export async function addEndpoint(d: BackendsFlowDeps): Promise<void> {
  const s = await endpointsOf(d);
  if (!s) return;
  if (s.endpoints.length >= MAX_ENDPOINTS) { d.ui.warn(t("ui.backends_flow.there_are_too_many_endpoints")); return; }
  const taken = new Set(s.endpoints.map((e) => e.id));
  const provider = await d.ui.choose<ProviderPreset | "custom">(t("ui.backends_flow.add_a_model_endpoint"), t("ui.backends_flow.choose_a_provider_or_enter_an_address"), [
    ...PROVIDER_PRESETS.map((p): Choice<ProviderPreset | "custom"> => ({ label: p.label, description: p.baseUrl, value: p })),
    { label: t("ui.backends_flow.other_provider"), description: t("ui.backends_flow.you_enter_the_protocol_and_the_address"), value: "custom" },
  ]);
  if (provider === undefined) return;
  const chosen = provider === "custom" ? await askCustomEndpoint(d, taken) : presetEndpoint(provider, taken);
  if (chosen === undefined) return;
  const { account, ...rest } = chosen;
  const wire: Endpoint = { ...rest, headers: [], accounts: [{ label: account, maxConcurrent: DEFAULT_CONCURRENCY, hasKey: false, health: { state: "healthy", untilMs: null, reason: "", inFlight: 0 } }], models: [], timeoutMs: DEFAULT_TIMEOUT_MS };
  if (!(await upsert(d, wire, t("ui.backends_flow.the_endpoint_was_not_added")))) return;
  d.ui.info(t("ui.backends_flow.endpoint_added", { endpoint: shown(wire.id, 48) }));
  if (await askKey(d, wire.id, account)) await discoverModels(d, wire.id);
}

export async function removeEndpoint(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.remove_an_endpoint"));
  if (!e) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_endpoint_question", { endpoint: shown(e.id, 48) }), t("ui.backends_flow.its_accounts_models_and_the_keys_saved_in_this_editor_are_removed"), t("ui.backends_flow.remove_endpoint")))) return;
  if ((await call(d, "managed.endpoint.remove", { id: e.id }, t("ui.backends_flow.the_endpoint_was_not_removed"))) === undefined) return;
  try { await d.credentials.dropEndpoint(e); } catch (err) { d.ui.warn(reasonOf(err)); }
  d.ui.info(t("ui.backends_flow.endpoint_removed", { endpoint: shown(e.id, 48) }));
}

/** Tests the endpoint (one request to the provider; nothing is sent to a model). */
export async function testEndpoint(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.test_an_endpoint"));
  if (!e) return;
  let account: string | undefined;
  if (e.accounts.length > 1) {
    account = await d.ui.choose<string>(t("ui.backends_flow.test_with_which_account"), t("ui.backends_flow.choose_an_account"), e.accounts.map((a) => ({ label: shown(a.label, 32), value: a.label })));
    if (account === undefined) return;
  }
  await testWith(d, e, account ?? e.accounts[0]?.label);
}

async function testWith(d: BackendsFlowDeps, e: Endpoint, account: string | undefined): Promise<void> {
  try {
    const r = await d.ui.progress(t("ui.backends_flow.testing_endpoint", { endpoint: shown(e.id, 48) }), async () => {
      const out = parseEndpointTest(await d.gateway("managed.endpoint.test", { endpoint: e.id, ...(account !== undefined ? { account } : {}) }));
      if (!out) throw unreadable(t("ui.backends_flow.a_test_result"));
      return out;
    });
    await d.refresh();
    if (r.ok) d.ui.info(r.modelCount === null ? t("ui.backends_flow.the_endpoint_answered") : t("ui.backends_flow.the_endpoint_answered_and_lists_models", { count: r.modelCount }));
    else d.ui.warn(t("ui.backends_flow.the_endpoint_did_not_answer_well", { detail: [r.errorClass !== "" ? shown(r.errorClass, 40) : "", r.message !== "" ? shown(r.message, 200) : ""].filter(Boolean).join(": ") || t("ui.backends_flow.no_detail") }));
  } catch (err) { d.ui.warn(t("common.failure_detail", { failure: t("ui.backends_flow.the_test_failed"), detail: reasonOf(err) })); }
}

/** Asks the provider which models it serves; the gateway keeps the answer next to the models you entered. */
export async function discoverModels(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.find_models_of_an_endpoint"));
  if (!e) return;
  try {
    const out = await d.ui.progress(t("ui.backends_flow.finding_models", { endpoint: shown(e.id, 48) }), async () => {
      const raw = await d.gateway("managed.endpoint.discover", { endpoint: e.id });
      const found = parseDiscovered(raw);
      if (raw["ok"] === false) return { failed: [raw["errorClass"], raw["message"]].filter((x): x is string => typeof x === "string" && x !== "").map((x) => shown(x, 200)).join(": ") };
      if (!found) throw unreadable(t("ui.backends_flow.a_list_of_models"));
      return { count: found.length };
    });
    await d.refresh();
    if ("failed" in out) d.ui.warn(t("common.failure_detail", { failure: t("ui.backends_flow.the_models_could_not_be_listed"), detail: out.failed || t("ui.backends_flow.no_detail") }));
    else d.ui.info(t("ui.backends_flow.found_models", { count: out.count }));
  } catch (err) { d.ui.warn(t("common.failure_detail", { failure: t("ui.backends_flow.the_models_could_not_be_listed"), detail: reasonOf(err) })); }
}

const capabilityPresets = (): { label: string; caps: EndpointModel["capabilities"] }[] => [
  { label: t("ui.backends_flow.tool_calls"), caps: { tools: true, images: false, thinking: false } },
  { label: t("ui.backends_flow.tool_calls_and_images"), caps: { tools: true, images: true, thinking: false } },
  { label: t("ui.backends_flow.tool_calls_and_thinking"), caps: { tools: true, images: false, thinking: true } },
  { label: t("ui.backends_flow.tool_calls_images_and_thinking"), caps: { tools: true, images: true, thinking: true } },
  { label: t("ui.backends_flow.text_only_no_tool_calls"), caps: { tools: false, images: false, thinking: false } },
];

const optionalNumber = (min: number, max: number) => (v: string): string | undefined => (v.trim() === "" ? undefined : validateWholeNumber(min, max)(v));
const numberOrNull = (v: string): number | null => (v.trim() === "" ? null : Number(v.trim()));

/** Registers a model the provider does not list (or lists wrongly): its id, its context window and what it can do. */
export async function addModel(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.add_a_model_to_an_endpoint"));
  if (!e) return;
  const modelId = await d.ui.input({ title: t("ui.backends_flow.model_id"), prompt: t("ui.backends_flow.the_model_id_exactly_as_the_provider_names_it"), validate: (v) => validateModelId(v) ?? (e.models.some((m) => m.id === v.trim()) ? t("ui.backends_flow.that_model_is_already_listed") : undefined) });
  if (modelId === undefined) return;
  const window = await d.ui.input({ title: t("ui.backends_flow.context_window"), prompt: t("ui.backends_flow.the_context_window_in_tokens_leave_empty_if_unknown"), validate: optionalNumber(1000, 100_000_000) });
  if (window === undefined) return;
  const caps = await d.ui.choose<EndpointModel["capabilities"]>(t("ui.backends_flow.what_can_the_model_do"), t("ui.backends_flow.choose_what_this_model_supports"), capabilityPresets().map((p) => ({ label: p.label, value: p.caps })));
  if (caps === undefined) return;
  const model: EndpointModel = { id: modelId.trim(), source: "manual", contextWindow: numberOrNull(window), maxOutput: null, capabilities: caps };
  if (await upsert(d, { ...e, models: [...e.models, model] }, t("ui.backends_flow.the_model_was_not_added"))) d.ui.info(t("ui.backends_flow.model_added", { model: shown(model.id, 80) }));
}

async function pickModel(d: BackendsFlowDeps, e: Endpoint, title: string): Promise<EndpointModel | undefined> {
  if (e.models.length === 0) { d.ui.info(t("presentation.backends_page.no_model_yet")); return undefined; }
  const picked = await d.ui.choose<string>(title, t("ui.backends_flow.choose_a_model"), e.models.map((m) => ({ label: shown(m.id, 100), description: m.source === "manual" ? t("presentation.backends_page.added_by_you") : m.source === "override" ? t("presentation.backends_page.changed_by_you") : t("presentation.backends_page.found_at_the_provider"), value: m.id })));
  return e.models.find((m) => m.id === picked);
}

async function editModel(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const m = await pickModel(d, e, t("ui.backends_flow.change_what_is_known_about_a_model"));
  if (!m) return;
  const window = await d.ui.input({ title: t("ui.backends_flow.context_window"), prompt: t("ui.backends_flow.the_context_window_in_tokens_leave_empty_if_unknown"), ...(m.contextWindow !== null ? { value: String(m.contextWindow) } : {}), validate: optionalNumber(1000, 100_000_000) });
  if (window === undefined) return;
  const out = await d.ui.input({ title: t("ui.backends_flow.largest_answer"), prompt: t("ui.backends_flow.the_largest_answer_in_tokens_leave_empty_if_unknown"), ...(m.maxOutput !== null ? { value: String(m.maxOutput) } : {}), validate: optionalNumber(1, 100_000_000) });
  if (out === undefined) return;
  const caps = await d.ui.choose<EndpointModel["capabilities"]>(t("ui.backends_flow.what_can_the_model_do"), t("ui.backends_flow.choose_what_this_model_supports"), capabilityPresets().map((p) => ({ label: p.label, value: p.caps })));
  if (caps === undefined) return;
  const next: EndpointModel = { ...m, contextWindow: numberOrNull(window), maxOutput: numberOrNull(out), capabilities: caps };
  if (await upsert(d, { ...e, models: e.models.map((x) => (x.id === m.id ? next : x)) }, t("ui.backends_flow.the_model_was_not_changed"))) d.ui.info(t("ui.backends_flow.model_changed", { model: shown(m.id, 80) }));
}

async function removeModel(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const m = await pickModel(d, e, t("ui.backends_flow.remove_a_model"));
  if (!m) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_model_question", { model: shown(m.id, 80) }), t("ui.backends_flow.a_model_the_provider_lists_comes_back_the_next_time_you_find_models"), t("ui.backends_flow.remove_model")))) return;
  if (await upsert(d, { ...e, models: e.models.filter((x) => x.id !== m.id) }, t("ui.backends_flow.the_model_was_not_removed"))) d.ui.info(t("ui.backends_flow.model_removed", { model: shown(m.id, 80) }));
}

async function setAddress(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const url = await d.ui.input({ title: t("ui.backends_flow.address_of_the_api"), prompt: t("ui.backends_flow.the_base_address_for_example_https_api_example_com_v1"), value: e.baseUrl, validate: validateBaseUrl });
  if (url === undefined || url.trim() === e.baseUrl) return;
  const sendsKeys = e.accounts.some((a) => a.hasKey) || e.headers.some((h) => h.hasSecret);
  if (sendsKeys && !(await d.ui.confirm(t("ui.backends_flow.send_the_keys_to_a_new_address_question"), t("ui.backends_flow.the_keys_and_header_values_of_this_endpoint_are_sent_to_the_new_address", { address: shown(url.trim(), 200) }), t("ui.backends_flow.send_keys_to_the_new_address")))) return;
  if (await upsert(d, { ...e, baseUrl: url.trim() }, t("ui.backends_flow.the_address_was_not_changed"))) d.ui.info(t("ui.backends_flow.the_address_was_changed"));
}

async function setTimeoutOf(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const raw = await d.ui.input({ title: t("presentation.backends_page.timeout"), prompt: t("ui.backends_flow.how_many_seconds_to_wait_for_the_provider"), value: String(Math.round(e.timeoutMs / 1000)), validate: validateWholeNumber(1, 600) });
  if (raw === undefined) return;
  if (await upsert(d, { ...e, timeoutMs: Number(raw.trim()) * 1000 }, t("ui.backends_flow.the_timeout_was_not_changed"))) d.ui.info(t("ui.backends_flow.the_timeout_was_changed"));
}

async function addHeader(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const typed = await d.ui.input({ title: t("ui.backends_flow.header_name"), prompt: t("ui.backends_flow.the_name_of_an_extra_header_sent_with_every_request"), validate: (v) => (e.headers.some((h) => h.name.toLowerCase() === v.trim().toLowerCase()) ? t("ui.backends_flow.that_header_exists") : validateHeaderName(v)) });
  if (typed === undefined) return;
  // The gateway keeps header names in lower case; the secret key is derived from the same spelling.
  const name = typed.trim().toLowerCase();
  const value = await d.ui.input(secretPrompt(t("ui.backends_flow.value_of_header", { name: shown(name, 64) })));
  if (value === undefined) return;
  if (!(await upsert(d, { ...e, headers: [...e.headers, { name, hasSecret: false }] }, t("ui.backends_flow.the_header_was_not_added")))) return;
  try { await d.credentials.setHeaderValue(e.id, name, value); d.ui.info(t("ui.backends_flow.the_header_was_added")); } catch (err) { d.ui.warn(reasonOf(err)); }
  await d.refresh().catch(() => undefined);
}

async function pickHeader(d: BackendsFlowDeps, e: Endpoint, title: string): Promise<string | undefined> {
  if (e.headers.length === 0) { d.ui.info(t("ui.backends_flow.this_endpoint_has_no_extra_headers")); return undefined; }
  return d.ui.choose<string>(title, t("ui.backends_flow.choose_a_header"), e.headers.map((h) => ({ label: shown(h.name, 64), value: h.name })));
}

async function changeHeader(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const name = await pickHeader(d, e, t("ui.backends_flow.change_a_header_value"));
  if (name === undefined) return;
  const value = await d.ui.input(secretPrompt(t("ui.backends_flow.value_of_header", { name: shown(name, 64) })));
  if (value === undefined) return;
  try { await d.credentials.setHeaderValue(e.id, name, value); d.ui.info(t("ui.backends_flow.the_header_value_was_saved")); } catch (err) { d.ui.warn(reasonOf(err)); }
  await d.refresh().catch(() => undefined);
}

async function removeHeader(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const name = await pickHeader(d, e, t("ui.backends_flow.remove_a_header"));
  if (name === undefined) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_header_question", { name: shown(name, 64) }), t("ui.backends_flow.its_value_is_removed_from_this_editor_and_the_gateway"), t("ui.backends_flow.remove_header")))) return;
  try { await d.credentials.removeHeaderValue(e.id, name); } catch (err) { d.ui.warn(reasonOf(err)); return; }
  if (await upsert(d, { ...e, headers: e.headers.filter((h) => h.name !== name) }, t("ui.backends_flow.the_header_was_not_removed"))) d.ui.info(t("ui.backends_flow.the_header_was_removed"));
}

async function setConcurrency(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  if (e.accounts.length === 0) { d.ui.info(t("presentation.backends_page.no_account_yet")); return; }
  const label = e.accounts.length === 1 ? e.accounts[0]?.label : await d.ui.choose<string>(t("ui.backends_flow.change_an_account_s_limit"), t("ui.backends_flow.choose_an_account"), e.accounts.map((a) => ({ label: shown(a.label, 32), description: String(a.maxConcurrent), value: a.label })));
  const account = e.accounts.find((a) => a.label === label);
  if (!account) return;
  const raw = await d.ui.input({ title: t("ui.backends_flow.requests_at_once"), prompt: t("ui.backends_flow.how_many_requests_this_account_may_have_in_flight"), value: String(account.maxConcurrent), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) });
  if (raw === undefined) return;
  if (await upsert(d, { ...e, accounts: e.accounts.map((a) => (a.label === account.label ? { ...a, maxConcurrent: Number(raw.trim()) } : a)) }, t("ui.backends_flow.the_limit_was_not_changed"))) d.ui.info(t("ui.backends_flow.the_limit_was_changed"));
}

type EditAction = "address" | "timeout" | "addHeader" | "changeHeader" | "removeHeader" | "concurrency" | "modelDetails" | "removeModel";

/** The Edit menu of an endpoint: one place for everything that is not a button of its own. */
export async function editEndpoint(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.edit_an_endpoint"));
  if (!e) return;
  const what = await d.ui.choose<EditAction>(t("ui.backends_flow.edit_endpoint", { endpoint: shown(e.id, 48) }), t("ui.backends_flow.what_do_you_want_to_change"), [
    { label: t("presentation.backends_page.address"), value: "address" },
    { label: t("presentation.backends_page.timeout"), value: "timeout" },
    { label: t("ui.backends_flow.add_a_header"), value: "addHeader" },
    { label: t("ui.backends_flow.change_a_header_value"), value: "changeHeader" },
    { label: t("ui.backends_flow.remove_a_header"), value: "removeHeader" },
    { label: t("ui.backends_flow.requests_at_once"), value: "concurrency" },
    { label: t("ui.backends_flow.change_what_is_known_about_a_model"), value: "modelDetails" },
    { label: t("ui.backends_flow.remove_a_model"), value: "removeModel" },
  ]);
  if (what === undefined) return;
  switch (what) {
    case "address": return setAddress(d, e);
    case "timeout": return setTimeoutOf(d, e);
    case "addHeader": return addHeader(d, e);
    case "changeHeader": return changeHeader(d, e);
    case "removeHeader": return removeHeader(d, e);
    case "concurrency": return setConcurrency(d, e);
    case "modelDetails": return editModel(d, e);
    case "removeModel": return removeModel(d, e);
  }
}

// ------------------------------------------------------------------------------------------------ accounts

export async function addAccount(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.add_an_account_to_an_endpoint"));
  if (!e) return;
  const label = await d.ui.input({ title: t("ui.backends_flow.account_label"), prompt: t("ui.backends_flow.a_label_for_the_account_a_key_is_asked_next"), validate: (v) => validateAccountLabel(v) ?? (e.accounts.some((a) => a.label === v.trim()) ? t("ui.backends_flow.that_account_exists") : undefined) });
  if (label === undefined) return;
  const limit = await d.ui.input({ title: t("ui.backends_flow.requests_at_once"), prompt: t("ui.backends_flow.how_many_requests_this_account_may_have_in_flight"), value: String(DEFAULT_CONCURRENCY), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) });
  if (limit === undefined) return;
  const account = { label: label.trim(), maxConcurrent: Number(limit.trim()), hasKey: false, health: { state: "healthy" as const, untilMs: null, reason: "", inFlight: 0 } };
  if (!(await upsert(d, { ...e, accounts: [...e.accounts, account] }, t("ui.backends_flow.the_account_was_not_added")))) return;
  await askKey(d, e.id, account.label);
}

async function accountOf(d: BackendsFlowDeps, target: string | undefined, title: string): Promise<{ endpoint: Endpoint; label: string; hasKey: boolean } | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  if (target !== undefined) {
    const p = splitTarget(target);
    const endpoint = p && s.endpoints.find((x) => x.id === p[0]);
    const account = endpoint && p ? endpoint.accounts.find((a) => a.label === p[1]) : undefined;
    if (!endpoint || !account) { d.ui.warn(t("ui.backends_flow.that_account_no_longer_exists")); return undefined; }
    return { endpoint, label: account.label, hasKey: account.hasKey };
  }
  const all = s.endpoints.flatMap((e) => e.accounts.map((a) => ({ endpoint: e, label: a.label, hasKey: a.hasKey })));
  if (all.length === 0) { d.ui.info(t("presentation.backends_page.no_account_yet")); return undefined; }
  const picked = await d.ui.choose<number>(title, t("ui.backends_flow.choose_an_account"), all.map((a, i) => ({ label: `${shown(a.endpoint.id, 48)} / ${shown(a.label, 32)}`, value: i })));
  return picked === undefined ? undefined : all[picked];
}

export async function setAccountKey(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.backends_flow.set_the_key_of_an_account"));
  if (a) await askKey(d, a.endpoint.id, a.label);
}

export async function removeAccountKey(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.backends_flow.remove_the_key_of_an_account"));
  if (!a) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_key_of_account_question", { account: shown(a.label, 32) }), t("ui.backends_flow.the_key_is_removed_from_this_editor_and_the_gateway_the_account_cannot_be_used_until_you_add_a_key"), t("ui.backends_flow.remove_key")))) return;
  try { await d.credentials.removeKey(a.endpoint.id, a.label); } catch (err) { d.ui.warn(reasonOf(err)); await d.refresh().catch(() => undefined); return; }
  await d.refresh();
  d.ui.info(t("ui.backends_flow.the_key_was_removed"));
}

export async function removeAccount(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.backends_flow.remove_an_account"));
  if (!a) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_account_question", { account: shown(a.label, 32) }), t("ui.backends_flow.the_account_and_its_key_are_removed"), t("ui.backends_flow.remove_account")))) return;
  if (a.hasKey || d.state().endpointSecrets?.saved.includes(keyOfAccount(a.endpoint.id, a.label)) === true) {
    try { await d.credentials.removeKey(a.endpoint.id, a.label); } catch (err) { d.ui.warn(reasonOf(err)); return; }
  }
  if (await upsert(d, { ...a.endpoint, accounts: a.endpoint.accounts.filter((x) => x.label !== a.label) }, t("ui.backends_flow.the_account_was_not_removed"))) d.ui.info(t("ui.backends_flow.the_account_was_removed"));
}

// ------------------------------------------------------------------------------------------------ default models per kind of work

const refLabel = (r: ModelRef): string => `${shown(r.endpoint, 48)} / ${shown(r.model, 80)}${r.effort !== null ? ` (${shown(r.effort, 32)})` : ""}`;
type RoutePick = { kind: "model"; ref: ModelRef } | { kind: "done" } | { kind: "clear" };

/** Sets the ordered models of one kind of work: the first that can run is used, the next one after a failure. */
export async function setWorkloadModels(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const s = await endpointsOf(d);
  if (!s) return;
  const workload = (WORKLOADS as readonly string[]).includes(target ?? "") ? (target as Workload) : await d.ui.choose<Workload>(t("ui.backends_flow.default_models_for_a_kind_of_work"), t("ui.backends_flow.choose_the_kind_of_work"), WORKLOADS.map((w) => ({ label: WORKLOAD_LABEL(w), value: w })));
  if (workload === undefined) return;
  const available: ModelRef[] = s.endpoints.flatMap((e) => e.models.map((m): ModelRef => ({ endpoint: e.id, model: m.id, effort: null })));
  if (available.length === 0) { d.ui.info(t("ui.backends_flow.add_or_find_a_model_first")); return; }
  const chosen: ModelRef[] = [];
  for (let i = 0; i < MAX_WORKLOAD_MODELS; i += 1) {
    const rest = available.filter((a) => !chosen.some((c) => c.endpoint === a.endpoint && c.model === a.model));
    const pick = await d.ui.choose<RoutePick>(t("ui.backends_flow.models_for_work", { work: WORKLOAD_LABEL(workload) }), chosen.length === 0 ? t("ui.backends_flow.choose_the_first_model_to_try") : t("ui.backends_flow.chosen_models", { models: chosen.map(refLabel).join(" → ") }), [
      ...(chosen.length > 0 ? [{ label: t("ui.backends_flow.done"), value: { kind: "done" } as RoutePick }] : [{ label: t("ui.backends_flow.let_the_gateway_choose"), value: { kind: "clear" } as RoutePick }]),
      ...rest.map((r) => ({ label: refLabel(r), value: { kind: "model", ref: r } as RoutePick })),
    ]);
    if (pick === undefined) return;
    if (pick.kind === "done") break;
    if (pick.kind === "clear") { chosen.length = 0; break; }
    const thinks = s.endpoints.find((e) => e.id === pick.ref.endpoint)?.models.find((m) => m.id === pick.ref.model)?.capabilities.thinking === true;
    let effort: string | null = null;
    if (thinks) {
      const typed = await d.ui.input({ title: t("ui.backends_flow.effort"), prompt: t("ui.backends_flow.the_reasoning_effort_as_the_provider_names_it_leave_empty_for_its_default"), validate: (v) => (v.trim().length <= 32 && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32) ? undefined : t("ui.backends_flow.use_a_short_word")) });
      if (typed === undefined) return;
      effort = typed.trim() === "" ? null : typed.trim();
    }
    chosen.push({ ...pick.ref, effort });
    if (rest.length <= 1) break;
  }
  const workloads: Record<string, unknown> = {};
  for (const w of WORKLOADS) workloads[w] = (w === workload ? chosen : s.workloads[w]).map((r) => ({ endpoint: r.endpoint, model: r.model, ...(r.effort !== null ? { effort: r.effort } : {}) }));
  if ((await call(d, "managed.routing.set", { workloads, ...(s.defaultEffort !== null ? { defaultEffort: s.defaultEffort } : {}) }, t("ui.backends_flow.the_default_models_were_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.the_default_models_were_changed"));
}

/** Sets the effort used when a model has no effort of its own. Empty means the provider's default. */
export async function setDefaultEffort(d: BackendsFlowDeps): Promise<void> {
  const s = await endpointsOf(d);
  if (!s) return;
  const raw = await d.ui.input({ title: t("ui.backends_flow.default_effort"), prompt: t("ui.backends_flow.the_reasoning_effort_as_the_provider_names_it_leave_empty_for_its_default"), ...(s.defaultEffort !== null ? { value: s.defaultEffort } : {}), validate: (v) => (v.trim().length <= 32 && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32) ? undefined : t("ui.backends_flow.use_a_short_word")) });
  if (raw === undefined) return;
  const workloads: Record<string, unknown> = {};
  for (const w of WORKLOADS) workloads[w] = s.workloads[w].map((r) => ({ endpoint: r.endpoint, model: r.model, ...(r.effort !== null ? { effort: r.effort } : {}) }));
  await call(d, "managed.routing.set", { workloads, defaultEffort: raw.trim() === "" ? null : raw.trim() }, t("ui.backends_flow.the_default_effort_was_not_changed"));
}
