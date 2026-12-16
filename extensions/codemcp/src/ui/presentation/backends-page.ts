// What the Agent backends page says, as plain data derived from the gateway's `managed.status` (backends and routing) and
// `managed.endpoint.list` (model endpoints). The page shows every backend, the order they are tried in, the model endpoints with
// their accounts and models, and the default model per workload. Nothing is "Ready" unless the gateway said ready; no API key or
// header value exists in any block (only "saved" / "sent"), and every text that came from the gateway is neutralised plain text.
import { t } from "../../i18n.js";
import { browserLabel, FAMILY_LABEL, FANOUT_LABEL, BUDGET_KEYS, BUDGET_LABEL, WORKLOADS, WORKLOAD_LABEL, claimGuardExplainer, modelsNote, routingExplainer, scopeWords, secretNote, spilloverExplainer, type BackendInfo, type Endpoint, type EndpointAccount, type EndpointModel, type EndpointsState, type ModelRef } from "../backends.js";
import { keyOfAccount, keyOfHeader } from "../endpoint-credentials.js";
import { codedText } from "../wire-text.js";
import type { AccountRow, UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, GridRow, Item, ItemSection, Tone } from "./blocks.js";
import { agoBare, modeWord, plain } from "./copy.js";
import { accountSummaries } from "./selectors.js";

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const count = (n: number): string => n.toLocaleString("en-US");

/** The backends in the order they are tried: the owner's order first, then the ones that are not in it. */
export function orderedBackends(backends: readonly BackendInfo[], order: readonly string[]): { inOrder: BackendInfo[]; outside: BackendInfo[] } {
  const byId = new Map(backends.map((b) => [b.id, b]));
  const inOrder = order.flatMap((id) => { const b = byId.get(id); return b ? [b] : []; });
  const listed = new Set(inOrder.map((b) => b.id));
  return { inOrder, outside: backends.filter((b) => !listed.has(b.id)) };
}

export function backendBadge(b: BackendInfo): Badge {
  if (!b.enabled) return badge(t("presentation.backends_page.not_enabled"), "neutral", "circle-outline");
  if (!b.ready) return badge(t("presentation.backends_page.not_ready"), "warn", "warning");
  return badge(t("common.ready"), "ok", "pass-filled");
}

const kindWord = (b: BackendInfo): string => (b.kind === "web" ? t("presentation.backends_page.browser_chat") : t("presentation.backends_page.model_api"));

/** The first failing readiness item of a backend in words (an item the gateway did not report cannot be shown). */
const firstFailure = (b: BackendInfo): string | undefined => {
  const f = b.readiness.find((r) => !r.ok);
  return f === undefined ? undefined : `${plain(f.id, 40)}${codedText(f) !== "" ? `: ${plain(codedText(f), 240)}` : ""}`;
};

/** The sign-in account of a web backend, as the part of its card that carries Sign in, Done, Check, Disconnect and Forget (and, where a chat task can run on it, the privacy mode it was verified in). */
function accountSection(b: BackendInfo, st: UiState): ItemSection | undefined {
  if (b.kind !== "web") return undefined;
  const s = accountSummaries(st).find((x) => x.id === `account.${b.id}`);
  if (s === undefined) return undefined;
  const row: AccountRow | undefined = st.accounts?.find((r) => r.id === b.id);
  const known = row !== undefined && row.status !== "not_connected";
  const mode = row?.chat === true && row.privacyMode ? (modeWord(row.privacyMode) ?? plain(row.privacyMode, 40)) : undefined;
  const extra: Button[] = known ? [
    { label: t("common.disconnect"), icon: "debug-disconnect", action: "account.disconnect", target: b.id },
    { label: t("presentation.pages.forget_sign_in_data"), icon: "trash", action: "account.forget", target: b.id, danger: true },
  ] : [];
  return {
    title: t("presentation.backends_page.account"),
    status: { label: s.status, tone: s.tone, icon: s.icon },
    ...(s.detail !== undefined ? { text: s.detail } : {}),
    ...(mode !== undefined ? { meta: [t("presentation.backends_page.chat_privacy_mode", { mode })] } : {}),
    actions: [...s.actions, ...extra],
  };
}

