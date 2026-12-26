// What the Agent backends page says, as plain data derived from the gateway's `managed.status` (backends and routing) and
// `managed.endpoint.list` (model endpoints). The page shows every backend, the order they are tried in, the model endpoints with
// their accounts and models, and the default model per workload. Nothing is "Ready" unless the gateway said ready; no API key or
// header value exists in any block (only "saved" / "sent"), and every text that came from the gateway is neutralised plain text.
import { t } from "../../i18n.js";
import { FANOUT_LABEL, BUDGET_KEYS, BUDGET_LABEL, claimGuardExplainer, routingExplainer, scopeWords, spilloverExplainer, type BackendInfo, type EndpointsState } from "../backends.js";
import { endpointsBlocks, modelApiLink, modelApiProfiles, modelApiSummary, type EndpointsView } from "./endpoints-page.js";
import { codedText } from "../wire-text.js";
import { routeKey } from "../routing/draft.js";
import { routingView } from "../routing/view.js";
import type { AccountRow, UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, GridRow, Row, Tone } from "./blocks.js";
import { agoBare, modeWord, plain, providerName } from "./copy.js";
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

/** The sign-in account of a web backend: its state, what to do next, and the other actions (check, disconnect, forget). */
function accountOf(b: BackendInfo, st: UiState): { badge: Badge; detail: string | undefined; next: Button | undefined; rest: Button[]; mode: string | undefined } | undefined {
  if (b.kind !== "web") return undefined;
  const s = accountSummaries(st).find((x) => x.id === `account.${b.id}`);
  if (s === undefined) return undefined;
  const row: AccountRow | undefined = st.accounts?.find((r) => r.id === b.id);
  const known = row !== undefined && row.status !== "not_connected";
  const next = s.actions.find((a) => a.primary === true);
  const rest: Button[] = [
    ...s.actions.filter((a) => a !== next),
    ...(known ? [
      { label: t("common.disconnect"), icon: "debug-disconnect", action: "account.disconnect" as const, target: b.id },
      { label: t("presentation.pages.forget_sign_in_data"), icon: "trash", action: "account.forget" as const, target: b.id, danger: true },
    ] : []),
  ];
  return { badge: { label: s.status, tone: s.tone, icon: s.icon }, detail: s.detail, next, rest, mode: row?.chat === true && row.privacyMode ? (modeWord(row.privacyMode) ?? plain(row.privacyMode, 40)) : undefined };
}

/** A backend on Camoufox whose program is not installed yet: one button to Runtimes & Assets, where it is installed (no second install UI). */
function camoufoxMissing(st: UiState): Button[] {
  const a = st.browserHub?.camoufox;
  if (a?.state === "ready" || a?.state === "installed") return [];
  return [{ label: t("presentation.backends_page.install_camoufox_in_runtimes_assets"), icon: "cloud-download", route: "runtimes" }];
}

interface Step { title: string; text?: string | undefined; button?: Button }

/** The next required step of a backend. Enabling is always the person's own press; nothing here turns a backend on by itself. */
function nextStep(b: BackendInfo, st: UiState, account: ReturnType<typeof accountOf>): Step {
  const hub = st.browserHub?.camoufox;
  if (b.kind === "web" && hub !== undefined && hub.state !== "ready" && hub.state !== "installed") {
    return { title: t("presentation.browser_page.camoufox"), text: t("presentation.backends_page.camoufox_is_not_installed_yet"), button: { label: t("presentation.backends_page.install_camoufox_in_runtimes_assets"), icon: "cloud-download", route: "runtimes" } };
  }
  if (account?.next !== undefined) return { title: account.next.action === "account.login" ? t("presentation.pages.sign_in_to", { provider: providerName(b.id) }) : account.badge.label, text: account.detail, button: account.next };
  if (b.kind === "web" && b.config !== null && b.config.connectorName === "") {
    return { title: t("presentation.backends_page.connector_name"), text: t("presentation.backends_page.match_the_connector_name"), button: { label: t("presentation.backends_page.set_connector_name"), icon: "edit", action: "backends.setConnector", target: b.id } };
  }
  if (b.enabled && !b.ready) {
    const signIn = b.readiness.some((r) => !r.ok && r.id === "signedIn");
    return {
      title: t("presentation.backends_page.not_ready_yet"), text: firstFailure(b),
      button: signIn ? { label: t("presentation.copy.sign_in"), icon: "sign-in", action: "account.login", target: b.id } : { label: t("presentation.managed_page.check_readiness"), icon: "beaker", action: "backends.check", target: b.id },
    };
  }
  if (!b.enabled) return { title: t("presentation.backends_page.enable_this_backend"), text: t("presentation.backends_page.nothing_turns_on_by_itself"), button: { label: t("common.enable"), icon: "play", action: "backends.enable", target: b.id } };
  return { title: t("presentation.backends_page.ready_for_managed_agents") };
}

