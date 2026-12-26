// The Model endpoints section and the Model API rows that lead to it: profiles (runnable), saved providers (addresses without a
// key), accounts (keys) and models. Free of `vscode`; the page only shows these blocks and sends back an id the host checks.
import { t } from "../../i18n.js";
import { FAMILIES, FAMILY_LABEL, ENDPOINT_ID, modelsNote, secretNote, type BackendInfo, type Endpoint, type EndpointAccount, type EndpointModel, type EndpointsState } from "../backends.js";
import { keyOfAccount, keyOfHeader } from "../endpoint-credentials.js";
import type { UiState } from "../models.js";
import { providersOf } from "../profile-flow.js";
import type { Button } from "./actions.js";
import type { Badge, Block, GridRow, Row, Tone } from "./blocks.js";
import { agoBare, plain, providerName } from "./copy.js";

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const count = (n: number): string => n.toLocaleString("en-US");

// ------------------------------------------------------------------------------------------------ where the page is

/** Which part of the Model endpoints section is open. `from` is the backend the reader came from, so they can go back. */
export interface EndpointsView {
  panel?: "create" | "templates" | undefined;
  /** The open profile. */
  id?: string | undefined;
  /** The provider a new profile starts from, or the saved provider being edited (`new` for a new one). */
  template?: string | undefined;
  from?: string | undefined;
}

export const NEW_PROVIDER = "new";

const nav = (label: string, icon: string, target: string): Button => ({ label, icon, action: "ui.endpoints.nav", target });

/**
 * The page state after a press on a link of this section, or undefined when the target names something that is not there.
 * `list`, `create[:provider]`, `templates[:provider|new]`, `open:profile`, `routing`, `back`, each optionally after `from:backend:`.
 */
export function applyEndpointsNav(target: string, st: UiState, view: EndpointsView): { backendsTab: "endpoints" | "routing" | "backends"; endpointsView: EndpointsView } | undefined {
  let from = view.from;
  let rest = target;
  if (rest.startsWith("from:")) {
    const [, backend = "", ...tail] = rest.split(":");
    if (!st.managed?.backends.some((b) => b.id === backend)) return undefined;
    from = backend;
    rest = tail.join(":");
  }
  const at = rest.indexOf(":");
  const word = at < 0 ? rest : rest.slice(0, at);
  const id = at < 0 ? undefined : rest.slice(at + 1);
  if (id !== undefined && !ENDPOINT_ID.test(id)) return undefined;
  const providers = st.endpoints ? providersOf(st.endpoints) : [];
  const keep = from === undefined ? {} : { from };
  switch (word) {
    case "list": return { backendsTab: "endpoints", endpointsView: { ...keep } };
    case "create": return id === undefined || providers.some((p) => p.id === id) ? { backendsTab: "endpoints", endpointsView: { ...keep, panel: "create", template: id } } : undefined;
    case "templates": return id === undefined || id === NEW_PROVIDER || providers.some((p) => p.id === id && !p.builtIn) ? { backendsTab: "endpoints", endpointsView: { ...keep, panel: "templates", template: id } } : undefined;
    case "open": return id !== undefined && st.endpoints?.endpoints.some((e) => e.id === id) ? { backendsTab: "endpoints", endpointsView: { ...keep, id } } : undefined;
    case "routing": return { backendsTab: "routing", endpointsView: { ...keep } };
    case "back": return { backendsTab: "backends", endpointsView: { ...keep } };
    default: return undefined;
  }
}

// ------------------------------------------------------------------------------------------------ states in words

const isSaved = (st: UiState, key: string): boolean => st.endpointSecrets?.saved.includes(key) === true;
const nameOf = (e: Endpoint): string => plain(e.label !== "" ? e.label : e.id, 80);
const modelTotal = (endpoints: readonly Endpoint[]): number => endpoints.reduce((n, e) => n + e.models.length, 0);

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
  if (c.tools === null && c.images === null && c.thinking === null) return t("presentation.backends_page.unknown");
  const on = [c.tools === true ? t("presentation.backends_page.tools") : "", c.images === true ? t("presentation.backends_page.images") : "", c.thinking === true ? t("presentation.backends_page.thinking") : ""].filter(Boolean);
  return on.length === 0 ? t("presentation.backends_page.text_only") : on.join(", ");
}

