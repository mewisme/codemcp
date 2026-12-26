// The Connections page: how an MCP client or a hosted service reaches CodeMCP. One row per transport (OpenAI Secure Tunnel,
// Cloudflare Named, Cloudflare Quick, Local MCP) with its real state, and one detail screen each with the form that edits it.
// Sign-in for MCP clients (OAuth) is not here: it lives under Authentication. Every state word comes from the gateway's own
// answer; nothing is shown as verified that was only configured.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import type { CfSlotView } from "../cloudflare.js";
import type { Button } from "./actions.js";
import type { Block, Forms, PageHead, Row } from "./blocks.js";
import { integrationStateWord, plain } from "./copy.js";
import { mcpExposureBlocks } from "./mcp-mode-blocks.js";
import { localAuthOf, noAuthBanner } from "./oauth-page.js";
import { connectionSummaries, type Summary } from "./selectors.js";

export const CONN_TABS = ["overview", "openai", "named", "quick", "local"] as const;
export type ConnTab = (typeof CONN_TABS)[number];
export const isConnTab = (v: unknown): v is ConnTab => typeof v === "string" && (CONN_TABS as readonly string[]).includes(v);
export const tabLabel = (conn: ConnTab): string => (conn === "overview" ? t("common.overview") : conn === "openai" ? t("presentation.connections_page.openai") : conn === "named" ? t("presentation.connections_page.cloudflare_named") : conn === "quick" ? t("presentation.connections_page.cloudflare_quick") : t("common.local_mcp"));

/** The forms a tab edits (the host resolves exactly these while the tab is shown). */
export const FORM_OF_TAB: Partial<Record<ConnTab, string>> = { openai: "connection.openai", named: "connection.named", local: "connection.local" };

/** The Dashboard route example. A hint for the Cloudflare Dashboard only: the native connector answers requests in the gateway and never dials it. */
export const DASHBOARD_SERVICE_HINT = "http://127.0.0.1:53138";

const tabs = (tab: ConnTab): Block => ({ t: "filters", tabs: true, label: t("presentation.connections_page.connections"), items: CONN_TABS.map((id) => ({ label: tabLabel(id), action: "ui.connections.tab" as const, target: id, active: id === tab })) });

function banner(s: Summary | undefined): Block[] {
  return s ? [{ t: "banner", tone: s.tone, icon: s.icon, title: `${s.title}: ${s.status}`, ...(s.detail ? { text: s.detail } : {}) }] : [];
}

/** The word for the Named Tunnel's real state, kept apart from "the public app works": the connector can be ready while nothing was tried end to end. */
export function namedStateWord(c: { namedEnabled: boolean; hasNamedToken: boolean; blocker?: string | undefined; stale?: boolean | undefined; named: CfSlotView }): string {
  if (c.stale === true && c.named.state === undefined) return t("presentation.connections_page.unavailable_the_gateway_did_not_answer");
  if (!c.namedEnabled) return c.hasNamedToken ? t("presentation.connections_page.configured_off") : t("presentation.connections_page.not_set_up");
  if (c.blocker) return t("presentation.connections_page.needs_attention");
  switch (c.named.state) {
    case "ready": return c.named.routesReady === true ? t("presentation.connections_page.ready_connector_registered_routes_received") : t("presentation.connections_page.waiting_for_remote_configuration");
    case "waiting_for_remote_config": return t("presentation.connections_page.waiting_for_remote_configuration");
    case "auth_failed": return t("presentation.connections_page.auth_failed_token_refused");
    case "failed": return t("presentation.connections_page.unavailable_failed");
    case "retrying": return t("presentation.connections_page.connecting_retrying");
    case "connecting": return t("presentation.connections_page.connecting");
    case "stopping": case "stopped": return t("common.stopped");
    case undefined: return t("presentation.connections_page.configured");
  }
}

export const connectionsHead = (): PageHead => ({ buttons: [{ label: t("presentation.connections_page.mcp_client_sign_in"), icon: "key", route: "authentication" }] });