/** What the collapsed row says: the account and the connector of a browser backend, the protocol of a model API. */
function summaryText(b: BackendInfo, account: ReturnType<typeof accountOf>): string {
  if (b.kind !== "web") return `${kindWord(b)} · ${plain(b.family, 40)}`;
  return [
    ...(account ? [t("presentation.backends_page.account_state", { status: account.badge.label })] : []),
    ...(b.config !== null && b.config.connectorName === "" ? [t("presentation.backends_page.connector_name_missing")] : []),
  ].join(" · ");
}

/** The settings that matter less, folded under the card: connector limits of a browser backend, scope and budget of a model API. */
function moreSettings(b: BackendInfo, setName: Button | undefined): Block | undefined {
  const c = b.config;
  const blocks: Block[] = [];
  if (b.kind === "web" && c !== null) {
    blocks.push({ t: "facts", items: [
      { k: t("presentation.backends_page.connector_name"), v: c.connectorName === "" ? t("common.not_set") : plain(c.connectorName, 64) },
      { k: t("presentation.backends_page.agents_running_at_once"), v: c.maxAgents === null ? t("common.not_reported") : String(c.maxAgents) },
      { k: t("presentation.backends_page.model_ceiling"), v: String(c.maxModelTier ?? 3) },
      { k: t("presentation.backends_page.effort_ceiling"), v: c.maxEffort === "" ? "high" : plain(c.maxEffort, 32) },
    ] });
    blocks.push({ t: "buttons", label: t("presentation.backends_page.more_settings"), items: [
      ...(setName ? [setName] : []),
      { label: t("presentation.backends_page.set_agents_at_once"), icon: "list-ordered", action: "backends.setConcurrency", target: b.id },
      { label: t("presentation.backends_page.set_model_ceiling"), icon: "symbol-ruler", action: "backends.setModelCeiling", target: b.id },
      { label: t("presentation.backends_page.set_effort_ceiling"), icon: "dashboard", action: "backends.setEffortCeiling", target: b.id },
    ] });
  }
  if (b.kind === "native") blocks.push({ t: "buttons", label: t("presentation.backends_page.more_settings"), items: [
    { label: t("presentation.backends_page.set_scope_limit"), icon: "shield", action: "backends.setScopeCeiling", target: b.id },
    { label: t("presentation.backends_page.set_budget"), icon: "dashboard", action: "backends.setBudget", target: b.id },
  ] });
  return blocks.length === 0 ? undefined : { t: "disclosure", summary: t("presentation.backends_page.more_settings"), blocks };
}

function readinessRows(b: BackendInfo): Block | undefined {
  if (b.readiness.length === 0) return undefined;
  return { t: "disclosure", summary: t("presentation.managed_page.readiness_checklist"), blocks: [{ t: "rows", label: t("presentation.managed_page.readiness_checklist"), items: b.readiness.map((r): Row => ({
    id: `backend.${b.id}.${r.id}`,
    title: plain(r.id, 40),
    ...(r.ok ? {} : { text: plain(codedText(r), 300) }),
    status: r.ok ? badge(t("presentation.managed_page.passed"), "ok", "pass") : badge(t("common.failed"), "error", "error"),
    // A failed sign-in check is fixed on the same card: the person signs in there, then turns the backend on.
    ...(!r.ok && r.id === "signedIn" ? { button: { label: t("presentation.copy.sign_in"), icon: "sign-in", action: "account.login" as const, target: b.id } } : {}),
  })) }] };
}