const effortText = (m: EndpointModel): string => m.effort.support === "levels" ? t("presentation.endpoints_page.effort_levels", { levels: m.effort.levels.map((l) => plain(l, 32)).join(", ") })
  : m.effort.support === "unsupported" ? t("presentation.endpoints_page.no_effort") : t("presentation.endpoints_page.provider_default_effort");

const sourceText = (m: EndpointModel): string => m.source === "manual" ? t("presentation.backends_page.source_added") : m.source === "override" ? t("presentation.backends_page.source_changed") : t("presentation.backends_page.source_provider");

// ------------------------------------------------------------------------------------------------ one profile

/** What the editor and the gateway say about one secret: saved here, sent there. Never the value. */
function keyState(st: UiState, hasOnGateway: boolean, storageKey: string): { label: string; tone: Tone } {
  if (hasOnGateway) return { label: t("presentation.backends_page.saved_and_sent"), tone: "ok" };
  return isSaved(st, storageKey) ? { label: t("presentation.backends_page.saved_not_sent_yet"), tone: "warn" } : { label: t("presentation.backends_page.no_key"), tone: "warn" };
}

function accountRow(st: UiState, e: Endpoint, a: EndpointAccount): GridRow {
  const k = keyState(st, a.hasKey, keyOfAccount(e.id, a.label));
  const h = a.health;
  const health = !a.hasKey || h.state === "nokey" ? { text: t("presentation.backends_page.unusable_without_a_key"), tone: "warn" as const }
    : h.state === "healthy" ? { text: t("presentation.backends_page.healthy"), tone: "ok" as const, icon: "pass" }
    : h.state === "cooling" ? { text: h.untilMs === null ? t("presentation.backends_page.cooling_down") : t("presentation.backends_page.cooling_down_for", { time: agoBare(Math.max(0, h.untilMs - st.now)) }), tone: "warn" as const, icon: "watch" }
    : { text: h.reason !== "" ? t("presentation.backends_page.disabled_by_the_gateway_because", { reason: plain(h.reason, 120) }) : t("presentation.backends_page.disabled_by_the_gateway"), tone: "error" as const, icon: "error" };
  const target = `${e.id}:${a.label}`;
  return {
    id: `account.${e.id}.${a.label}`,
    cells: [
      { text: t("presentation.backends_page.account_up_to", { label: plain(a.label, 40), max: a.maxConcurrent }), strong: true },
      { text: k.label, tone: k.tone },
      { ...health, text: h.inFlight > 0 && a.hasKey ? `${health.text} · ${t("presentation.backends_page.in_flight_of_max", { inFlight: h.inFlight })}` : health.text },
      { text: a.hasKey ? discoveryText(st, a) : "", ...(a.discovery.state === "failed" ? { tone: "error" as const } : a.discovery.state === "stale" ? { tone: "warn" as const } : {}) },
    ],
    actions: [
      { label: a.hasKey ? t("presentation.backends_page.replace_key") : t("presentation.backends_page.set_key"), icon: "key", action: "backends.account.setKey", target },
      { label: t("presentation.backends_page.remove_key"), icon: "trash", action: "backends.account.removeKey", target, danger: true, ...(!a.hasKey && !isSaved(st, keyOfAccount(e.id, a.label)) ? { disabledReason: t("presentation.backends_page.there_is_no_key_to_remove") } : {}) },
      { label: t("presentation.backends_page.remove_account"), icon: "close", action: "backends.account.remove", target, danger: true },
    ],
  };
}

