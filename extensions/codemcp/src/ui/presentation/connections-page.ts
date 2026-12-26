// The Connections page: how an MCP client or a hosted service reaches CodeMCP. One row per transport (OpenAI Secure Tunnel,
// Cloudflare Named, Cloudflare Quick, Local MCP) with its real state, and one detail screen each with the form that edits it.
// Sign-in for MCP clients (OAuth) is not here: it lives under Authentication. Every state word comes from the gateway's own
// answer; nothing is shown as verified that was only configured.
import { t } from "../../i18n.js";
import type { AuthRouteId } from "../auth-policy.js";
import type { UiState } from "../models.js";
import type { CfSlotView } from "../cloudflare.js";
import type { ResolvedForm } from "../forms/types.js";
import type { Button } from "./actions.js";
import type { Block, Forms, PageHead, Row } from "./blocks.js";
import { channelCounts, channelFacts, type ChannelFact, type ChannelId } from "./channels.js";
import { integrationStateWord, plain } from "./copy.js";
import { mcpExposureBlocks } from "./mcp-mode-blocks.js";
import { localAuthOf, noAuthBanner } from "./oauth-page.js";
import { mcpUrlOf, type McpChannel, type McpUrl } from "./mcp-url.js";
import { attached } from "./selectors.js";

export const CONN_TABS = ["overview", "openai", "named", "quick", "local"] as const;
export type ConnTab = (typeof CONN_TABS)[number];
export const isConnTab = (v: unknown): v is ConnTab => typeof v === "string" && (CONN_TABS as readonly string[]).includes(v);
export const tabLabel = (conn: ConnTab): string => (conn === "overview" ? t("common.overview") : conn === "openai" ? t("presentation.connections_page.openai") : conn === "named" ? t("presentation.connections_page.cloudflare_named") : conn === "quick" ? t("presentation.connections_page.cloudflare_quick") : t("common.local_mcp"));

/** The forms a tab edits (the host resolves exactly these while the tab is shown). */
export const FORM_OF_TAB: Partial<Record<ConnTab, string>> = { openai: "connection.openai", named: "connection.named", local: "connection.local" };

/** The Dashboard route example. A hint for the Cloudflare Dashboard only: the native connector answers requests in the gateway and never dials it. */
export const DASHBOARD_SERVICE_HINT = "http://127.0.0.1:53138";

const tabs = (tab: ConnTab): Block => ({ t: "filters", tabs: true, label: t("presentation.connections_page.connections"), items: CONN_TABS.map((id) => ({ label: tabLabel(id), action: "ui.connections.tab" as const, target: id, active: id === tab })) });

const factOf = (st: UiState, id: ChannelId): ChannelFact => channelFacts(st).find((f) => f.id === id)!;

/** The gateway's answer about this channel is current: nothing is stale or unreadable. */
const current = (f: ChannelFact): boolean => f.state !== "stale" && f.state !== "unavailable";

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

export const connectionsHead = (): PageHead => ({ buttons: [{ label: t("presentation.connections_page.authentication"), icon: "key", route: "authentication" }] });

/** The sentence under the title: what is on here, and how the remote paths stand. Built from channel state, never from words. */
function sentence(local: ChannelFact, remote: ChannelFact[]): string {
  const here = local.state === "active" ? t("presentation.connections_page.local_access_is_on")
    : local.state === "off" ? t("presentation.connections_page.local_access_is_off")
    : local.state === "blocked" ? t("presentation.connections_page.local_access_needs_attention")
    : t("presentation.connections_page.local_access_status", { status: local.status });
  const blocked = remote.filter((f) => f.state === "blocked").length;
  const active = remote.filter((f) => f.state === "active").length;
  // A path that is starting, stale or unreadable must not read as ready or as off.
  const unsure = remote.some((f) => f.state === "degraded" || !current(f));
  const there = blocked > 0 ? t("presentation.connections_page.remote_need_attention", { count: blocked })
    : unsure ? t("presentation.connections_page.remote_access_status", { status: channelCounts(remote.filter((f) => f.state === "active" || f.state === "degraded" || !current(f))).map((c) => c.text).join(" · ") })
    : active > 0 ? t("presentation.connections_page.remote_ready", { count: active })
    : t("presentation.connections_page.no_remote_connection_is_on");
  return `${here} ${there}`;
}

