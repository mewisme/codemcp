// What happens when the person changes the agent backends, the order they are tried in, the model endpoints, their accounts and
// models, or the default models of a kind of work. Free of `vscode` so the rules are testable. Every question goes through the
// dialog helpers (the Control Center page when the page asked, otherwise the editor's own), the gateway is called only after an
// explicit answer, removing anything asks first with a destructive button, and a secret is typed in a hidden field and travels
// only through `EndpointCredentials` (never through this file's gateway calls, state, settings or messages). A text from the
// gateway is neutralised before it is put in a message.
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { endpointKey, withResource } from "./resource-lock.js";
import type { FieldsRequest } from "./page-dialogs.js";
import {
  BUDGET_KEYS, BUDGET_LABEL, MAX_ACCOUNT_REQUESTS, FANOUT_LABEL, FANOUT_MODES, MAX_PATH_DENY, WORKLOADS, parseDiscovered, parseEndpointTest,
  termsFor, validateConnectorName, validateAccountLabel, validateHeaderName, validatePathPattern, validateSecret, validateWholeNumber,
  EFFORT_CEILINGS, MODEL_TIERS,
  type BackendInfo, type Budget, type BudgetKey, type Endpoint, type EndpointAccount, type EndpointModel, type EndpointsState, type Family,
} from "./backends.js";
import { destinationOf, type EndpointCredentials } from "./endpoint-credentials.js";
import { askKey, connectAccount, keyTitle } from "./profile-flow.js";
import { MAX_AGENTS_LIMIT } from "./managed.js";
import type { UiState } from "./models.js";
import type { EditorKind, EditorTarget } from "./editors/protocol.js";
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
  /** Several ordinary (never secret) fields of one question; the values in the order asked. */
  fields(opts: FieldsRequest): Promise<string[] | undefined>;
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
  credentials: Pick<EndpointCredentials, "storeKey" | "deliverKey" | "setHeaderValue" | "removeKey" | "dropEndpoint" | "retryCleanup">;
  /** Opens the form editor tab of a multi-field flow. */
  openEditor(kind: EditorKind, target: EditorTarget): Promise<void>;
}

const backendLabel = (b: BackendInfo): string => providerName(b.id);
export const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : t("ui.managed_flow.the_request_failed"), 240);
const DEFAULT_CONCURRENCY = 4;

