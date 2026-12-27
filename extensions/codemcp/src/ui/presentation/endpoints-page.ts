// The Models & Providers section of the Subagent page: profiles (runnable), saved providers (addresses without a
// key), accounts (keys) and models. Free of `vscode`; the page only shows these blocks and sends back an id the host checks.
import { t } from "../../i18n.js";
import { FAMILY_LABEL, ENDPOINT_ID, modelsNote, secretNote, type Endpoint, type EndpointAccount, type EndpointModel, type EndpointsState } from "../model-api.js";
import { keyOfAccount, keyOfHeader } from "../endpoint-credentials.js";
import type { UiState } from "../models.js";
import { providersOf } from "../profile-flow.js";
import type { Button } from "./actions.js";
import type { Badge, Block, GridRow, Row, Tone } from "./blocks.js";
import { agoBare, plain } from "./copy.js";
import { modelWire } from "./wire-ids.js";

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const count = (n: number): string => n.toLocaleString("en-US");

// ------------------------------------------------------------------------------------------------ where the page is

/** Which part of the section is open. */
export interface EndpointsView {
  panel?: "templates" | undefined;
  /** The open profile. */
  id?: string | undefined;
  /** The saved provider whose details are open. */
  template?: string | undefined;
}

const nav = (label: string, icon: string, target: string): Button => ({ label, icon, action: "ui.endpoints.nav", target });

/**
 * The page state after a press on a link of this section, or undefined when the target names something that is not there:
 * `list`, `templates[:provider]`, `open:profile` or `routing`.
 */
export function applyEndpointsNav(target: string, st: UiState): { subagentTab: "models" | "routing"; endpointsView: EndpointsView } | undefined {
  const at = target.indexOf(":");
  const word = at < 0 ? target : target.slice(0, at);
  const id = at < 0 ? undefined : target.slice(at + 1);
  if (id !== undefined && !ENDPOINT_ID.test(id)) return undefined;
  switch (word) {
    case "list": return { subagentTab: "models", endpointsView: {} };
    case "templates": return id === undefined || (st.endpoints && providersOf(st.endpoints).some((p) => p.id === id && !p.builtIn)) ? { subagentTab: "models", endpointsView: { panel: "templates", template: id } } : undefined;
    case "open": return id !== undefined && st.endpoints?.endpoints.some((e) => e.id === id) ? { subagentTab: "models", endpointsView: { id } } : undefined;
    case "routing": return { subagentTab: "routing", endpointsView: {} };
    default: return undefined;
  }
}

// ------------------------------------------------------------------------------------------------ states in words

const isSaved = (st: UiState, key: string): boolean => st.endpointSecrets?.saved.includes(key) === true;
const nameOf = (e: Endpoint): string => plain(e.label !== "" ? e.label : e.id, 80);

/** Where a profile is between "made" and "can run": saved, delivered, discovered, ready (or out of date). */
export function profileBadge(st: UiState, e: Endpoint): Badge {
  const states = e.accounts.map((a) => a.discovery.state);
  if (e.state === "noKey") {
    return e.accounts.some((a) => isSaved(st, keyOfAccount(e.id, a.label)))
      ? badge(t("presentation.endpoints_page.saved_not_sent_yet"), "warn", "warning")
      : badge(t("presentation.endpoints_page.needs_a_key"), "warn", "key");
  }
  if (states.includes("loading") && e.state !== "ready") return badge(t("presentation.endpoints_page.finding_models"), "neutral", "sync");
  if (e.state === "delivered") return states.includes("failed") ? badge(t("presentation.endpoints_page.sync_failed"), "error", "error") : badge(t("presentation.endpoints_page.key_delivered"), "neutral", "circle-outline");
  if (e.state === "discovered") return badge(t("presentation.endpoints_page.no_usable_model"), "warn", "warning");
  if (states.includes("stale") || states.includes("failed")) return badge(t("presentation.endpoints_page.ready_list_out_of_date"), "warn", "watch");
  return badge(t("common.ready"), "ok", "pass-filled");
}