const TAB_OF_SUMMARY: Record<string, Exclude<ConnTab, "overview">> = { openai: "openai", "cloudflare-named": "named", "cloudflare-quick": "quick", local: "local" };

/** The sentence under the title: what is on here, and how many remote paths need the reader. Built from health, never from words. */
function sentence(local: Summary, remote: Summary[]): string {
  const here = local.health === "connected" ? t("presentation.connections_page.local_access_is_on")
    : local.health === "inactive" ? t("presentation.connections_page.local_access_is_off")
    : local.health === "blocked" ? t("presentation.connections_page.local_access_needs_attention")
    : t("presentation.connections_page.local_access_status", { status: local.status });
  if (remote.length === 0) return here;
  const blocked = remote.filter((s) => s.health === "blocked").length;
  const connected = remote.filter((s) => s.health === "connected").length;
  const there = blocked > 0 ? t("presentation.connections_page.remote_need_attention", { count: blocked })
    : connected > 0 ? t("presentation.connections_page.remote_ready", { count: connected })
    : t("presentation.connections_page.no_remote_connection_is_on");
  return `${here} ${there}`;
}

const detailOf = (s: Summary): string => (s.detail && s.detail.trim().toLowerCase() !== s.status.trim().toLowerCase() ? plain(s.detail, 200) : "");

function connectionRow(s: Summary, tab: ConnTab): Row {
  const local = tab === "local";
  const button = local ? (s.actions.find((a) => a.action === "gateway.copyConnection") ?? s.actions.find((a) => a.action === "localHttp.enable")) : undefined;
  const text = detailOf(s);
  return {
    id: s.id, icon: local ? "terminal" : "cloud", title: s.title, ...(text ? { text } : {}),
    status: { label: s.status, tone: s.tone, icon: s.icon },
    ...(button ? { button: { ...button, primary: false } } : {}),
    go: { label: s.title, action: "ui.connections.tab", target: tab },
  };
}

/** What a failed connection opens in place: the facts the gateway reported, its other actions and the way to its settings. */
function failureDetails(st: UiState, s: Summary, tab: ConnTab, rest: Button[]): Block {
  const c = st.snapshot.cloudflare;
  const o = st.snapshot.openai;
  const facts: { k: string; v: string }[] = [];
  if (tab === "openai" && o) facts.push(
    { k: t("forms.registry.tunnel_id_2"), v: o.tunnelId !== "" ? plain(o.tunnelId, 128) : t("common.not_set") },
    { k: t("forms.registry.api_key"), v: o.hasCredential ? t("presentation.connections_page.stored_never_shown") : t("presentation.connections_page.not_stored") });
  if (tab === "named" && c) {
    facts.push({ k: t("common.state"), v: namedStateWord(c) });
    if (c.named.lastError) facts.push({ k: t("presentation.connections_page.last_connection_error"), v: plain(c.named.lastError, 240) });
  }
  return { t: "disclosure", summary: t("common.details"), blocks: [
    ...(facts.length > 0 ? [{ t: "facts", items: facts } as const] : []),
    { t: "buttons", label: s.title, items: [...rest, { label: t("presentation.connections_page.configure"), icon: "settings-gear", action: "ui.connections.tab", target: tab }] },
  ] };
}