/** Sends one gateway request; a refusal is shown as what the gateway said and nothing changes. Returns the answer, or `undefined` after a refusal. */
export async function call(d: BackendsFlowDeps, method: string, payload: Record<string, unknown>, failure: string, refused?: (e: unknown) => void): Promise<Record<string, unknown> | undefined> {
  try {
    const out = await d.gateway(method, payload);
    await d.refresh();
    return out;
  } catch (e) {
    refused?.(e);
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

export async function endpointsOf(d: BackendsFlowDeps): Promise<EndpointsState | undefined> {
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
    label: String(i + 1), selected: i + 1 === b.config.maxAgents, description: i + 1 === b.config.maxAgents ? t("ui.browser_settings.current") : "", detail: i === 0 ? t("ui.managed_flow.one_at_a_time") : t("ui.managed_flow.up_to_chat_tabs_at_once", { value: i + 1 }), value: i + 1,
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
  const picked = await d.ui.choose<number>(t("ui.backends_flow.backend_model_ceiling", { backend: backendLabel(b) }), t("ui.backends_flow.choose_the_most_capable_model_a_spawn_may_pick"), MODEL_TIERS.map((n): Choice<number> => ({ label: String(n), selected: n === current, description: n === current ? t("ui.browser_settings.current") : "", detail: detail[n], value: n })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(t("ui.managed_flow.that_is_already_the_limit")); return; }
  if ((await call(d, "managed.configure", { backend: b.id, patch: { maxModelTier: picked } }, t("ui.managed_flow.the_limit_was_not_changed"))) !== undefined) d.ui.info(t("ui.backends_flow.backend_model_ceiling_is", { backend: shown(b.id, 64), value: picked }));
}

/** The highest reasoning effort a spawn on a browser backend may pick. */
export async function setEffortCeiling(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const b = await webBackend(d, id, t("ui.backends_flow.set_the_effort_ceiling_of_a_backend"));
  if (!b) return;
  const current = b.config.maxEffort === "" ? "high" : b.config.maxEffort;
  const picked = await d.ui.choose<string>(t("ui.backends_flow.backend_effort_ceiling", { backend: backendLabel(b) }), t("ui.backends_flow.choose_the_highest_effort_a_spawn_may_pick"), EFFORT_CEILINGS.map((e): Choice<string> => ({ label: e, selected: e === current, description: e === current ? t("ui.browser_settings.current") : "", detail: e === "high" ? t("ui.backends_flow.effort_default") : "", value: e })));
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
  const picked = await d.ui.choose<string[]>(t("ui.backends_flow.scope_limit_of_backend", { backend: shown(b.id, 64) }), t("ui.backends_flow.the_most_an_agent_on_this_backend_may_be_given"), CEILINGS.map((c) => ({ label: ceilingText(c), selected: c.join(" · ") === b.scopeCeiling.join(" · "), description: c.join(" · ") === b.scopeCeiling.join(" · ") ? t("ui.backends_flow.current") : "", value: c })));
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
  const mode = await d.ui.choose<string>(t("ui.backends_flow.helper_agents"), t("ui.backends_flow.whether_an_agent_may_start_helper_agents"), FANOUT_MODES.map((m) => ({ label: FANOUT_LABEL(m), selected: m === core?.fanoutMode, description: m === core?.fanoutMode ? t("ui.backends_flow.current") : "", value: m })));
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
  ...(m.contextWindow !== null ? { contextWindow: m.contextWindow } : {}),
  ...(m.maxOutput !== null ? { maxOutput: m.maxOutput } : {}),
  capabilities: {
    ...(m.capabilities.tools !== null ? { tools: m.capabilities.tools } : {}), ...(m.capabilities.images !== null ? { images: m.capabilities.images } : {}), ...(m.capabilities.thinking !== null ? { thinking: m.capabilities.thinking } : {}),
    // Only levels the owner entered: what the provider said is the gateway's to keep.
    ...(m.effort.from === "override" ? { effortLevels: m.effort.levels } : {}),
  },
});
/** An endpoint definition on the wire. */
export interface WireEndpoint {
  id: string; label: string; family: Family; baseUrl: string; timeoutMs: number; anthropicVersion?: string;
  headers: { name: string }[];
  accounts: { label: string; maxConcurrent: number }[];
  models: Record<string, unknown>[];
}
/** The non-secret fields of an endpoint, as `managed.endpoint.upsert` takes them. Header NAMES only; no value exists here. */
export const wireEndpoint = (e: Endpoint): WireEndpoint => ({
  id: e.id, label: e.label, family: e.family, baseUrl: e.baseUrl, timeoutMs: e.timeoutMs,
  ...(e.anthropicVersion !== "" ? { anthropicVersion: e.anthropicVersion } : {}),
  headers: e.headers.map((h) => ({ name: h.name })),
  accounts: e.accounts.map((a) => ({ label: a.label, maxConcurrent: a.maxConcurrent })),
  // Only what you entered or changed: the models the provider lists are the gateway's own to keep.
  models: e.models.filter((m) => m.source !== "discovered").map(wireModel),
});

/** What writing needs; `gateway` may answer anything, the endpoint list is read again afterwards. */
export interface EndpointWriteDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<unknown>;
  state(): UiState;
  refresh(): Promise<void>;
}

/** `gone`: the endpoint was removed meanwhile (it is never made again). `conflict`: it was changed meanwhile; nothing was written. */
export type WriteOutcome = "saved" | "gone" | "conflict";

/** The endpoint as it is now, or `undefined` when it no longer exists. Throws when the list cannot be read. */
export async function freshEndpoint(d: Pick<EndpointWriteDeps, "state" | "refresh">, id: string): Promise<Endpoint | undefined> {
  await d.refresh();
  const known = d.state().endpoints;
  if (!known) throw new Error(t("ui.backends_flow.the_gateway_has_not_reported_the_model_endpoints"));
  return known.endpoints.find((e) => e.id === id);
}

/** Writes over the definition `read`, which the gateway refuses when it is not the stored one. Call inside the endpoint's turn. */
export async function putEndpoint(d: EndpointWriteDeps, read: Endpoint, next: WireEndpoint): Promise<WriteOutcome> {
  try {
    await d.gateway("managed.endpoint.upsert", { endpoint: next, create: false, expectedRevision: read.revision });
  } catch (e) {
    await d.refresh().catch(() => undefined);
    if (d.state().endpoints?.endpoints.some((x) => x.id === read.id) === false) return "gone";
    if (e instanceof ProtocolError && e.code === "Conflict") return "conflict";
    throw e;
  }
  await d.refresh().catch(() => undefined);
  return "saved";
}

/** Why a write was refused, after what did not happen. */
export const refusedText = (outcome: Exclude<WriteOutcome, "saved">, failure: string): string =>
  outcome === "gone" ? t("ui.backends_flow.that_endpoint_no_longer_exists") : t("common.failure_detail", { failure, detail: t("ui.backends_flow.changed_elsewhere") });

/** A removal whose answer never came may still have been made: true when the endpoint no longer has what the write dropped. */
function removalTook(d: EndpointWriteDeps, error: unknown, read: Endpoint, next: Endpoint): boolean {
  if (error instanceof ProtocolError && error.code === "InvalidRequest") return false;
  const now = d.state().endpoints?.endpoints.find((e) => e.id === read.id);
  if (!now) return false;
  const accounts = read.accounts.filter((a) => !next.accounts.some((x) => x.label === a.label));
  const headers = read.headers.filter((h) => !next.headers.some((x) => x.name === h.name));
  return accounts.length + headers.length > 0
    && !accounts.some((a) => now.accounts.some((x) => x.label === a.label))
    && !headers.some((h) => now.headers.some((x) => x.name === h.name));
}

/**
 * One change of one endpoint: takes its turn, reads it again and applies `change` to what is stored now. `change` answers
 * `undefined` when what it would change was changed meanwhile. `after` runs in the same turn, on the definition that was read.
 * Says what went wrong and returns false when nothing was written.
 */
export function changeEndpoint(
  d: BackendsFlowDeps, id: string, failure: string,
  change: (fresh: Endpoint) => Endpoint | undefined | Promise<Endpoint | undefined>,
  after?: (read: Endpoint) => Promise<void>,
): Promise<boolean> {
  return withResource(endpointKey(id), async () => {
    try {
      const fresh = await freshEndpoint(d, id);
      const next = fresh === undefined ? undefined : await change(fresh);
      const outcome = fresh === undefined ? "gone" : next === undefined ? "conflict" : await putEndpoint(d, fresh, wireEndpoint(next)).catch((e: unknown) => {
        if (!removalTook(d, e, fresh, next)) throw e;
        return "saved" as const;
      });
      if (outcome !== "saved") { d.ui.warn(refusedText(outcome, failure)); return false; }
      await after?.(fresh!);
      return true;
    } catch (e) {
      d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
      await d.refresh().catch(() => undefined);
      return false;
    }
  });
}

export async function pickEndpoint(d: BackendsFlowDeps, id: string | undefined, title: string): Promise<Endpoint | undefined> {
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

/** Registers a model the provider does not list (or lists wrongly): its facts are typed in the model editor. */
export async function addModel(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.add_a_model_to_an_endpoint"));
  if (e) await d.openEditor("model", { scope: e.id });
}

async function pickModel(d: BackendsFlowDeps, e: Endpoint, title: string): Promise<EndpointModel | undefined> {
  if (e.models.length === 0) { d.ui.info(t("presentation.backends_page.no_model_yet")); return undefined; }
  const picked = await d.ui.choose<string>(title, t("ui.backends_flow.choose_a_model"), e.models.map((m) => ({ label: shown(m.id, 100), description: m.source === "manual" ? t("presentation.backends_page.added_by_you") : m.source === "override" ? t("presentation.backends_page.changed_by_you") : t("presentation.backends_page.found_at_the_provider"), value: m.id })));
  return e.models.find((m) => m.id === picked);
}

/** The model a button names (`endpoint:model`), else the one picked from the lists. */
async function modelOf(d: BackendsFlowDeps, target: string | undefined, title: string): Promise<{ endpoint: Endpoint; model: EndpointModel } | undefined> {
  const named = target === undefined ? undefined : splitTarget(target);
  const endpoint = await pickEndpoint(d, named?.[0], title);
  if (!endpoint) return undefined;
  if (!named) {
    const picked = await pickModel(d, endpoint, title);
    return picked ? { endpoint, model: picked } : undefined;
  }
  const model = endpoint.models.find((m) => m.id === named[1]);
  if (!model) { d.ui.warn(t("ui.model_editor.that_model_no_longer_exists")); return undefined; }
  return { endpoint, model };
}

export async function editModel(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const hit = await modelOf(d, target, t("ui.backends_flow.change_what_is_known_about_a_model"));
  if (hit) await d.openEditor("model", { scope: hit.endpoint.id, id: hit.model.id });
}

export async function removeModel(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const hit = await modelOf(d, target, t("ui.backends_flow.remove_a_model"));
  if (!hit) return;
  const { endpoint: e, model: m } = hit;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_model_question", { model: shown(m.id, 80) }), t("ui.backends_flow.a_model_the_provider_lists_comes_back_the_next_time_you_find_models"), t("ui.backends_flow.remove_model")))) return;
  if (await changeEndpoint(d, e.id, t("ui.backends_flow.the_model_was_not_removed"), (fresh) => ({ ...fresh, models: fresh.models.filter((x) => x.id !== m.id) }))) d.ui.info(t("ui.backends_flow.model_removed", { model: shown(m.id, 80) }));
}

async function addHeader(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const typed = await d.ui.input({ title: t("ui.backends_flow.header_name"), prompt: t("ui.backends_flow.the_name_of_an_extra_header_sent_with_every_request"), validate: (v) => (e.headers.some((h) => h.name.toLowerCase() === v.trim().toLowerCase()) ? t("ui.backends_flow.that_header_exists") : validateHeaderName(v)) });
  if (typed === undefined) return;
  // The gateway keeps header names in lower case; the secret key is derived from the same spelling.
  const name = typed.trim().toLowerCase();
  const value = await d.ui.input(secretPrompt(t("ui.backends_flow.value_of_header", { name: shown(name, 64) })));
  if (value === undefined) return;
  const failure = t("ui.backends_flow.the_header_was_not_added");
  await changeEndpoint(d, e.id, failure,
    (fresh) => (fresh.headers.some((h) => h.name === name) ? undefined : { ...fresh, headers: [...fresh.headers, { name, hasSecret: false }] }),
    async () => {
      try {
        // Bound to the address the value was typed for; the gateway refuses it when the profile is elsewhere by now.
        await d.credentials.setHeaderValue(e.id, name, value, destinationOf(e));
      } catch (err) {
        // Takes back only the header just added.
        if (await takeBack(d, e.id, (now) => ({ ...now, headers: now.headers.filter((h) => h.name !== name) }), t("ui.backends_flow.the_header_was_not_removed"))) {
          await d.credentials.dropEndpoint({ id: e.id, accounts: [], headers: [{ name }] });
          d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(err) }));
        } else d.ui.warn(t("common.failure_detail", { failure: t("ui.backends_flow.the_header_was_added_without_a_value"), detail: reasonOf(err) }));
        return;
      }
      d.ui.info(t("ui.backends_flow.the_header_was_added"));
      await d.refresh().catch(() => undefined);
    });
}