function discoveryText(st: UiState, a: EndpointAccount): string {
  const d = a.discovery;
  const seen = d.fetchedAtMs === null ? "" : t("presentation.endpoints_page.synced_ago_with_models", { ago: agoBare(Math.max(0, st.now - d.fetchedAtMs)), count: d.modelCount ?? 0 });
  const failed = d.message !== "" || d.errorClass !== "" ? t("presentation.endpoints_page.sync_failed_because", { detail: plain([d.errorClass, d.message].filter(Boolean).join(": "), 200) }) : "";
  if (d.state === "loading" || d.refreshing) return [t("presentation.endpoints_page.finding_models"), seen].filter(Boolean).join(" · ");
  if (d.state === "never") return t("presentation.endpoints_page.never_synced");
  if (d.state === "stale") return [t("presentation.endpoints_page.out_of_date"), seen, failed].filter(Boolean).join(" · ");
  if (d.state === "failed") return [failed || t("presentation.endpoints_page.sync_failed"), seen].filter(Boolean).join(" · ");
  return seen;
}

/** What the model is known to support; "Unknown" when the provider said nothing and the owner did not either. */
function capabilityText(m: EndpointModel): string {
  const c = m.capabilities;
  if (c.tools === null && c.images === null && c.thinking === null) return t("presentation.model_api_page.unknown");
  const on = [c.tools === true ? t("presentation.model_api_page.tools") : "", c.images === true ? t("presentation.model_api_page.images") : "", c.thinking === true ? t("presentation.model_api_page.thinking") : ""].filter(Boolean);
  return on.length === 0 ? t("presentation.model_api_page.text_only") : on.join(", ");
}

const effortText = (m: EndpointModel): string => m.effort.support === "levels" ? t("presentation.endpoints_page.effort_levels", { levels: m.effort.levels.map((l) => plain(l, 32)).join(", ") })
  : m.effort.support === "unsupported" ? t("presentation.endpoints_page.no_effort") : t("presentation.endpoints_page.provider_default_effort");

const sourceText = (m: EndpointModel): string => m.source === "manual" ? t("presentation.model_api_page.source_added") : m.source === "override" ? t("presentation.model_api_page.source_changed") : t("presentation.model_api_page.source_provider");

// ------------------------------------------------------------------------------------------------ one profile

/** What the editor and the gateway say about one secret: saved here, sent there. Never the value. */
function keyState(st: UiState, hasOnGateway: boolean, storageKey: string): { label: string; tone: Tone } {
  if (hasOnGateway) return { label: t("presentation.model_api_page.saved_and_sent"), tone: "ok" };
  return isSaved(st, storageKey) ? { label: t("presentation.model_api_page.saved_not_sent_yet"), tone: "warn" } : { label: t("presentation.model_api_page.no_key"), tone: "warn" };
}

function accountRow(st: UiState, e: Endpoint, a: EndpointAccount): GridRow {
  const k = keyState(st, a.hasKey, keyOfAccount(e.id, a.label));
  const h = a.health;
  const health = !a.hasKey || h.state === "nokey" ? { text: t("presentation.model_api_page.unusable_without_a_key"), tone: "warn" as const }
    : h.state === "healthy" ? { text: t("presentation.model_api_page.healthy"), tone: "ok" as const, icon: "pass" }
    : h.state === "cooling" ? { text: h.untilMs === null ? t("presentation.model_api_page.cooling_down") : t("presentation.model_api_page.cooling_down_for", { time: agoBare(Math.max(0, h.untilMs - st.now)) }), tone: "warn" as const, icon: "watch" }
    : { text: h.reason !== "" ? t("presentation.model_api_page.disabled_by_the_gateway_because", { reason: plain(h.reason, 120) }) : t("presentation.model_api_page.disabled_by_the_gateway"), tone: "error" as const, icon: "error" };
  const target = `${e.id}:${a.label}`;
  return {
    id: `account.${e.id}.${a.label}`,
    cells: [
      { text: t("presentation.model_api_page.account_up_to", { label: plain(a.label, 40), max: a.maxConcurrent }), strong: true },
      { text: k.label, tone: k.tone },
      { ...health, text: h.inFlight > 0 && a.hasKey ? `${health.text} · ${t("presentation.model_api_page.in_flight_of_max", { inFlight: h.inFlight })}` : health.text },
      { text: a.hasKey ? discoveryText(st, a) : "", ...(a.discovery.state === "failed" ? { tone: "error" as const } : a.discovery.state === "stale" ? { tone: "warn" as const } : {}) },
    ],
    actions: [
      { label: a.hasKey ? t("presentation.model_api_page.replace_key") : t("presentation.model_api_page.set_key"), icon: "key", action: "models.account.setKey", target },
      { label: t("presentation.model_api_page.remove_key"), icon: "trash", action: "models.account.removeKey", target, danger: true, ...(!a.hasKey && !isSaved(st, keyOfAccount(e.id, a.label)) ? { disabledReason: t("presentation.model_api_page.there_is_no_key_to_remove") } : {}) },
      { label: t("presentation.endpoints_page.change_limit"), icon: "dashboard", action: "models.account.setLimit", target },
      { label: t("presentation.model_api_page.remove_account"), icon: "close", action: "models.account.remove", target, danger: true },
    ],
  };
}