const detailOf = (f: ChannelFact): string => (f.detail && f.detail.trim().toLowerCase() !== f.status.trim().toLowerCase() ? plain(f.detail, 200) : "");

const addressOf = (st: UiState, channel: McpChannel): McpUrl => mcpUrlOf(st.snapshot, channel, st.authPolicy);

const copyButton = (st: UiState, channel: McpChannel): Button => {
  const r = addressOf(st, channel);
  return { label: t("presentation.connections_page.copy_url"), icon: "copy", action: "connections.copyUrl", target: channel, ...("reason" in r ? { disabledReason: r.reason } : {}) };
};

/** The address when there is one now; otherwise the reader is told why on the button. */
const urlOf = (st: UiState, channel: McpChannel): string | undefined => {
  const r = addressOf(st, channel);
  return "url" in r ? r.url : undefined;
};

/** Where a channel has no address yet, the command that would give it one; else the copy button saying why not. */
function channelButton(st: UiState, f: ChannelFact, channel: McpChannel): Button {
  const start = urlOf(st, channel) === undefined ? f.actions.find((a) => a.action === "localHttp.enable" || a.action === "cloudflare.startQuick") : undefined;
  return start ? { ...start, primary: false } : copyButton(st, channel);
}

function connectionRow(st: UiState, f: ChannelFact): Row {
  const channel: McpChannel | undefined = f.id === "openai" ? undefined : f.id;
  const url = channel === undefined ? undefined : urlOf(st, channel);
  const text = url ?? detailOf(f);
  return {
    id: f.summaryId, icon: f.id === "local" ? "terminal" : "cloud", title: f.name, ...(text ? { text } : {}),
    status: { label: f.status, tone: f.tone, icon: f.icon },
    ...(channel === undefined ? {} : { button: channelButton(st, f, channel) }),
    go: f.open,
  };
}

/** The OAuth origin's own Quick Tunnel: another session with another address, listed apart while it runs. */
function oauthQuickRow(st: UiState): Row | undefined {
  const q = st.snapshot.cloudflare?.oauthQuick;
  if (q?.configured !== true) return undefined;
  const url = urlOf(st, "oauthQuick");
  return {
    id: "cloudflare-oauth-quick", icon: "cloud", title: t("presentation.mcp_url.oauth_quick"), ...(url !== undefined ? { text: url } : {}),
    status: oauthQuickStatus(st, q.state ?? "starting"),
    button: copyButton(st, "oauthQuick"),
  };
}

function oauthQuickStatus(st: UiState, state: string): NonNullable<Row["status"]> {
  if (!attached(st.snapshot)) return { label: t("common.unavailable"), tone: "neutral", icon: "question" };
  const word = integrationStateWord(state);
  if (st.snapshot.cloudflare?.stale === true) return { label: t("presentation.channels.last_known", { status: word }), tone: "warn", icon: "watch" };
  switch (state) {
    case "ready": return { label: word, tone: "ok", icon: "pass-filled" };
    case "failed": case "auth_failed": return { label: word, tone: "error", icon: "error" };
    case "stopped": return { label: word, tone: "neutral", icon: "circle-outline" };
    default: return { label: word, tone: "warn", icon: "sync" };
  }
}

/** The top of a channel's own tab: what it is, its current address or why there is none, and Copy. */
function addressCard(st: UiState, f: ChannelFact, channel: McpChannel, extra: Button[] = []): Block {
  const url = urlOf(st, channel);
  // An off channel says so once, in its status.
  const text = url ?? (f.state === "off" ? undefined : detailOf(f));
  return {
    t: "card", tone: f.tone, icon: f.icon, title: f.name, ...(text ? { text } : {}), status: { label: f.status, tone: f.tone, icon: f.icon },
    buttons: [channelButton(st, f, channel), ...extra],
  };
}