/** One backend: a row, and (opened) the card with its next step, account, limits and settings. Only the focused one carries a primary. */
function backendEntry(b: BackendInfo, st: UiState, focus: boolean): Block {
  const account = accountOf(b, st);
  const step = nextStep(b, st, account);
  const primary = step.button;
  const toggle: Button = b.enabled ? { label: t("common.disable"), icon: "debug-stop", action: "backends.disable", target: b.id } : { label: t("common.enable"), icon: "play", action: "backends.enable", target: b.id };
  const check: Button = { label: t("presentation.managed_page.check_readiness"), icon: "beaker", action: "backends.check", target: b.id, ...(b.enabled ? {} : { disabledReason: t("presentation.backends_page.turn_the_backend_on_first") }) };
  const install = b.kind === "web" ? camoufoxMissing(st) : [];
  const actions = [toggle, check, ...install].filter((a) => !(a.action === primary?.action && a.route === primary?.route));
  if (primary !== undefined && !focus) actions.unshift({ ...primary, primary: false });
  const setName: Button | undefined = b.kind === "web" && b.config !== null && primary?.action !== "backends.setConnector"
    ? { label: t("presentation.backends_page.set_connector_name"), icon: "edit", action: "backends.setConnector", target: b.id }
    : undefined;
  const body: Block[] = [];
  if (account !== undefined) {
    body.push({ t: "status", status: account.badge, ...(account.detail !== undefined && account.detail !== step.text ? { aside: account.detail } : {}) });
    const manage: Block[] = [
      ...(account.mode !== undefined ? [{ t: "text" as const, small: true, text: t("presentation.backends_page.chat_privacy_mode", { mode: account.mode }) }] : []),
      ...(account.rest.length > 0 ? [{ t: "buttons" as const, label: t("presentation.backends_page.manage_account"), items: account.rest }] : []),
    ];
    if (manage.length > 0) body.push({ t: "disclosure", summary: t("presentation.backends_page.manage_account"), blocks: manage });
  }
  body.push({ t: "facts", items: [
    { k: t("presentation.backends_page.concurrency"), v: [t("presentation.backends_page.running_of_capacity", { running: b.running, capacity: b.capacity }), ...(b.queued > 0 ? [t("presentation.managed_page.queued_queued", { queued: b.queued })] : [])].join(" · ") },
    { k: t("presentation.backends_page.allowed_scope"), v: scopeWords(b.scopeCeiling) },
    ...(b.terms.grade !== "" ? [{ k: t("presentation.backends_page.terms"), v: t("presentation.backends_page.terms_grade", { grade: plain(b.terms.grade, 32) }) }] : []),
    { k: t("presentation.managed_page.check"), v: b.lastCheckedMs === null ? t("presentation.backends_page.not_checked_yet") : t("presentation.backends_page.checked_ago", { ago: agoBare(st.now - b.lastCheckedMs) }) },
  ] });
  body.push({ t: "buttons", label: t("presentation.backends_page.backends"), items: actions });
  if (b.kind === "native") body.push(...modelApiProfiles(st, b));
  for (const extra of [moreSettings(b, setName), readinessRows(b)]) if (extra) body.push(extra);
  return {
    t: "disclosure", summary: providerName(b.id), icon: b.kind === "web" ? "comment-discussion" : "server-environment", text: b.kind === "native" ? modelApiSummary(st) : summaryText(b, account), status: backendBadge(b), ...(b.kind === "native" ? { aside: modelApiLink(st, b) } : {}), ...(focus ? { open: true } : {}),
    blocks: [{ t: "card", tone: primary === undefined ? "ok" : "neutral", title: step.title, ...(step.text !== undefined ? { text: step.text } : {}), ...(focus && primary !== undefined ? { button: primary } : {}), body }],
  };
}

/** The backend to open: one that is on but not ready, else one with a signed-in account and no connector name, else the first when none is on. */
function focusBackend(backends: readonly BackendInfo[], st: UiState): string | undefined {
  return (backends.find((b) => b.enabled && !b.ready)
    ?? backends.find((b) => b.kind === "web" && b.config?.connectorName === "" && accountOf(b, st)?.badge.tone === "ok")
    ?? (backends.some((b) => b.enabled) ? undefined : backends[0]))?.id;
}

// ------------------------------------------------------------------------------------------------ order and core settings