function modelRow(m: EndpointModel): GridRow {
  return {
    id: `model.${m.id}`,
    cells: [
      { text: plain(m.id, 120), strong: true },
      { text: sourceText(m) },
      { text: effortText(m) },
      { text: m.contextWindow === null && m.maxOutput === null ? "" : `${m.contextWindow === null ? "?" : count(m.contextWindow)} / ${m.maxOutput === null ? "?" : count(m.maxOutput)}` },
      { text: capabilityText(m) },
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
      { k: t("presentation.backends_page.protocol"), v: FAMILY_LABEL(e.family) },
      { k: t("presentation.backends_page.address"), v: plain(e.baseUrl, 300) },
      { k: t("presentation.backends_page.timeout"), v: t("presentation.backends_page.seconds", { seconds: Math.round(e.timeoutMs / 1000) }) },
      { k: t("presentation.backends_page.extra_headers"), v: e.headers.length === 0 ? t("common.none_2") : e.headers.map((h) => `${plain(h.name, 64)} (${keyState(st, h.hasSecret, keyOfHeader(e.id, h.name)).label})`).join(", ") },
    ] },
    { t: "buttons", label: t("presentation.backends_page.endpoint_actions_of", { endpoint: plain(e.id, 48) }), items: [
      { label: t("presentation.endpoints_page.edit_profile"), icon: "edit", action: "backends.endpoint.edit", target: e.id },
      { label: t("presentation.backends_page.test_the_endpoint"), icon: "beaker", action: "backends.endpoint.test", target: e.id },
      { label: t("presentation.endpoints_page.remove_profile"), icon: "trash", action: "backends.endpoint.remove", target: e.id, danger: true },
    ] },
    { t: "heading", text: t("presentation.endpoints_page.accounts_count", { count: e.accounts.length }), level: 2, link: { label: t("presentation.backends_page.add_an_account"), icon: "account", action: "backends.endpoint.addAccount", target: e.id } },
    { t: "grid", label: t("presentation.backends_page.accounts_of", { endpoint: plain(e.id, 48) }), pagination: false, compact: true,
      head: [t("presentation.backends_page.account"), t("presentation.backends_page.api_key"), t("presentation.backends_page.health"), t("presentation.endpoints_page.models_synced")],
      rows: e.accounts.map((a) => accountRow(st, e, a)),
      empty: { title: t("presentation.backends_page.no_account_yet"), text: t("presentation.backends_page.add_an_account_to_give_this_endpoint_a_key") } },
    { t: "heading", text: t("presentation.endpoints_page.models_count", { count: e.models.length }), level: 2, link: nav(t("presentation.endpoints_page.configure_routing"), "arrow-swap", "routing") },
    { t: "text", small: true, text: modelSummary(st, e) },
    { t: "buttons", label: t("presentation.endpoints_page.model_actions"), items: [
      { label: t("presentation.endpoints_page.refresh_models"), icon: "sync", action: "backends.endpoint.discover", target: e.id, ...(e.accounts.some((a) => a.hasKey) ? {} : { disabledReason: t("presentation.endpoints_page.add_a_key_first") }) },
      { label: t("presentation.backends_page.add_a_model"), icon: "add", action: "backends.endpoint.addModel", target: e.id },
    ] },
    { t: "grid", label: t("presentation.backends_page.models_of", { endpoint: plain(e.id, 48) }),
      head: [t("presentation.backends_page.model"), t("presentation.backends_page.source"), t("presentation.endpoints_page.effort"), t("presentation.backends_page.context_and_answer"), t("presentation.backends_page.capabilities")],
      rows: e.models.map(modelRow),
      empty: { title: t("presentation.backends_page.no_model_yet"), text: modelsNote() } },
  ];
  // A profile made from a provider that was changed or removed since keeps its own copy of the address.
  const live = template ? providersOf(s).find((p) => p.id === template.id) : undefined;
  if (template && (!live || live.baseUrl !== template.baseUrl || live.family !== template.family)) blocks.splice(3, 0, { t: "text", small: true, text: t("presentation.endpoints_page.keeps_its_own_address") });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ the section

const profileRow = (st: UiState, e: Endpoint, target: string, selected: boolean): Row => ({
  id: `profile.${e.id}`,
  icon: "server-environment",
  title: nameOf(e),
  text: t("presentation.endpoints_page.models_and_accounts", { models: e.models.length, accounts: e.accounts.length }),
  status: profileBadge(st, e),
  go: nav(nameOf(e), "chevron-right", target),
  ...(selected ? { selected: true } : {}),
});