/** Takes back what a change just added, in the turn that added it. False (after saying why) when it is still stored. */
async function takeBack(d: BackendsFlowDeps, id: string, without: (now: Endpoint) => Endpoint, failure: string): Promise<boolean> {
  try {
    const now = await freshEndpoint(d, id);
    if (!now) return true;
    const outcome = await putEndpoint(d, now, wireEndpoint(without(now)));
    if (outcome !== "conflict") return true;
    d.ui.warn(refusedText(outcome, failure));
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
  }
  return false;
}

/** Stores and sends a header value in the endpoint's turn, for a header that still exists. */
async function storeHeader(d: BackendsFlowDeps, e: Endpoint, name: string, value: string): Promise<void> {
  await withResource(endpointKey(e.id), async () => {
    try {
      const fresh = await freshEndpoint(d, e.id);
      if (!fresh?.headers.some((h) => h.name === name)) { d.ui.warn(refusedText(fresh ? "conflict" : "gone", t("ui.backends_flow.the_header_was_not_added"))); return; }
      await d.credentials.setHeaderValue(e.id, name, value, destinationOf(e));
      d.ui.info(t("ui.backends_flow.the_header_value_was_saved"));
    } catch (err) { d.ui.warn(reasonOf(err)); }
    await d.refresh().catch(() => undefined);
  });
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
  await storeHeader(d, e, name, value);
}