/** A backend on Camoufox whose program is not installed yet: one button to Runtimes & Assets, where it is installed (no second install UI). */
function camoufoxMissing(adapter: string, st: UiState): Button[] {
  const a = st.browserHub?.camoufox;
  if (adapter !== "camoufox" || a?.state === "ready" || a?.state === "installed") return [];
  return [{ label: t("presentation.backends_page.install_camoufox_in_runtimes_assets"), icon: "cloud-download", route: "runtimes" }];
}

/** The connector of a browser backend: its name as the site lists it, and the other settings folded under it. Every browser backend has the same ones. */
function connectorSection(b: BackendInfo, st: UiState): ItemSection | undefined {
  const c = b.config;
  if (b.kind !== "web" || c === null) return undefined;
  const name = c.connectorName;
  return {
    title: t("presentation.backends_page.connector"),
    ...(name === "" ? { status: badge(t("common.not_set"), "warn", "warning") } : {}),
    text: (name === "" ? t("presentation.backends_page.no_connector_name_is_set_yet") : t("presentation.backends_page.connector_name_name", { name: plain(name, 64) })) + (camoufoxMissing(c.adapter, st).length > 0 ? " " + t("presentation.backends_page.camoufox_is_not_installed_yet") : ""),
    actions: [{ label: t("presentation.backends_page.set_connector_name"), icon: "edit", action: "backends.setConnector", target: b.id, ...(name === "" ? { primary: true } : {}) }, ...camoufoxMissing(c.adapter, st)],
    more: {
      summary: t("presentation.backends_page.more_settings"),
      facts: [
        { k: t("presentation.backends_page.connector_app_id"), v: c.connectorAppId === "" ? t("common.not_set") : plain(c.connectorAppId, 128) },
        { k: t("common.browser"), v: browserLabel(c.adapter).label },
        { k: t("forms.registry.chrome_profile_folder"), v: c.userDataDir === "" ? t("presentation.backends_page.chosen_by_codemcp") : plain(c.userDataDir, 200) },
        { k: t("presentation.backends_page.agents_running_at_once"), v: c.maxAgents === null ? t("common.not_reported") : String(c.maxAgents) },
      ],
      actions: [
        { label: t("presentation.backends_page.set_connector_app_id"), icon: "symbol-key", action: "backends.setConnectorAppId", target: b.id, group: "backends.setConnectorAppId" },
        { label: t("presentation.backends_page.choose_browser"), icon: "browser", action: "backends.chooseBrowser", target: b.id, group: "backends.chooseBrowser" },
        { label: t("presentation.backends_page.set_profile_folder"), icon: "folder-opened", action: "backends.setProfile", target: b.id, group: "backends.setProfile" },
        { label: t("presentation.backends_page.set_agents_at_once"), icon: "list-ordered", action: "backends.setConcurrency", target: b.id, group: "backends.setConcurrency" },
      ],
    },
  };
}