function modelRow(e: Endpoint, m: EndpointModel): GridRow {
  const target = modelWire(e.id, m.id);
  return {
    id: `model.${m.id}`,
    cells: [
      { text: plain(m.id, 120), strong: true },
      { text: sourceText(m) },
      { text: effortText(m) },
      { text: m.contextWindow === null && m.maxOutput === null ? "" : `${m.contextWindow === null ? "?" : count(m.contextWindow)} / ${m.maxOutput === null ? "?" : count(m.maxOutput)}` },
      { text: capabilityText(m) },
    ],
    actions: [
      { label: t("presentation.endpoints_page.edit_model"), icon: "edit", action: "models.model.edit", target },
      { label: t("presentation.endpoints_page.remove_model"), icon: "trash", action: "models.model.remove", target, danger: true },
    ],
  };
}

function modelSummary(st: UiState, e: Endpoint): string {
  const manual = e.models.filter((m) => m.source === "manual").length;
  const latest = e.accounts.reduce<number | null>((t0, a) => (a.discovery.fetchedAtMs !== null && (t0 === null || a.discovery.fetchedAtMs > t0) ? a.discovery.fetchedAtMs : t0), null);
  return [
    latest === null ? t("presentation.endpoints_page.never_synced") : t("presentation.endpoints_page.synced_ago", { ago: agoBare(Math.max(0, st.now - latest)) }),
    t("presentation.endpoints_page.from_the_api_and_added", { provider: e.models.length - manual, manual }),
  ].join(" · ");
}