async function removeHeader(d: BackendsFlowDeps, e: Endpoint): Promise<void> {
  const name = await pickHeader(d, e, t("ui.backends_flow.remove_a_header"));
  if (name === undefined) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_header_question", { name: shown(name, 64) }), t("ui.backends_flow.its_value_is_removed_from_this_editor_and_the_gateway"), t("ui.backends_flow.remove_header")))) return;
  // The secret is erased here only after the gateway took the change (and dropped its own copy): a refused write loses nothing.
  if (await changeEndpoint(d, e.id, t("ui.backends_flow.the_header_was_not_removed"),
    (fresh) => ({ ...fresh, headers: fresh.headers.filter((h) => h.name !== name) }),
    () => eraseStored(d, { id: e.id, accounts: [], headers: [{ name }] }),
  )) d.ui.info(t("ui.backends_flow.the_header_was_removed"));
}

/** Adds, changes or removes an extra header of a profile; a value is typed in a hidden field. */
export async function manageHeaders(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.edit_an_endpoint"));
  if (!e) return;
  const what = await d.ui.choose<"add" | "change" | "remove">(t("ui.backends_flow.headers_of_endpoint", { endpoint: shown(e.id, 48) }), t("ui.backends_flow.what_do_you_want_to_change"), [
    { label: t("ui.backends_flow.add_a_header"), value: "add" },
    ...(e.headers.length === 0 ? [] : [{ label: t("ui.backends_flow.change_a_header_value"), value: "change" as const }, { label: t("ui.backends_flow.remove_a_header"), value: "remove" as const }]),
  ]);
  if (what === "add") await addHeader(d, e);
  else if (what === "change") await changeHeader(d, e);
  else if (what === "remove") await removeHeader(d, e);
}