function notices(st: UiState): Block[] {
  const blocks: Block[] = [];
  const issues = st.endpointSecrets?.issues ?? [];
  if (issues.length > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.backends_page.a_key_or_header_value_was_not_sent"), text: issues.map((i) => `${plain(i.what, 120)}: ${plain(i.why, 200)}`).join("\n") });
  const left = st.endpointSecrets?.orphans?.length ?? 0;
  if (left > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.endpoints_page.leftover_secrets", { count: left }), text: t("presentation.endpoints_page.a_removed_profile_left_secrets"), actions: [{ label: t("presentation.endpoints_page.delete_them_again"), icon: "sync", action: "backends.cleanup.retry" }] });
  return blocks;
}

function providerPanel(s: EndpointsState, view: EndpointsView): Block[] {
  const custom = providersOf(s).filter((p) => !p.builtIn);
  const picked = view.template === undefined ? undefined : custom.find((p) => p.id === view.template);
  const editing = picked !== undefined || view.template === NEW_PROVIDER;
  const list: Block[] = [
    { t: "rows", label: t("presentation.endpoints_page.saved_providers"), items: custom.map((p): Row => ({
      id: `provider.${p.id}`, icon: "server-environment", title: plain(p.label, 80),
      text: p.profiles.length === 0 ? t("presentation.endpoints_page.no_profile_yet") : t("presentation.endpoints_page.profiles_using_it", { count: p.profiles.length }),
      go: nav(plain(p.label, 80), "chevron-right", `templates:${p.id}`), ...(p.id === picked?.id ? { selected: true } : {}),
    })), empty: { title: t("presentation.endpoints_page.no_saved_provider_yet"), text: t("presentation.endpoints_page.built_in_providers_are_always_offered") } },
    { t: "buttons", label: t("presentation.endpoints_page.provider_actions"), items: [nav(t("presentation.endpoints_page.add_gateway"), "add", `templates:${NEW_PROVIDER}`)] },
  ];
  const detail: Block[] = !editing ? [] : [{
    t: "providerForm",
    id: picked?.id ?? "",
    label: picked?.label ?? "",
    family: picked?.family ?? "openai-chat",
    baseUrl: picked?.baseUrl ?? "",
    families: FAMILIES.map((f) => ({ value: f, label: FAMILY_LABEL(f) })),
    ...(picked ? { remove: { label: t("presentation.endpoints_page.remove_provider"), icon: "trash", action: "backends.template.remove" as const, target: picked.id, danger: true }, createProfile: nav(t("presentation.endpoints_page.create_a_profile_from_it"), "add", `create:${picked.id}`) } : {}),
  }];
  return [
    { t: "heading", text: t("presentation.endpoints_page.custom_gateways"), level: 2, link: nav(t("presentation.endpoints_page.back_to_profiles"), "arrow-left", "list") },
    { t: "split", label: t("presentation.endpoints_page.saved_providers"), primary: list, detail, ...(editing ? { detailKey: view.template! } : {}) },
  ];
}

export function endpointsBlocks(st: UiState, view: EndpointsView): Block[] {
  const blocks: Block[] = [];
  if (view.from !== undefined) blocks.push({ t: "buttons", label: t("presentation.endpoints_page.where_you_came_from"), items: [nav(t("presentation.endpoints_page.back_to_backend", { backend: providerName(view.from) }), "arrow-left", "back")] });
  blocks.push(...notices(st));
  const s = st.endpoints;
  if (!s) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.endpointsError ? "warning" : "sync", title: st.endpointsError ? t("presentation.backends_page.model_endpoints_unavailable") : t("common.checking"), ...(st.endpointsError ? { text: plain(st.endpointsError, 240) } : {}) });
    return blocks;
  }
  if (st.endpointsError) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.endpoints_page.disconnected_showing_last_known"), text: plain(st.endpointsError, 240) });
  if (view.panel === "create") {
    blocks.push({
      t: "endpointCreate",
      providers: providersOf(s).map((p) => ({ id: p.id, label: plain(p.label, 80), family: p.family, baseUrl: plain(p.baseUrl, 2048), builtIn: p.builtIn })),
      ...(view.template !== undefined ? { selected: view.template } : {}),
      cancel: nav(t("presentation.endpoints_page.cancel"), "close", view.from !== undefined ? "back" : "list"),
      custom: nav(t("presentation.endpoints_page.custom_gateway"), "add", `templates:${NEW_PROVIDER}`),
      manage: nav(t("presentation.endpoints_page.manage_providers"), "gear", "templates"),
    });
    return blocks;
  }
  if (view.panel === "templates") return [...blocks, ...providerPanel(s, view)];
  const selected = s.endpoints.find((e) => e.id === view.id);
  blocks.push({ t: "text", small: true, text: secretNote() });
  blocks.push({ t: "buttons", label: t("presentation.endpoints_page.profile_actions"), items: [
    { ...nav(t("presentation.endpoints_page.add_profile"), "add", "create"), primary: true },
    nav(t("presentation.endpoints_page.manage_providers"), "gear", "templates"),
    nav(t("presentation.endpoints_page.configure_routing"), "arrow-swap", "routing"),
  ] });
  if (s.endpoints.length === 0) {
    blocks.push({ t: "banner", tone: "neutral", icon: "server-environment", title: t("presentation.backends_page.no_model_endpoint_yet"), text: t("presentation.backends_page.an_endpoint_is_an_api_address_with_one_or_more_accounts_and_the_models_it_serves") });
    return blocks;
  }
  blocks.push({
    t: "split",
    label: t("presentation.endpoints_page.profiles"),
    primary: [{ t: "rows", label: t("presentation.endpoints_page.profiles"), items: s.endpoints.map((e) => profileRow(st, e, `open:${e.id}`, e.id === selected?.id)) }],
    detail: selected ? profileBlocks(st, selected) : [],
    ...(selected ? { detailKey: selected.id } : {}),
  });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ the Model API row on the Backends tab