function backendItem(b: BackendInfo, st: UiState): Item {
  const failure = b.enabled && !b.ready ? firstFailure(b) : undefined;
  const sections = [accountSection(b, st), connectorSection(b, st)].flatMap((x) => (x === undefined ? [] : [x]));
  const actions: Button[] = [
    b.enabled ? { label: t("common.disable"), icon: "debug-stop", action: "backends.disable", target: b.id } : { label: t("common.enable"), icon: "play", action: "backends.enable", target: b.id, primary: true },
    { label: t("presentation.managed_page.check_readiness"), icon: "beaker", action: "backends.check", target: b.id, ...(b.enabled ? {} : { disabledReason: t("presentation.backends_page.turn_the_backend_on_first") }) },
    ...(b.kind === "native" ? [
      { label: t("presentation.backends_page.set_scope_limit"), icon: "shield", action: "backends.setScopeCeiling" as const, target: b.id },
      { label: t("presentation.backends_page.set_budget"), icon: "dashboard", action: "backends.setBudget" as const, target: b.id },
    ] : []),
  ];
  return {
    id: `backend.${b.id}`,
    title: plain(b.id, 64),
    subtitle: `${kindWord(b)} · ${plain(b.family, 40)}`,
    status: backendBadge(b),
    meta: [
      t("presentation.backends_page.running_of_capacity", { running: b.running, capacity: b.capacity }),
      ...(b.queued > 0 ? [t("presentation.managed_page.queued_queued", { queued: b.queued })] : []),
      t("presentation.backends_page.scope_limit_scopes", { scopes: scopeWords(b.scopeCeiling) }),
      ...(b.terms.grade !== "" ? [t("presentation.backends_page.terms_grade", { grade: plain(b.terms.grade, 32) })] : []),
      b.lastCheckedMs === null ? t("presentation.backends_page.not_checked_yet") : t("presentation.backends_page.checked_ago", { ago: agoBare(st.now - b.lastCheckedMs) }),
    ],
    ...(failure !== undefined ? { text: failure } : {}),
    ...(sections.length > 0 ? { sections } : {}),
    actions,
  };
}

function readinessGrid(backends: readonly BackendInfo[]): Block {
  const rows: GridRow[] = backends.flatMap((b) => b.readiness.map((r): GridRow => ({
    id: `backend.${b.id}.${r.id}`,
    cells: [{ text: plain(b.id, 64), strong: true }, { text: plain(r.id, 40) }, { text: r.ok ? t("presentation.managed_page.passed") : t("common.failed"), tone: r.ok ? "ok" : "error" }, { text: r.ok ? "" : plain(codedText(r), 300) }],
    // A failed sign-in check is fixed on the same card: the person signs in there, then turns the backend on.
    ...(!r.ok && r.id === "signedIn" ? { actions: [{ label: t("presentation.copy.sign_in"), icon: "sign-in", action: "account.login" as const, target: b.id }] } : {}),
  })));
  return { t: "grid", label: t("presentation.managed_page.readiness_checklist"), head: [t("presentation.backends_page.backend"), t("presentation.managed_page.check"), t("common.status"), t("common.details")], rows, pagination: false, compact: true, empty: { title: t("presentation.backends_page.nothing_has_been_checked_yet"), text: t("presentation.backends_page.use_check_readiness_on_a_backend") } };
}

// ------------------------------------------------------------------------------------------------ order and core settings

function orderGrid(backends: readonly BackendInfo[], order: readonly string[]): Block {
  const { inOrder, outside } = orderedBackends(backends, order);
  const row = (b: BackendInfo, index: number | undefined): GridRow => ({
    id: `order.${b.id}`,
    cells: [
      { text: index === undefined ? "—" : String(index + 1) },
      { text: plain(b.id, 64), strong: true },
      { text: index === undefined ? t("presentation.backends_page.not_in_the_order") : backendBadge(b).label, tone: index === undefined ? "neutral" : backendBadge(b).tone },
    ],
    actions: [
      { label: t("presentation.backends_page.move_up"), icon: "arrow-up", action: "backends.moveUp", target: b.id, ...(index === 0 ? { disabledReason: t("presentation.backends_page.it_is_already_first") } : {}) },
      { label: t("presentation.backends_page.move_down"), icon: "arrow-down", action: "backends.moveDown", target: b.id, ...(index !== undefined && index === inOrder.length - 1 ? { disabledReason: t("presentation.backends_page.it_is_already_last") } : index === undefined ? { disabledReason: t("presentation.backends_page.move_it_up_to_add_it_to_the_order") } : {}) },
    ],
  });
  return {
    t: "grid", label: t("presentation.backends_page.failover_order"), pagination: false, compact: true,
    head: [t("presentation.backends_page.position"), t("presentation.backends_page.backend"), t("common.status")],
    rows: [...inOrder.map((b, i) => row(b, i)), ...outside.map((b) => row(b, undefined))],
    empty: { title: t("presentation.backends_page.no_backend_to_order"), text: t("presentation.backends_page.the_gateway_reported_no_backend") },
  };
}