export async function setAccountLimit(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.backends_flow.change_an_account_s_limit"));
  if (!a) return;
  const current = a.endpoint.accounts.find((x) => x.label === a.label)!.maxConcurrent;
  const raw = await d.ui.input({ title: t("ui.backends_flow.requests_at_once"), prompt: t("ui.backends_flow.how_many_requests_this_account_may_have_in_flight"), value: String(current), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) });
  if (raw === undefined) return;
  if (await changeEndpoint(d, a.endpoint.id, t("ui.backends_flow.the_limit_was_not_changed"), (fresh) => (
    // The limit the person saw must still be the stored one.
    fresh.accounts.some((x) => x.label === a.label && x.maxConcurrent === current)
      ? { ...fresh, accounts: fresh.accounts.map((x) => (x.label === a.label ? { ...x, maxConcurrent: Number(raw.trim()) } : x)) }
      : undefined
  ))) d.ui.info(t("ui.backends_flow.the_limit_was_changed"));
}

// ------------------------------------------------------------------------------------------------ accounts

export async function addAccount(d: BackendsFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.backends_flow.add_an_account_to_an_endpoint"));
  if (!e) return;
  const answers = await d.ui.fields({
    title: t("ui.backends_flow.add_an_account_to_an_endpoint"),
    prompt: t("ui.backends_flow.a_label_for_the_account_a_key_is_asked_next"),
    fields: [
      { label: t("ui.backends_flow.account_label"), value: "", validate: (v) => validateAccountLabel(v) ?? (e.accounts.some((a) => a.label === v.trim()) ? t("ui.backends_flow.that_account_exists") : undefined) },
      { label: t("ui.backends_flow.requests_at_once"), value: String(DEFAULT_CONCURRENCY), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) },
    ],
  });
  if (answers === undefined) return;
  const [label, limit] = answers as [string, string];
  const account: EndpointAccount = { label: label.trim(), maxConcurrent: Number(limit.trim()), hasKey: false, health: { state: "healthy", untilMs: null, reason: "", inFlight: 0 }, discovery: { state: "never", fetchedAtMs: null, expiresAtMs: null, refreshing: false, errorClass: "", message: "", modelCount: null } };
  // The key is asked before anything is written, so dismissing it leaves no empty account behind.
  const key = await d.ui.input(secretPrompt(keyTitle(e.id, account.label)));
  if (key === undefined) return;
  let stored = false;
  await changeEndpoint(d, e.id, t("ui.backends_flow.the_account_was_not_added"),
    (fresh) => (fresh.accounts.some((a) => a.label === account.label) ? undefined : { ...fresh, accounts: [...fresh.accounts, account] }),
    async () => {
      try {
        await d.credentials.storeKey(e.id, account.label, key, destinationOf(e));
        stored = true;
      } catch (err) {
        d.ui.warn(reasonOf(err));
        // Takes back only the account just added.
        await takeBack(d, e.id, (now) => ({ ...now, accounts: now.accounts.filter((a) => a.label !== account.label) }), t("ui.backends_flow.the_account_was_not_removed"));
      }
    });
  if (stored) await connectAccount(d, e.id, account.label);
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
  await withResource(endpointKey(a.endpoint.id), async () => {
    try { await d.credentials.removeKey(a.endpoint.id, a.label); } catch (err) { d.ui.warn(reasonOf(err)); await d.refresh().catch(() => undefined); return; }
    await d.refresh();
    d.ui.info(t("ui.backends_flow.the_key_was_removed"));
  });
}