function profileBlocks(st: UiState, e: Endpoint): Block[] {
  const s = st.endpoints!;
  const template = e.template ?? undefined;
  const blocks: Block[] = [
    { t: "heading", text: nameOf(e), level: 3 },
    { t: "status", status: profileBadge(st, e) },
    { t: "facts", items: [
      { k: t("presentation.endpoints_page.provider"), v: template ? plain(template.label, 80) : t("presentation.endpoints_page.no_saved_provider") },
      { k: t("presentation.model_api_page.protocol"), v: FAMILY_LABEL(e.family) },
      { k: t("presentation.model_api_page.address"), v: plain(e.baseUrl, 300) },
      { k: t("presentation.model_api_page.timeout"), v: t("presentation.model_api_page.seconds", { seconds: Math.round(e.timeoutMs / 1000) }) },
      { k: t("presentation.model_api_page.extra_headers"), v: e.headers.length === 0 ? t("common.none_2") : e.headers.map((h) => `${plain(h.name, 64)} (${keyState(st, h.hasSecret, keyOfHeader(e.id, h.name)).label})`).join(", ") },
    ] },
    { t: "buttons", label: t("presentation.model_api_page.endpoint_actions_of", { endpoint: plain(e.id, 48) }), items: [
      { label: t("presentation.endpoints_page.edit_profile"), icon: "edit", action: "models.endpoint.edit", target: e.id },
      { label: t("presentation.model_api_page.test_the_endpoint"), icon: "beaker", action: "models.endpoint.test", target: e.id },
      { label: t("presentation.endpoints_page.extra_headers_button"), icon: "settings", action: "models.endpoint.headers", target: e.id },
      { label: t("presentation.endpoints_page.remove_profile"), icon: "trash", action: "models.endpoint.remove", target: e.id, danger: true },
    ] },
    { t: "heading", text: t("presentation.endpoints_page.accounts_count", { count: e.accounts.length }), level: 2, link: { label: t("presentation.model_api_page.add_an_account"), icon: "account", action: "models.endpoint.addAccount", target: e.id } },
    { t: "grid", label: t("presentation.model_api_page.accounts_of", { endpoint: plain(e.id, 48) }), pagination: false, compact: true,
      head: [t("presentation.model_api_page.account"), t("presentation.model_api_page.api_key"), t("presentation.model_api_page.health"), t("presentation.endpoints_page.models_synced")],
      rows: e.accounts.map((a) => accountRow(st, e, a)),
      empty: { title: t("presentation.model_api_page.no_account_yet"), text: t("presentation.model_api_page.add_an_account_to_give_this_endpoint_a_key") } },
    { t: "heading", text: t("presentation.endpoints_page.models_count", { count: e.models.length }), level: 2, link: nav(t("presentation.endpoints_page.configure_routing"), "arrow-swap", "routing") },
    { t: "text", small: true, text: modelSummary(st, e) },
    { t: "buttons", label: t("presentation.endpoints_page.model_actions"), items: [
      { label: t("presentation.endpoints_page.refresh_models"), icon: "sync", action: "models.endpoint.discover", target: e.id, ...(e.accounts.some((a) => a.hasKey) ? {} : { disabledReason: t("presentation.endpoints_page.add_a_key_first") }) },
      { label: t("presentation.model_api_page.add_a_model"), icon: "add", action: "models.endpoint.addModel", target: e.id },
    ] },
    { t: "grid", label: t("presentation.model_api_page.models_of", { endpoint: plain(e.id, 48) }),
      head: [t("presentation.model_api_page.model"), t("presentation.model_api_page.source"), t("presentation.endpoints_page.effort"), t("presentation.model_api_page.context_and_answer"), t("presentation.model_api_page.capabilities")],
      rows: e.models.map((m) => modelRow(e, m)),
      empty: { title: t("presentation.model_api_page.no_model_yet"), text: modelsNote() } },
  ];
  // A profile made from a provider that was changed or removed since keeps its own copy of the address.
  const live = template ? providersOf(s).find((p) => p.id === template.id) : undefined;
  if (template && (!live || live.baseUrl !== template.baseUrl || live.family !== template.family)) blocks.splice(3, 0, { t: "text", small: true, text: t("presentation.endpoints_page.keeps_its_own_address") });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ the section

const profileRow = (st: UiState, e: Endpoint, selected: boolean): Row => ({
  id: `profile.${e.id}`,
  icon: "server-environment",
  title: nameOf(e),
  text: t("presentation.endpoints_page.models_and_accounts", { models: e.models.length, accounts: e.accounts.length }),
  status: profileBadge(st, e),
  go: nav(nameOf(e), "chevron-right", `open:${e.id}`),
  ...(selected ? { selected: true } : {}),
});

function notices(st: UiState): Block[] {
  const blocks: Block[] = [];
  const issues = st.endpointSecrets?.issues ?? [];
  if (issues.length > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.model_api_page.a_key_or_header_value_was_not_sent"), text: issues.map((i) => `${plain(i.what, 120)}: ${plain(i.why, 200)}`).join("\n") });
  const left = st.endpointSecrets?.orphans?.length ?? 0;
  if (left > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.endpoints_page.leftover_secrets", { count: left }), text: t("presentation.endpoints_page.a_removed_profile_left_secrets"), actions: [{ label: t("presentation.endpoints_page.delete_them_again"), icon: "sync", action: "models.cleanup.retry" }] });
  return blocks;
}

function providerPanel(s: EndpointsState, view: EndpointsView): Block[] {
  const custom = providersOf(s).filter((p) => !p.builtIn);
  const picked = view.template === undefined ? undefined : custom.find((p) => p.id === view.template);
  const list: Block[] = [
    { t: "rows", label: t("presentation.endpoints_page.saved_providers"), items: custom.map((p): Row => ({
      id: `provider.${p.id}`, icon: "server-environment", title: plain(p.label, 80),
      text: p.profiles.length === 0 ? t("presentation.endpoints_page.no_profile_yet") : t("presentation.endpoints_page.profiles_using_it", { count: p.profiles.length }),
      go: nav(plain(p.label, 80), "chevron-right", `templates:${p.id}`), ...(p.id === picked?.id ? { selected: true } : {}),
    })), empty: { title: t("presentation.endpoints_page.no_saved_provider_yet"), text: t("presentation.endpoints_page.built_in_providers_are_always_offered") } },
    { t: "buttons", label: t("presentation.endpoints_page.provider_actions"), items: [{ label: t("presentation.endpoints_page.add_gateway"), icon: "add", action: "models.template.add" }] },
  ];
  const detail: Block[] = !picked ? [] : [
    { t: "heading", text: plain(picked.label, 80), level: 3 },
    { t: "facts", items: [
      { k: t("presentation.model_api_page.protocol"), v: FAMILY_LABEL(picked.family) },
      { k: t("presentation.model_api_page.address"), v: plain(picked.baseUrl, 300) },
    ] },
    { t: "buttons", label: t("presentation.endpoints_page.provider_actions"), items: [
      { label: t("presentation.endpoints_page.edit_gateway"), icon: "edit", action: "models.template.edit", target: picked.id },
      { label: t("presentation.endpoints_page.create_a_profile_from_it"), icon: "add", action: "models.endpoint.addFrom", target: picked.id },
      { label: t("presentation.endpoints_page.remove_provider"), icon: "trash", action: "models.template.remove", target: picked.id, danger: true },
    ] },
  ];
  return [
    { t: "heading", text: t("presentation.endpoints_page.custom_gateways"), level: 2, link: nav(t("presentation.endpoints_page.back_to_profiles"), "arrow-left", "list") },
    { t: "split", label: t("presentation.endpoints_page.saved_providers"), primary: list, detail, ...(picked ? { detailKey: picked.id } : {}) },
  ];
}

export function endpointsBlocks(st: UiState, view: EndpointsView): Block[] {
  const blocks: Block[] = [];
  blocks.push(...notices(st));
  const s = st.endpoints;
  if (!s) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.endpointsError ? "warning" : "sync", title: st.endpointsError ? t("presentation.model_api_page.model_endpoints_unavailable") : t("common.checking"), ...(st.endpointsError ? { text: plain(st.endpointsError, 240) } : {}) });
    return blocks;
  }
  if (st.endpointsError) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.endpoints_page.disconnected_showing_last_known"), text: plain(st.endpointsError, 240) });
  if (view.panel === "templates") return [...blocks, ...providerPanel(s, view)];
  const selected = s.endpoints.find((e) => e.id === view.id);
  blocks.push({ t: "text", small: true, text: secretNote() });
  blocks.push({ t: "buttons", label: t("presentation.endpoints_page.profile_actions"), items: [
    { label: t("presentation.endpoints_page.add_profile"), icon: "add", action: "models.endpoint.add", primary: true },
    nav(t("presentation.endpoints_page.manage_providers"), "gear", "templates"),
    nav(t("presentation.endpoints_page.configure_routing"), "arrow-swap", "routing"),
  ] });
  // A list the gateway could not read is not an empty one.
  if (s.endpoints.length === 0 && s.fault !== null) return blocks;
  if (s.endpoints.length === 0) {
    blocks.push({ t: "banner", tone: "neutral", icon: "server-environment", title: t("presentation.model_api_page.no_model_endpoint_yet"), text: t("presentation.model_api_page.an_endpoint_is_an_api_address_with_one_or_more_accounts_and_the_models_it_serves") });
    return blocks;
  }
  blocks.push({
    t: "split",
    label: t("presentation.endpoints_page.profiles"),
    primary: [{ t: "rows", label: t("presentation.endpoints_page.profiles"), items: s.endpoints.map((e) => profileRow(st, e, e.id === selected?.id)) }],
    detail: selected ? profileBlocks(st, selected) : [],
    ...(selected ? { detailKey: selected.id } : {}),
  });
  return blocks;
}