/** The second line of the Model API row: how much is configured, or what is wrong with knowing. */
export function modelApiSummary(st: UiState): string {
  const s = st.endpoints;
  if (!s) return st.endpointsError ? t("presentation.backends_page.model_endpoints_unavailable") : t("common.checking");
  if (s.endpoints.length === 0) return t("presentation.endpoints_page.no_profile_yet");
  const stale = s.endpoints.some((e) => e.accounts.some((a) => a.discovery.state === "stale"));
  return [
    t("presentation.endpoints_page.profiles_and_models", { profiles: s.endpoints.length, models: modelTotal(s.endpoints) }),
    ...(st.endpointsError ? [t("presentation.endpoints_page.disconnected")] : []),
    ...(stale ? [t("presentation.endpoints_page.out_of_date")] : []),
  ].join(" · ");
}

/** The link at the end of the Model API row: the endpoints, or the way to make the first profile. */
export function modelApiLink(st: UiState, b: BackendInfo): Button {
  return st.endpoints && st.endpoints.endpoints.length === 0
    ? nav(t("presentation.endpoints_page.add_profile"), "add", `from:${b.id}:create`)
    : nav(t("presentation.endpoints_page.model_endpoints"), "link-external", `from:${b.id}:list`);
}

/** Inside the opened Model API row: its profiles, and the ways to the profile, the providers and the routing. */
export function modelApiProfiles(st: UiState, b: BackendInfo): Block[] {
  const s = st.endpoints;
  if (!s) return [];
  return [
    { t: "rows", label: t("presentation.endpoints_page.profiles"), items: s.endpoints.map((e) => profileRow(st, e, `from:${b.id}:open:${e.id}`, false)), empty: { title: t("presentation.endpoints_page.no_profile_yet"), text: t("presentation.backends_page.an_endpoint_is_an_api_address_with_one_or_more_accounts_and_the_models_it_serves") } },
    { t: "buttons", label: t("presentation.endpoints_page.profile_actions"), items: [
      nav(t("presentation.endpoints_page.add_profile"), "add", `from:${b.id}:create`),
      nav(t("presentation.endpoints_page.manage_providers"), "gear", `from:${b.id}:templates`),
      nav(t("presentation.endpoints_page.configure_routing"), "arrow-swap", `from:${b.id}:routing`),
    ] },
  ];
}