/** What a failed connection opens in place: the facts the gateway reported, its other actions and the way to its settings. */
function failureDetails(st: UiState, f: ChannelFact, rest: Button[]): Block {
  const tab = f.id;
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
    { t: "buttons", label: f.name, items: [...rest, { label: t("presentation.connections_page.configure"), icon: "settings-gear", action: "ui.connections.tab", target: tab }] },
  ] };
}

function overview(st: UiState): Block[] {
  const all = channelFacts(st);
  const local = all.find((f) => f.id === "local")!;
  const remote = all.filter((f) => f.id !== "local");
  // Only the first failure carries the page's one primary button.
  let primaryUsed = localAuthOf(st) === "none";
  const group = (items: ChannelFact[], label: string): Block[] => {
    const out: Block[] = [];
    let rows: Row[] = [];
    const flush = (): void => { if (rows.length > 0) { out.push({ t: "rows", label, items: rows }); rows = []; } };
    for (const f of items) {
      if (f.state !== "blocked") { rows.push(connectionRow(st, f)); continue; }
      flush();
      const recovery = f.actions.find((a) => a.primary === true);
      const rest = f.actions.filter((a) => a !== recovery);
      const lead = recovery !== undefined && !primaryUsed;
      if (lead) primaryUsed = true;
      const detail = detailOf(f);
      out.push({
        t: "card", tone: "error", icon: "warning", title: f.name, text: detail ? `${f.status} · ${detail}` : f.status,
        ...(lead ? { button: recovery } : recovery ? { buttons: [{ ...recovery, primary: false }] } : {}),
        body: [
          { t: "text", text: f.id === "local" ? t("presentation.connections_page.clients_cannot_connect_until_it_is_on") : t("presentation.connections_page.the_tunnel_cannot_accept_requests") },
          failureDetails(st, f, rest),
        ],
      });
    }
    flush();
    return out;
  };
  const channels = group(all, t("presentation.connections_page.connection_channels"));
  const oauthQuick = oauthQuickRow(st);
  return [
    { t: "text", text: sentence(local, remote) },
    { t: "heading", text: t("presentation.connections_page.connection_channels"), level: 2 },
    ...channels,
    ...(oauthQuick ? [{ t: "rows", label: t("presentation.mcp_url.oauth_quick"), items: [oauthQuick] } satisfies Block] : []),
    { t: "heading", text: t("presentation.connections_page.access"), level: 2 },
    { t: "rows", label: t("presentation.connections_page.access"), items: [
      { id: "authentication", icon: "shield", title: t("presentation.connections_page.authentication_methods"), text: t("presentation.connections_page.oauth_and_bearer_tokens_per_app"), button: { label: t("presentation.connections_page.manage"), route: "authentication", link: true } },
      { id: "connection-status", icon: "pulse", title: t("presentation.connections_page.connection_status"), text: t("presentation.connections_page.see_the_details_of_each_channel"), button: { label: t("presentation.connections_page.diagnose"), route: "diagnostics", link: true } },
    ] },
    ...mcpExposureBlocks(st.snapshot),
    { t: "buttons", label: t("presentation.connections_page.related"), layout: "related", items: [{ label: t("presentation.connections_page.accounts"), icon: "account", route: "backends", link: true }] },
  ];
}