function overview(st: UiState): Block[] {
  const all = connectionSummaries(st.snapshot);
  const local = all.find((s) => s.id === "local")!;
  const remote = all.filter((s) => s.id !== "local");
  // Only the first failure carries the page's one primary button.
  let primaryUsed = localAuthOf(st) === "none";
  const group = (items: Summary[], label: string): Block[] => {
    const out: Block[] = [];
    let rows: Row[] = [];
    const flush = (): void => { if (rows.length > 0) { out.push({ t: "rows", label, items: rows }); rows = []; } };
    for (const s of items) {
      const tab = TAB_OF_SUMMARY[s.id];
      if (!tab) continue;
      if (s.health !== "blocked") { rows.push(connectionRow(s, tab)); continue; }
      flush();
      const recovery = s.actions.find((a) => a.primary === true);
      const rest = s.actions.filter((a) => a !== recovery);
      const lead = recovery !== undefined && !primaryUsed;
      if (lead) primaryUsed = true;
      const detail = detailOf(s);
      out.push({
        t: "card", tone: "error", icon: "warning", title: s.title, text: detail ? `${s.status} · ${detail}` : s.status,
        ...(lead ? { button: recovery } : recovery ? { buttons: [{ ...recovery, primary: false }] } : {}),
        body: [
          { t: "text", text: tab === "local" ? t("presentation.connections_page.clients_cannot_connect_until_it_is_on") : t("presentation.connections_page.the_tunnel_cannot_accept_requests") },
          failureDetails(st, s, tab, rest),
        ],
      });
    }
    flush();
    return out;
  };
  return [
    { t: "text", text: sentence(local, remote) },
    { t: "heading", text: t("presentation.connections_page.on_this_machine"), level: 2 },
    ...group([local], t("presentation.connections_page.on_this_machine")),
    { t: "heading", text: t("presentation.connections_page.remote_access"), level: 2 },
    ...(remote.length > 0 ? group(remote, t("presentation.connections_page.remote_access"))
      : [{ t: "rows", label: t("presentation.connections_page.remote_access"), items: [], empty: { title: t("presentation.connections_page.the_gateway_has_not_reported_its"), text: t("presentation.connections_page.connections_appear_once_the_gateway_is") } } satisfies Block]),
    ...mcpExposureBlocks(st.snapshot),
    { t: "buttons", label: t("presentation.connections_page.related"), layout: "related", items: [{ label: t("presentation.connections_page.accounts"), icon: "account", route: "backends", link: true }] },
  ];
}

function openai(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "openai");
  const o = st.snapshot.openai;
  const blocks: Block[] = [...banner(s)];
  if (o) blocks.push({ t: "facts", items: [
    { k: t("forms.registry.tunnel_id_2"), v: o.tunnelId !== "" ? plain(o.tunnelId, 128) : t("common.not_set") },
    { k: t("forms.registry.api_key"), v: o.hasCredential ? t("presentation.connections_page.stored_never_shown") : t("presentation.connections_page.not_stored") },
    { k: t("presentation.connections_page.connection"), v: o.state ?? (o.enabled ? t("presentation.connections_page.not_reported_yet") : t("common.off")) },
  ] });
  const form = forms.get("connection.openai");
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: t("presentation.connections_page.openai_tunnel_actions"), items: [
    { label: t("presentation.connections_page.test_connection"), icon: "beaker", action: "openai.test", ...(o?.enabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_tunnel_on_and_save") }) },
    { label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect", ...(o?.enabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_tunnel_on_and_save") }) },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.connections_page.the_connection_is_outbound_only_openai") });
  return blocks;
}