function coreBlocks(s: NonNullable<UiState["managed"]>): Block[] {
  const c = s.config;
  const blocks: Block[] = [{ t: "heading", text: t("presentation.backends_page.how_agents_are_placed"), level: 2 }];
  blocks.push({ t: "facts", items: [
    { k: t("presentation.backends_page.agents_running_at_once"), v: String(s.globalMaxAgents ?? c.maxAgents) },
    { k: t("presentation.backends_page.helper_agents"), v: FANOUT_LABEL(c.fanoutMode) },
    { k: t("presentation.backends_page.use_the_next_backend_when_busy"), v: c.routingSpillover ? t("common.on") : t("common.off") },
    { k: t("presentation.backends_page.guard_unclaimed_sessions"), v: c.claimGuard ? t("common.on") : t("common.off") },
  ] });
  blocks.push({ t: "text", small: true, text: spilloverExplainer() });
  blocks.push({ t: "text", small: true, text: claimGuardExplainer() });
  blocks.push({ t: "buttons", label: t("presentation.backends_page.placement_settings"), items: [
    { label: t("presentation.backends_page.set_agents_at_once"), icon: "list-ordered", action: "backends.setMaxAgents" },
    { label: t("presentation.backends_page.set_helper_agents"), icon: "type-hierarchy", action: "backends.setFanout" },
    { label: c.routingSpillover ? t("presentation.backends_page.stop_using_the_next_backend") : t("presentation.backends_page.use_the_next_backend"), icon: "arrow-swap", action: "backends.toggleSpillover" },
    { label: c.claimGuard ? t("presentation.backends_page.turn_the_guard_off") : t("presentation.backends_page.turn_the_guard_on"), icon: "shield", action: "backends.toggleClaimGuard" },
  ] });
  blocks.push({ t: "steps", label: t("presentation.backends_page.paths_agents_may_never_touch"), items: c.pathDeny.map((p) => plain(p, 200)), bullets: true });
  if (c.pathDeny.length === 0) blocks.push({ t: "text", small: true, text: t("presentation.backends_page.no_path_is_denied_to_agents") });
  blocks.push({ t: "buttons", label: t("presentation.backends_page.path_actions"), items: [
    { label: t("presentation.backends_page.add_a_denied_path"), icon: "add", action: "backends.addPathDeny" },
    { label: t("presentation.backends_page.remove_a_denied_path"), icon: "trash", action: "backends.removePathDeny", ...(c.pathDeny.length === 0 ? { disabledReason: t("presentation.backends_page.no_path_is_denied_to_agents") } : {}) },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ endpoints

/** What the model is known to support, in words; "Unknown" when the provider said nothing and you did not either. */
function capabilityText(m: EndpointModel): string {
  const c = m.capabilities;
  if (c.tools === null && c.images === null && c.thinking === null) return t("presentation.backends_page.unknown");
  const on = [c.tools === true ? t("presentation.backends_page.tools") : "", c.images === true ? t("presentation.backends_page.images") : "", c.thinking === true ? t("presentation.backends_page.thinking") : ""].filter(Boolean);
  return on.length === 0 ? t("presentation.backends_page.text_only") : on.join(", ");
}

/** What the editor and the gateway say about one secret: saved here, sent there. Never the value. */
function keyState(st: UiState, hasOnGateway: boolean, storageKey: string): { label: string; tone: Tone } {
  const saved = st.endpointSecrets?.saved.includes(storageKey) === true;
  if (hasOnGateway) return { label: t("presentation.backends_page.saved_and_sent"), tone: "ok" };
  return saved ? { label: t("presentation.backends_page.saved_not_sent_yet"), tone: "warn" } : { label: t("presentation.backends_page.no_key"), tone: "warn" };
}

function accountRow(st: UiState, e: Endpoint, a: EndpointAccount): GridRow {
  const k = keyState(st, a.hasKey, keyOfAccount(e.id, a.label));
  const h = a.health;
  const healthCell = !a.hasKey || h.state === "nokey" ? { text: t("presentation.backends_page.unusable_without_a_key"), tone: "warn" as const }
    : h.state === "healthy" ? { text: t("presentation.backends_page.healthy"), tone: "ok" as const, icon: "pass" }
    : h.state === "cooling" ? { text: h.untilMs === null ? t("presentation.backends_page.cooling_down") : t("presentation.backends_page.cooling_down_for", { time: agoBare(Math.max(0, h.untilMs - st.now)) }), tone: "warn" as const, icon: "watch" }
    : { text: h.reason !== "" ? t("presentation.backends_page.disabled_by_the_gateway_because", { reason: plain(h.reason, 120) }) : t("presentation.backends_page.disabled_by_the_gateway"), tone: "error" as const, icon: "error" };
  const target = `${e.id}:${a.label}`;
  return {
    id: `account.${e.id}.${a.label}`,
    cells: [{ text: t("presentation.backends_page.account_up_to", { label: plain(a.label, 40), max: a.maxConcurrent }), strong: true }, { text: k.label, tone: k.tone }, { ...healthCell, text: h.inFlight > 0 && a.hasKey ? `${healthCell.text} · ${t("presentation.backends_page.in_flight_of_max", { inFlight: h.inFlight })}` : healthCell.text }],
    actions: [
      { label: a.hasKey ? t("presentation.backends_page.replace_key") : t("presentation.backends_page.set_key"), icon: "key", action: "backends.account.setKey", target },
      { label: t("presentation.backends_page.remove_key"), icon: "trash", action: "backends.account.removeKey", target, danger: true, ...(!a.hasKey && st.endpointSecrets?.saved.includes(keyOfAccount(e.id, a.label)) !== true ? { disabledReason: t("presentation.backends_page.there_is_no_key_to_remove") } : {}) },
      { label: t("presentation.backends_page.remove_account"), icon: "close", action: "backends.account.remove", target, danger: true },
    ],
  };
}

function modelRow(m: EndpointModel): GridRow {
  return {
    id: `model.${m.id}`,
    cells: [
      { text: plain(m.id, 120), strong: true },
      { text: m.source === "manual" ? t("presentation.backends_page.source_added") : m.source === "override" ? t("presentation.backends_page.source_changed") : t("presentation.backends_page.source_provider") },
      { text: m.contextWindow === null && m.maxOutput === null ? "" : `${m.contextWindow === null ? "?" : count(m.contextWindow)} / ${m.maxOutput === null ? "?" : count(m.maxOutput)}` },
      { text: capabilityText(m) },
    ],
  };
}

function endpointBlock(st: UiState, e: Endpoint, openByDefault: boolean): Block {
  const inner: Block[] = [];
  inner.push({ t: "facts", items: [
    { k: t("presentation.backends_page.protocol"), v: FAMILY_LABEL(e.family) },
    { k: t("presentation.backends_page.address"), v: plain(e.baseUrl, 300) },
    { k: t("presentation.backends_page.timeout"), v: t("presentation.backends_page.seconds", { seconds: Math.round(e.timeoutMs / 1000) }) },
    { k: t("presentation.backends_page.extra_headers"), v: e.headers.length === 0 ? t("common.none_2") : e.headers.map((h) => `${plain(h.name, 64)} (${keyState(st, h.hasSecret, keyOfHeader(e.id, h.name)).label})`).join(", ") },
  ] });
  inner.push({ t: "grid", label: t("presentation.backends_page.accounts_of", { endpoint: plain(e.id, 48) }), pagination: false, compact: true,
    head: [t("presentation.backends_page.account"), t("presentation.backends_page.api_key"), t("presentation.backends_page.health")],
    rows: e.accounts.map((a) => accountRow(st, e, a)),
    empty: { title: t("presentation.backends_page.no_account_yet"), text: t("presentation.backends_page.add_an_account_to_give_this_endpoint_a_key") } });
  inner.push({ t: "grid", label: t("presentation.backends_page.models_of", { endpoint: plain(e.id, 48) }),
    head: [t("presentation.backends_page.model"), t("presentation.backends_page.source"), t("presentation.backends_page.context_and_answer"), t("presentation.backends_page.capabilities")],
    rows: e.models.map(modelRow),
    empty: { title: t("presentation.backends_page.no_model_yet"), text: modelsNote() } });
  inner.push({ t: "buttons", label: t("presentation.backends_page.endpoint_actions_of", { endpoint: plain(e.id, 48) }), items: [
    { label: t("presentation.backends_page.test_the_endpoint"), icon: "beaker", action: "backends.endpoint.test", target: e.id },
    { label: t("presentation.backends_page.find_models"), icon: "search", action: "backends.endpoint.discover", target: e.id },
    { label: t("presentation.backends_page.add_a_model"), icon: "add", action: "backends.endpoint.addModel", target: e.id },
    { label: t("presentation.backends_page.add_an_account"), icon: "account", action: "backends.endpoint.addAccount", target: e.id },
    { label: t("presentation.backends_page.edit_the_endpoint"), icon: "edit", action: "backends.endpoint.edit", target: e.id },
    { label: t("presentation.backends_page.remove_the_endpoint"), icon: "trash", action: "backends.endpoint.remove", target: e.id, danger: true },
  ] });
  const usable = e.accounts.some((a) => a.hasKey && a.health.state !== "disabled");
  return { t: "disclosure", summary: `${plain(e.label !== "" ? e.label : e.id, 80)} · ${FAMILY_LABEL(e.family)}${usable ? "" : ` · ${t("presentation.backends_page.no_usable_account")}`}`, blocks: inner, open: openByDefault };
}

const refText = (r: ModelRef): string => `${plain(r.endpoint, 48)} / ${plain(r.model, 80)}${r.effort !== null ? ` (${plain(r.effort, 32)})` : ""}`;

function routingBlocks(s: EndpointsState): Block[] {
  const rows: GridRow[] = WORKLOADS.map((w) => ({
    id: `workload.${w}`,
    cells: [{ text: WORKLOAD_LABEL(w), strong: true }, { text: s.workloads[w].length === 0 ? t("presentation.backends_page.the_gateway_chooses") : s.workloads[w].map(refText).join(" → ") }],
    actions: [{ label: t("presentation.backends_page.set_models"), icon: "edit", action: "backends.routing.setWorkload", target: w }],
  }));
  const budget = BUDGET_KEYS.flatMap((k) => (s.budget[k] === undefined ? [] : [{ k: BUDGET_LABEL(k), v: count(s.budget[k] ?? 0) }]));
  return [
    { t: "heading", text: t("presentation.backends_page.default_models"), level: 3 },
    { t: "text", small: true, text: t("presentation.backends_page.each_kind_of_work_tries_the_models_in_order") },
    { t: "grid", label: t("presentation.backends_page.default_models_by_work"), head: [t("presentation.backends_page.kind_of_work"), t("presentation.backends_page.models_in_order")], rows, pagination: false, compact: true },
    { t: "facts", items: [{ k: t("presentation.backends_page.default_effort"), v: s.defaultEffort ?? t("presentation.backends_page.the_provider_s_default") }, { k: t("presentation.backends_page.scope_limit"), v: scopeWords(s.scopeCeiling) }, ...(budget.length === 0 ? [{ k: t("presentation.backends_page.budget_per_agent"), v: t("presentation.backends_page.the_gateway_s_defaults") }] : budget)] },
    { t: "buttons", label: t("presentation.backends_page.model_defaults_actions"), items: [{ label: t("presentation.backends_page.set_default_effort"), icon: "settings", action: "backends.routing.setEffort" }] },
  ];
}

function endpointsSection(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.backends_page.model_endpoints"), level: 2 }];
  blocks.push({ t: "text", small: true, text: secretNote() });
  const issues = st.endpointSecrets?.issues ?? [];
  if (issues.length > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.backends_page.a_key_or_header_value_was_not_sent"), text: issues.map((i) => `${plain(i.what, 120)}: ${plain(i.why, 200)}`).join("\n") });
  const e = st.endpoints;
  if (!e) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.endpointsError ? "warning" : "sync", title: st.endpointsError ? t("presentation.backends_page.model_endpoints_unavailable") : t("common.checking"), ...(st.endpointsError ? { text: plain(st.endpointsError, 240) } : {}) });
    return blocks;
  }
  if (e.endpoints.length === 0) blocks.push({ t: "banner", tone: "neutral", icon: "server-environment", title: t("presentation.backends_page.no_model_endpoint_yet"), text: t("presentation.backends_page.an_endpoint_is_an_api_address_with_one_or_more_accounts_and_the_models_it_serves") });
  for (const ep of e.endpoints) blocks.push(endpointBlock(st, ep, e.endpoints.length <= 2));
  blocks.push({ t: "buttons", label: t("presentation.backends_page.endpoint_list_actions"), items: [{ label: t("presentation.backends_page.add_an_endpoint"), icon: "add", action: "backends.endpoint.add", primary: e.endpoints.length === 0 }] });
  if (e.endpoints.length > 0) blocks.push(...routingBlocks(e));
  return blocks;
}

export const BACKENDS_TABS = ["backends", "routing", "endpoints", "settings"] as const;
export type BackendsTab = (typeof BACKENDS_TABS)[number];
export const isBackendsTab = (v: unknown): v is BackendsTab => typeof v === "string" && (BACKENDS_TABS as readonly string[]).includes(v);
const tabLabel = (tab: BackendsTab): string => (tab === "backends" ? t("presentation.backends_page.backends") : tab === "routing" ? t("presentation.backends_page.routing") : tab === "endpoints" ? t("presentation.backends_page.model_endpoints") : t("presentation.backends_page.account_settings"));
const tabs = (tab: BackendsTab): Block => ({ t: "filters", tabs: true, label: t("presentation.backends_page.backend_sections"), items: BACKENDS_TABS.map((id) => ({ label: tabLabel(id), action: "ui.backends.tab" as const, target: id, active: id === tab })) });

export function backendsBlocks(st: UiState, tab: BackendsTab = "backends", forms: Forms = new Map()): Block[] {
  const blocks: Block[] = [tabs(tab)];
  if (tab === "settings") {
    blocks.push({ t: "text", small: true, text: t("presentation.pages.unattended_use_is_blocked_by_the") });
    const form = forms.get("settings.providers");
    if (form) blocks.push({ t: "form", form });
    return blocks;
  }
  if (tab === "endpoints") return [...blocks, ...endpointsSection(st)];
  const s = st.managed;
  if (!s) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.managedError ? "warning" : "sync", title: st.managedError ? t("presentation.backends_page.backends_unavailable") : t("common.checking"), ...(st.managedError ? { text: plain(st.managedError, 240) } : {}) });
    return blocks;
  }
  const { backends } = s;
  if (tab === "routing") {
    blocks.push({ t: "heading", text: t("presentation.backends_page.failover_order"), level: 2 });
    blocks.push({ t: "text", small: true, text: routingExplainer() });
    blocks.push(orderGrid(backends, s.config.routingOrder));
    blocks.push(...coreBlocks(s));
    return blocks;
  }
  blocks.push({ t: "banner", tone: "neutral", icon: "info", title: t("presentation.backends_page.agents_run_on_the_backends_you_turn_on"), text: t("presentation.backends_page.every_backend_is_optional_with_none_on_the_rest_of_codemcp_works_as_before") });
  if (backends.length > 0 && !backends.some((b) => b.enabled)) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.backends_page.no_backend_is_on"), text: t("presentation.backends_page.managed_agents_cannot_start_until_you_turn_one_on") });
  blocks.push({ t: "list", label: t("presentation.backends_page.backends"), items: backends.map((b) => backendItem(b, st)), layout: "rows", actionLayout: "card", empty: { title: t("presentation.backends_page.no_backend_to_order"), text: t("presentation.backends_page.the_gateway_reported_no_backend") } });
  if (backends.some((b) => b.readiness.length > 0)) blocks.push(readinessGrid(backends));
  return blocks;
}