function orderGrid(backends: readonly BackendInfo[], order: readonly string[]): Block {
  const { inOrder, outside } = orderedBackends(backends, order);
  const row = (b: BackendInfo, index: number | undefined): GridRow => ({
    id: `order.${b.id}`,
    cells: [
      { text: index === undefined ? "—" : String(index + 1) },
      { text: providerName(b.id), strong: true },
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

// ------------------------------------------------------------------------------------------------ routing

/** What applies to every kind of work: the default effort, the scope limit and the budget. */
function routingBlocks(s: EndpointsState): Block[] {
  const budget = BUDGET_KEYS.flatMap((k) => (s.budget[k] === undefined ? [] : [{ k: BUDGET_LABEL(k), v: count(s.budget[k] ?? 0) }]));
  return [
    { t: "heading", text: t("presentation.backends_page.default_models"), level: 3 },
    { t: "facts", items: [{ k: t("presentation.backends_page.default_effort"), v: s.defaultEffort ?? t("presentation.backends_page.the_provider_s_default") }, { k: t("presentation.backends_page.scope_limit"), v: scopeWords(s.scopeCeiling) }, ...(budget.length === 0 ? [{ k: t("presentation.backends_page.budget_per_agent"), v: t("presentation.backends_page.the_gateway_s_defaults") }] : budget)] },
    { t: "buttons", label: t("presentation.backends_page.model_defaults_actions"), items: [{ label: t("presentation.backends_page.set_default_effort"), icon: "settings", action: "backends.routing.setEffort" }] },
  ];
}


export const BACKENDS_TABS = ["backends", "routing", "endpoints", "settings"] as const;
export type BackendsTab = (typeof BACKENDS_TABS)[number];
export const isBackendsTab = (v: unknown): v is BackendsTab => typeof v === "string" && (BACKENDS_TABS as readonly string[]).includes(v);
export const tabLabel = (tab: BackendsTab): string => (tab === "backends" ? t("presentation.backends_page.backends") : tab === "routing" ? t("presentation.backends_page.routing") : tab === "endpoints" ? t("presentation.backends_page.model_endpoints") : t("presentation.backends_page.account_settings"));
const tabs = (tab: BackendsTab): Block => ({
  t: "filters", tabs: true, label: t("presentation.backends_page.backend_sections"),
  items: BACKENDS_TABS.map((id) => ({ label: tabLabel(id), action: "ui.backends.tab" as const, target: id, active: id === tab })),
});

/** The saved models of each kind of work, each edited in its own tab. */
function workModels(s: EndpointsState): Block {
  const view = routingView(s);
  const listed = new Set(view.models.map(routeKey));
  const label = t("presentation.backends_page.models_by_work");
  return { t: "rows", label, items: view.workloads.map((w): Row => {
    const refs = view.saved[w.id];
    const attention = refs.some((r) => !listed.has(routeKey(r)) || view.notes[routeKey(r)] !== undefined);
    return {
      id: `routing-${w.id}`,
      title: w.label,
      text: refs.length === 0 ? t("ui.routing.automatic_choice") : refs.map((r, i) => `${i + 1}. ${plain(r.model, 120)} · ${r.effort ?? t("ui.routing.auto")}`).join(" → "),
      ...(attention ? { status: { label: t("presentation.backends_page.needs_attention"), tone: "warn" as const, icon: "warning" } } : {}),
      button: { label: t("presentation.backends_page.edit_models"), icon: "edit", action: "ui.editor.routing", target: w.id },
    };
  }) };
}

/** What each kind of work tries, then what applies to all of them. */
function modelRouting(st: UiState): Block[] {
  const e = st.endpoints;
  if (!e) return [{ t: "banner", tone: "neutral", icon: st.endpointsError ? "warning" : "sync", title: st.endpointsError ? t("presentation.backends_page.model_endpoints_unavailable") : t("common.checking"), ...(st.endpointsError ? { text: plain(st.endpointsError, 240) } : {}) }];
  return [workModels(e), ...routingBlocks(e)];
}

export function backendsBlocks(st: UiState, tab: BackendsTab = "backends", forms: Forms = new Map(), view: EndpointsView = {}): Block[] {
  const blocks: Block[] = [tabs(tab)];
  if (tab === "settings") {
    blocks.push({ t: "text", small: true, text: t("presentation.pages.unattended_use_is_blocked_by_the") });
    const form = forms.get("settings.providers");
    if (form) blocks.push({ t: "form", form });
    return blocks;
  }
  if (tab === "endpoints") return [...blocks, { t: "heading", text: t("presentation.backends_page.model_endpoints"), level: 2 }, ...endpointsBlocks(st, view)];
  if (tab === "routing") blocks.push(...modelRouting(st));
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
  if (backends.length === 0) blocks.push({ t: "rows", label: t("presentation.backends_page.backends"), items: [], empty: { title: t("presentation.backends_page.no_backend_to_order"), text: t("presentation.backends_page.the_gateway_reported_no_backend") } });
  else if (!backends.some((b) => b.enabled)) blocks.push({ t: "text", small: true, text: t("presentation.backends_page.managed_agents_need_an_enabled") });
  // Coming back from the endpoints, the row the reader left is the open one; the order stays as it was.
  const focus = view.from !== undefined && backends.some((b) => b.id === view.from) ? view.from : focusBackend(backends, st);
  for (const kind of ["web", "native"] as const) {
    const group = backends.filter((b) => b.kind === kind);
    if (group.length === 0) continue;
    blocks.push({ t: "heading", text: kind === "web" ? t("presentation.backends_page.browser_chat") : t("presentation.backends_page.model_api"), level: 2 });
    for (const b of group) blocks.push(backendEntry(b, st, b.id === focus));
  }
  blocks.push({ t: "disclosure", summary: t("presentation.backends_page.review_backend_policy"), blocks: [
    { t: "text", text: t("presentation.backends_page.agents_run_on_the_backends_you_turn_on") },
    { t: "text", small: true, text: t("presentation.backends_page.every_backend_is_optional_with_none_on_the_rest_of_codemcp_works_as_before") },
  ] });
  return blocks;
}