function named(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "cloudflare-named");
  const c = st.snapshot.cloudflare;
  const form = forms.get("connection.named");
  const hostField = form?.fields.find((f) => f.id === "cloudflare.named.hostname");
  const configured = typeof hostField?.value === "string" ? hostField.value.trim() : "";
  const blocks: Block[] = [...banner(s)];
  if (c) {
    blocks.push({ t: "facts", items: [
      { k: t("common.state"), v: namedStateWord(c) },
      { k: t("forms.registry.tunnel_token"), v: c.hasNamedToken ? t("presentation.connections_page.stored_never_shown") : t("presentation.connections_page.not_stored") },
      { k: t("presentation.connections_page.cloudflare_region"), v: c.named.edgeLocation !== undefined ? plain(c.named.edgeLocation, 40) : t("common.not_connected") },
      { k: t("presentation.connections_page.route_configuration_from_cloudflare"), v: c.named.routesReady === true ? t("presentation.activity_page.received") : t("presentation.connections_page.not_received_yet") },
      { k: t("presentation.connections_page.hostname_the_gateway_is_serving"), v: c.named.hostname !== undefined ? plain(c.named.hostname, 253) : t("common.none_2") },
    ] });
    if (c.named.hostname !== undefined && configured !== "" && c.named.hostname.toLowerCase() !== configured.toLowerCase()) {
      blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.connections_page.the_running_tunnel_uses_a_different"), text: t("presentation.connections_page.the_setting_and_what_the_gateway") });
    }
    if (c.named.lastError) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.connections_page.last_connection_error"), text: plain(c.named.lastError, 240) });
  }
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: t("presentation.connections_page.named_tunnel_actions"), items: [{ label: t("common.reconnect"), icon: "debug-restart", action: "cloudflare.named.reconnect", ...(c?.namedEnabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_named_tunnel_on_and") }) }] });
  // Always visible: this is the Service URL the Cloudflare Dashboard route asks for. It is the OAuth loopback origin when the gateway has one.
  blocks.push({ t: "copy", label: t("presentation.connections_page.service_url_for_the_cloudflare_dashboard"), text: st.oauth?.localOriginUrl !== undefined && st.oauth.localOriginUrl !== "" ? st.oauth.localOriginUrl : DASHBOARD_SERVICE_HINT });
  blocks.push({ t: "text", small: true, text: t("presentation.connections_page.ready_means_the_connector_is_registered") });
  const guide: Block[] = configured === ""
    ? [{ t: "text", text: t("presentation.connections_page.enter_and_save_the_public_hostname") }]
    : [
      { t: "steps", label: t("presentation.connections_page.cloudflare_dashboard_route"), items: [
        t("presentation.connections_page.in_the_cloudflare_dashboard_open_your"),
        t("presentation.connections_page.hostname_use_exactly_the_value_below"),
        t("presentation.connections_page.service_any_http_value_works_the"),
      ] },
      { t: "copy", label: t("forms.registry.public_hostname"), text: configured },
      { t: "text", small: true, text: t("presentation.connections_page.codemcp_answers_cloudflare_requests_inside_the") },
    ];
  blocks.push({ t: "disclosure", summary: t("presentation.connections_page.cloudflare_dashboard_route"), open: configured !== "" && c?.named.routesReady !== true, blocks: guide });
  return blocks;
}

function quick(st: UiState): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "cloudflare-quick");
  const q = st.snapshot.cloudflare?.quick;
  const blocks: Block[] = [...banner(s)];
  blocks.push({ t: "facts", items: [
    { k: t("common.state"), v: q?.configured === true ? integrationStateWord(q.state ?? "starting") : t("common.not_running") },
    { k: t("presentation.connections_page.temporary_address"), v: q?.url !== undefined ? plain(q.url, 200) : t("common.none_2") },
  ] });
  blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.connections_page.development_only"), text: t("presentation.connections_page.anyone_who_has_the_temporary_address") });
  blocks.push({ t: "buttons", label: t("presentation.connections_page.quick_tunnel_actions"), items: q?.configured === true
    ? [{ label: t("common.stop"), icon: "debug-stop", action: "cloudflare.stopQuick", primary: true }]
    : [{ label: t("presentation.connections_page.start"), icon: "play", action: "cloudflare.startQuick" }] });
  return blocks;
}

function local(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "local");
  const blocks: Block[] = [...banner(s)];
  const ban = noAuthBanner(st);
  if (ban) blocks.push(ban);
  const form = forms.get("connection.local");
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: t("presentation.connections_page.local_mcp_actions"), items: s?.actions.filter((a) => a.action === "gateway.copyConnection") ?? [] });
  return blocks;
}

export function connectionsBlocks(st: UiState, tab: ConnTab, forms: Forms): Block[] {
  const body: Block[] = (() => {
    switch (tab) {
      case "overview": return overview(st);
      case "openai": return openai(st, forms);
      case "named": return named(st, forms);
      case "quick": return quick(st);
      case "local": return local(st, forms);
    }
  })();
  const ban = tab === "overview" ? noAuthBanner(st) : undefined;
  return [...(ban ? [ban] : []), ...(tab === "overview" ? [] : [tabs(tab)]), ...body];
}