export async function removeAccount(d: BackendsFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.backends_flow.remove_an_account"));
  if (!a) return;
  if (!(await d.ui.confirm(t("ui.backends_flow.remove_the_account_question", { account: shown(a.label, 32) }), t("ui.backends_flow.the_account_and_its_key_are_removed"), t("ui.backends_flow.remove_account")))) return;
  if (await changeEndpoint(d, a.endpoint.id, t("ui.backends_flow.the_account_was_not_removed"),
    (fresh) => ({ ...fresh, accounts: fresh.accounts.filter((x) => x.label !== a.label) }),
    () => eraseStored(d, { id: a.endpoint.id, accounts: [{ label: a.label }], headers: [] }),
  )) d.ui.info(t("ui.backends_flow.the_account_was_removed"));
}

/** Deletes this editor's copies of what a write just removed; those that cannot be deleted are kept for a retry and reported. */
async function eraseStored(d: BackendsFlowDeps, what: Parameters<EndpointCredentials["dropEndpoint"]>[0]): Promise<void> {
  const left = await d.credentials.dropEndpoint(what);
  if (left > 0) d.ui.warn(t("ui.profile_flow.removed_but_secrets_remain", { count: left }));
}

// ------------------------------------------------------------------------------------------------ what applies to every kind of work

/** Sets the effort used when a model has no effort of its own. Empty means the provider's default. */
export async function setDefaultEffort(d: BackendsFlowDeps): Promise<void> {
  const s = await endpointsOf(d);
  if (!s) return;
  const raw = await d.ui.input({ title: t("ui.backends_flow.default_effort"), prompt: t("ui.backends_flow.the_reasoning_effort_as_the_provider_names_it_leave_empty_for_its_default"), ...(s.defaultEffort !== null ? { value: s.defaultEffort } : {}), validate: (v) => (v.trim().length <= 32 && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32) ? undefined : t("ui.backends_flow.use_a_short_word")) });
  if (raw === undefined) return;
  const workloads: Record<string, unknown> = {};
  for (const w of WORKLOADS) workloads[w] = s.workloads[w].map((r) => ({ endpoint: r.endpoint, model: r.model, ...(r.effort !== null ? { effort: r.effort } : {}) }));
  // The whole policy is written, so the gateway refuses it when the routing changed while the question was open.
  await call(d, "managed.routing.set", { workloads, defaultEffort: raw.trim() === "" ? null : raw.trim(), revision: s.routing.revision }, t("ui.backends_flow.the_default_effort_was_not_changed"));
}