function openai(st: UiState, forms: Forms): Block[] {
  const f = factOf(st, "openai");
  const o = st.snapshot.openai;
  const blocks: Block[] = [{ t: "banner", tone: f.tone, icon: f.icon, title: `${f.name}: ${f.status}`, ...(f.detail ? { text: f.detail } : {}) }];
  if (o) blocks.push({ t: "facts", items: [
    { k: t("forms.registry.tunnel_id_2"), v: o.tunnelId !== "" ? plain(o.tunnelId, 128) : t("common.not_set") },
    { k: t("forms.registry.api_key"), v: o.hasCredential ? t("presentation.connections_page.stored_never_shown") : t("presentation.connections_page.not_stored") },
    { k: t("presentation.connections_page.connection"), v: current(f) ? o.state ?? (o.enabled ? t("presentation.connections_page.not_reported_yet") : t("common.off")) : f.status },
  ] });
  const form = forms.get("connection.openai");
  if (form) blocks.push({ t: "form", form });
  if (o) blocks.push({ t: "rows", label: t("forms.registry.api_key"), items: [{
    id: "openai-key", icon: "key", title: t("forms.registry.api_key"), text: t("presentation.connections_page.asked_in_a_masked_dialog"),
    // Nothing stored and no tunnel id yet: one button starts the setup, which asks for both.
    buttons: o.hasCredential
      ? [{ label: t("presentation.connections_page.update"), icon: "key", action: "openai.setCredential" }, { label: t("presentation.connections_page.delete"), icon: "trash", action: "openai.removeCredential", danger: true }]
      : [{ label: o.tunnelId === "" ? t("presentation.connections_page.set_up_tunnel") : t("presentation.connections_page.set_key"), icon: "key", action: "openai.setCredential" }],
  }] });
  blocks.push({ t: "buttons", label: t("presentation.connections_page.openai_tunnel_actions"), items: [
    { label: t("presentation.connections_page.test_connection"), icon: "beaker", action: "openai.test", ...(o?.enabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_tunnel_on_and_save") }) },
    { label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect", ...(o?.enabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_tunnel_on_and_save") }) },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.connections_page.the_connection_is_outbound_only_openai") });
  return blocks;
}

/** Whether anything outside has actually reached this hostname: only an OAuth self-test through it says so. */
function reachedWord(st: UiState, hostname: string | undefined): string {
  const test = st.oauth?.lastSelfTest;
  let tested: string | undefined;
  try { tested = st.oauth?.mcpUrl ? new URL(st.oauth.mcpUrl).hostname : undefined; } catch { tested = undefined; }
  if (!test || hostname === undefined || tested !== hostname.toLowerCase()) return t("presentation.connections_page.not_verified_codemcp_has_not_tried");
  return test.ok ? t("presentation.connections_page.verified_by_the_oauth_self_test") : t("presentation.connections_page.the_last_oauth_self_test_failed");
}

/** What a remote route accepts per `auth.status`; an unconfigured route shows what the switches would allow. */
function acceptedText(st: UiState, id: Extract<AuthRouteId, "named" | "quick">): string {
  const policy = st.authPolicy;
  if (!policy) return st.authPolicyError === undefined ? t("common.checking") : t("presentation.auth.policy_unavailable");
  const route = policy.routes.find((r) => r.id === id);
  if (!route) return t("presentation.auth.policy_unavailable");
  if (!policy.requireAuth) return t("presentation.connections_page.authentication_is_not_required");
  const accepted = route.configured ? route.effective : route.supported.filter((m) => policy.methods[m]);
  if (accepted.length === 0) return t("presentation.mcp_url.no_sign_in_method_can_use");
  if (id === "quick") return t("presentation.connections_page.only_bearer_tokens_allowed_on_quick");
  if (accepted.length > 1) return t("presentation.connections_page.oauth_or_a_bearer_token_granted");
  return accepted[0] === "oauth" ? t("presentation.connections_page.only_oauth_is_accepted") : t("presentation.connections_page.only_a_bearer_token_granted");
}

/** The saved hostname and who checks callers, in one line: what both pages show instead of the fields. */
export function namedSummary(form: ResolvedForm): string {
  const hostname = form.fields.find((f) => f.id === "cloudflare.named.hostname")?.value;
  const mode = form.fields.find((f) => f.id === "cloudflare.named.authMode");
  const who = mode?.options?.find((o) => o.value === mode.value)?.label;
  return [typeof hostname === "string" && hostname !== "" ? plain(hostname, 253) : t("common.not_set"), ...(who !== undefined ? [who] : [])].join(" · ");
}

function named(st: UiState, forms: Forms): Block[] {
  const f = factOf(st, "named");
  const c = st.snapshot.cloudflare;
  const form = forms.get("connection.named");
  const hostField = form?.fields.find((f) => f.id === "cloudflare.named.hostname");
  const configured = typeof hostField?.value === "string" ? hostField.value.trim() : "";
  const blocks: Block[] = [addressCard(st, f, "named")];
  if (c) {
    if (c.named.hostname !== undefined && configured !== "" && c.named.hostname.toLowerCase() !== configured.toLowerCase()) {
      blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.connections_page.the_running_tunnel_uses_a_different"), text: t("presentation.connections_page.the_setting_and_what_the_gateway") });
    }
    if (c.named.lastError) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.connections_page.last_connection_error"), text: plain(c.named.lastError, 240) });
    blocks.push({ t: "heading", text: t("presentation.connections_page.tunnel"), level: 2 });
    blocks.push({ t: "rows", label: t("presentation.connections_page.tunnel"), items: [{
      id: "named-token", icon: "key", title: t("forms.registry.tunnel_token"), text: t("presentation.connections_page.connects_codemcp_to_cloudflare_not_an"),
      buttons: c.hasNamedToken
        ? [{ label: t("presentation.connections_page.update"), icon: "key", action: "cloudflare.setNamedToken" }, { label: t("presentation.connections_page.delete"), icon: "trash", action: "cloudflare.removeNamedToken", danger: true }]
        : [{ label: t("presentation.connections_page.set_token"), icon: "key", action: "cloudflare.setNamedToken" }],
    }] });
    blocks.push({ t: "facts", items: [
      { k: t("presentation.connections_page.connector"), v: !current(f) ? f.status : c.named.state === "ready" ? t("presentation.connections_page.registered_with_cloudflare") : namedStateWord(c) },
      { k: t("presentation.connections_page.route_configuration_from_cloudflare"), v: c.named.routesReady === true ? t("presentation.activity_page.received") : t("presentation.connections_page.not_received_yet") },
      { k: t("presentation.connections_page.reached_from_outside"), v: reachedWord(st, c.named.hostname) },
    ] });
  }
  if (form) {
    const on = c?.namedEnabled ?? form.fields.find((x) => x.id === "cloudflare.named.enabled")?.value === true;
    blocks.push({ t: "heading", text: t("presentation.connections_page.configuration"), level: 2 });
    blocks.push({ t: "rows", label: t("presentation.connections_page.configuration"), items: [
      { id: "named-enabled", icon: "plug", title: t("forms.registry.connect_the_cloudflare_named_tunnel"), text: on ? t("common.on") : t("common.off"),
        toggle: { on, label: t("forms.registry.connect_the_cloudflare_named_tunnel"), action: on ? "cloudflare.named.disable" : "cloudflare.named.enable" } },
      { id: "named-config", icon: "settings-gear", title: t("presentation.connections_page.hostname_and_access"), text: namedSummary(form),
        button: { label: t("presentation.connections_page.edit"), icon: "edit", action: "ui.named.edit" } },
    ] });
  }
  const authMode = c?.named.authMode ?? form?.fields.find((f) => f.id === "cloudflare.named.authMode")?.value;
  blocks.push({ t: "heading", text: t("presentation.connections_page.access_policy"), level: 2 });
  blocks.push({ t: "rows", label: t("presentation.connections_page.access_policy"), items: [{
    id: "named-auth", icon: "shield", title: t("presentation.connections_page.mcp_authentication"),
    text: authMode === "oauth" ? acceptedText(st, "named") : t("presentation.connections_page.cloudflare_access_checks_every_caller"),
    button: { label: t("presentation.connections_page.manage_authentication"), route: "authentication", link: true },
  }] });
  const technical: Block[] = [];
  if (c) technical.push({ t: "facts", items: [
    { k: t("presentation.connections_page.cloudflare_region"), v: c.named.edgeLocation !== undefined ? plain(c.named.edgeLocation, 40) : t("common.not_connected") },
    { k: t("presentation.connections_page.hostname_the_gateway_is_serving"), v: c.named.hostname !== undefined ? plain(c.named.hostname, 253) : t("common.none_2") },
  ] });
  technical.push({ t: "buttons", label: t("presentation.connections_page.named_tunnel_actions"), items: [{ label: t("common.reconnect"), icon: "debug-restart", action: "cloudflare.named.reconnect", ...(c?.namedEnabled === true ? {} : { disabledReason: t("presentation.connections_page.turn_the_named_tunnel_on_and") }) }] });
  // The Service URL the Cloudflare Dashboard route asks for. It is the OAuth loopback origin when the gateway has one.
  technical.push({ t: "copy", label: t("presentation.connections_page.service_url_for_the_cloudflare_dashboard"), text: st.oauth?.localOriginUrl !== undefined && st.oauth.localOriginUrl !== "" ? st.oauth.localOriginUrl : DASHBOARD_SERVICE_HINT });
  technical.push({ t: "text", small: true, text: t("presentation.connections_page.ready_means_the_connector_is_registered") });
  if (configured === "") technical.push({ t: "text", text: t("presentation.connections_page.enter_and_save_the_public_hostname") });
  else technical.push(
    { t: "steps", label: t("presentation.connections_page.cloudflare_dashboard_route"), items: [
      t("presentation.connections_page.in_the_cloudflare_dashboard_open_your"),
      t("presentation.connections_page.hostname_use_exactly_the_value_below"),
      t("presentation.connections_page.service_any_http_value_works_the"),
    ] },
    { t: "copy", label: t("forms.registry.public_hostname"), text: configured },
    { t: "text", small: true, text: t("presentation.connections_page.codemcp_answers_cloudflare_requests_inside_the") },
  );
  blocks.push({ t: "disclosure", summary: t("presentation.connections_page.technical_details"), open: configured !== "" && c?.named.routesReady !== true, blocks: technical });
  return blocks;
}

function quick(st: UiState): Block[] {
  const f = factOf(st, "quick");
  const running = st.snapshot.cloudflare?.quick.configured === true;
  const url = urlOf(st, "quick");
  const blocks: Block[] = [addressCard(st, f, "quick")];
  blocks.push({ t: "text", text: t("presentation.connections_page.share_mcp_through_a_temporary_public"), wide: true });
  blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.connections_page.anyone_can_reach_the_address"), text: t("presentation.connections_page.anyone_who_has_the_temporary_address") });
  // With no session there is no address to list: the card above already says it is off and offers to start it.
  const section = running ? t("presentation.connections_page.current_session") : t("presentation.connections_page.access");
  blocks.push({ t: "heading", text: section, level: 2 });
  blocks.push({ t: "rows", label: section, items: [
    ...(running ? [{ id: "quick-address", icon: "globe", title: t("presentation.connections_page.temporary_address"), text: url ?? f.status,
      button: { label: t("presentation.connections_page.stop_tunnel"), icon: "debug-stop", action: "cloudflare.stopQuick" as const, danger: true } }] : []),
    { id: "quick-auth", icon: "shield", title: t("presentation.connections_page.authentication"), text: acceptedText(st, "quick"), button: { label: t("presentation.connections_page.manage_tokens"), route: "authentication", link: true } },
    { id: "quick-limit", icon: "lock", title: t("presentation.connections_page.access_limit"), text: t("presentation.connections_page.the_quick_bearer_route_is_limited"), aside: t("presentation.connections_page.read_only") },
  ] });
  const oauthQuick = oauthQuickRow(st);
  if (oauthQuick) blocks.push(
    { t: "heading", text: t("presentation.mcp_url.oauth_quick"), level: 2 },
    { t: "rows", label: t("presentation.mcp_url.oauth_quick"), items: [oauthQuick] },
    { t: "text", small: true, text: t("presentation.connections_page.this_session_carries_oauth_sign_in") },
  );
  blocks.push(
    { t: "heading", text: t("presentation.connections_page.when_should_you_use_named"), level: 2 },
    { t: "text", text: t("presentation.connections_page.quick_promises_no_uptime_for_a") },
    { t: "buttons", label: t("presentation.connections_page.when_should_you_use_named"), items: [{ label: t("presentation.connections_page.set_up_named"), action: "ui.connections.tab", target: "named", link: true }] },
  );
  return blocks;
}

function local(st: UiState, forms: Forms): Block[] {
  const f = factOf(st, "local");
  // Both ways of handing the endpoint to a client sit with the address: the bare URL, and the whole configuration with its token.
  const config = f.actions.filter((a) => a.action === "gateway.copyConnection").map((a) => ({ ...a, primary: false }));
  const blocks: Block[] = [addressCard(st, f, "local", config)];
  const ban = noAuthBanner(st);
  if (ban) blocks.push(ban);
  const form = forms.get("connection.local");
  if (form) blocks.push({ t: "form", form, bare: true });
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