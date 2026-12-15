// What the Authentication page and the sidebar say about OAuth, as plain data derived from the gateway's `oauth.*` answers. It is
// one more way an MCP client reaches CodeMCP and is never merged with the tunnels or the chat providers: each has its own
// label. Nothing is "ready" unless the gateway said `ready` and the last self-test (when there was one) passed. No token, code
// or secret exists in this data; client names are neutralised text.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import {
  identityLabel, MODE_LABELS, noAuthRisk, oauthTroubleshooting, PAGE_SIZE, reconnectGuidance, scopeInfo, type AuthMode, type LocalAuth, type OAuthGrant, type OAuthStatus,
} from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, GridRow, Item, Tone } from "./blocks.js";
import { ago, integrationStateWord, plain } from "./copy.js";

const attached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";
export const localAuthOf = (st: UiState): LocalAuth | undefined => st.info?.localAuth;

export interface OAuthView {
  /** `unknown` = the gateway has not said (not attached, not asked yet, or an unreadable answer). */
  state: "unknown" | "known";
  badge: Badge;
  status?: OAuthStatus;
  /** Why Copy MCP URL cannot be used right now; undefined when it can. */
  copyBlocked?: string;
  pending: number;
}

const fixed = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });

/** The honest badge: "Ready" only when the gateway says ready AND the last self-test, if any, passed. */
export function oauthBadge(s: OAuthStatus): Badge {
  const failedTest = s.lastSelfTest !== undefined && !s.lastSelfTest.ok;
  switch (s.state) {
    case "ready": return failedTest ? fixed(t("presentation.oauth_page.ready_but_the_last_test_failed"), "warn", "warning") : fixed(t("common.ready"), "ok", "pass-filled");
    case "awaiting_approval": return fixed(s.pendingConsents > 0 ? t("presentation.oauth_page.awaiting_approval", { pendingConsents: s.pendingConsents }) : t("presentation.oauth_page.awaiting_approval_2"), "warn", "bell");
    case "starting": return fixed(t("common.starting_2"), "warn", "sync");
    case "unreachable": return fixed(t("presentation.oauth_page.unreachable"), "error", "error");
    case "error": return fixed(t("common.error"), "error", "error");
    case "not_configured": return s.enabled ? fixed(t("common.starting_2"), "warn", "sync") : fixed(s.publicHost !== "" ? t("common.off") : t("presentation.copy.not_configured"), "neutral", s.publicHost !== "" ? "circle-outline" : "gear");
  }
}

/** Which way the origin is published, in words. */
export function ingressText(s: OAuthStatus): string {
  const when = s.tunnel !== undefined ? ` ${t("presentation.oauth_page.tunnel_tunnel", { tunnel: integrationStateWord(s.tunnel.state) })}` : "";
  switch (s.ingress) {
    case "named": return `${t("presentation.oauth_page.your_named_tunnel")}${when}`;
    case "quick": return `${t("presentation.oauth_page.a_quick_tunnel_started_for_oauth")}${when}${t("presentation.oauth_page.development_only_the_address_changes_on")}`;
    case "manual": return t("presentation.oauth_page.your_own_https_url_you_route");
    case "auto": return t("presentation.oauth_page.chosen_automatically_your_named_tunnel_in");
  }
}

export function copyBlockedReason(s: OAuthStatus | undefined): string | undefined {
  if (!s) return t("presentation.oauth_page.the_gateway_has_not_reported_the");
  if (!s.enabled) return t("presentation.oauth_page.turn_oauth_on_first");
  if (s.state !== "ready" && s.state !== "awaiting_approval") return t("presentation.oauth_page.available_when_the_state_is_ready");
  if (s.mcpUrl === "") return t("presentation.oauth_page.the_gateway_has_no_mcp_url");
  return undefined;
}

export function oauthView(st: UiState): OAuthView {
  if (!attached(st)) return { state: "unknown", badge: fixed(t("presentation.managed_page.unknown_gateway_not_attached"), "neutral", "question"), copyBlocked: t("presentation.oauth_page.the_gateway_is_not_attached"), pending: 0 };
  const s = st.oauth;
  if (!s) return { state: "unknown", badge: st.oauthError ? fixed(t("common.unavailable"), "warn", "warning") : fixed(t("common.checking"), "neutral", "sync"), copyBlocked: copyBlockedReason(undefined) ?? t("presentation.oauth_page.unavailable"), pending: 0 };
  const blocked = copyBlockedReason(s);
  return { state: "known", badge: oauthBadge(s), status: s, ...(blocked !== undefined ? { copyBlocked: blocked } : {}), pending: s.pendingConsents };
}

/** The mode radio group's current value; undefined while the gateway has not said. */
export function currentMode(st: UiState): AuthMode | undefined {
  if (localAuthOf(st) === "none") return "none";
  if (st.oauth?.enabled === true) return "oauth";
  return st.info !== undefined && st.oauth !== undefined ? "bearer" : undefined;
}

/** The sidebar's Connections row: only when there is something to say (OAuth on, a consent waiting, or no authentication). */
export function oauthRow(st: UiState): { description: string; tooltip: string; tone: Tone; icon: string } | undefined {
  const v = oauthView(st);
  const none = localAuthOf(st) === "none";
  const s = v.status;
  if (!none && (!s || (!s.enabled && s.pendingConsents === 0))) return undefined;
  const parts: string[] = [];
  if (none) parts.push(t("presentation.oauth_page.no_authentication_loopback_only"));
  if (s?.enabled === true || (s !== undefined && s.pendingConsents > 0)) parts.push(t("presentation.oauth_page.oauth_oauth", { oauth: v.badge.label.toLowerCase() }));
  const waiting = s?.pendingConsents ?? 0;
  const tip = [none ? noAuthRisk() : "", s?.enabled === true ? t("presentation.oauth_page.oauth_is", { value: v.badge.label.toLowerCase() }) : "", waiting > 0 ? (t("presentation.oauth_page.oauth_connections_are_waiting_for_your", { count: waiting })) : ""].filter(Boolean).join(" ");
  const tone: Tone = none ? "warn" : v.badge.tone;
  return { description: parts.join(" · "), tooltip: tip, tone, icon: none ? "warning" : waiting > 0 ? "bell" : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ the page

const until = (ms: number, now: number): string => {
  const s = Math.floor((ms - now) / 1000);
  if (s <= 0) return t("presentation.oauth_page.expired");
  if (s < 3600) return t("presentation.oauth_page.in_value_min", { value: Math.max(1, Math.floor(s / 60)) });
  if (s < 86400) return t("presentation.oauth_page.in_value_h", { value: Math.floor(s / 3600) });
  return t("presentation.oauth_page.in_value_d", { value: Math.floor(s / 86400) });
};

function hostOf(g: OAuthGrant): string {
  if (g.identity !== "cimd") return "";
  try { return new URL(g.clientId).host; } catch { return ""; }
}

/** The workspace identity of this window, or undefined when it does not hold one. */
export function activeWorkspaceIdentity(st: UiState): string | undefined {
  const c = st.snapshot.coordination;
  const me = c.windows.find((w) => w.windowId === c.youId);
  return c.role === "holder" && me?.workspaceIdentity ? me.workspaceIdentity : undefined;
}

function grantRow(g: OAuthGrant, st: UiState): GridRow {
  const here = activeWorkspaceIdentity(st);
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const state = other
    ? { text: t("presentation.oauth_page.denied_approved_for_another_workspace"), tone: "error" as const }
    : g.status === "active" ? { text: t("common.active"), tone: "ok" as const }
    : g.status === "revoked" ? { text: t("presentation.oauth_page.revoked"), tone: "neutral" as const }
    : { text: t("presentation.oauth_page.expired_2"), tone: "neutral" as const };
  const scopes = g.scopes.length === 0 ? t("presentation.managed_page.no_permissions")
    : g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? ` ${t("presentation.managed_page.high_risk")}` : ""}`).join(", ");
  const actions: Button[] = g.status === "active"
    ? [{ label: t("presentation.oauth_page.revoke"), icon: "trash", action: "oauth.revoke", target: g.id, danger: true }]
    : g.status === "revoked"
      ? [{ label: t("ui.manage.delete"), icon: "trash", action: "oauth.deleteRevoked", target: g.id, danger: true }]
      : [];
  return {
    id: `grant.${g.id}`,
    cells: [
      { text: shown(g.clientDisplay, 80), strong: true },
      { text: shown(identityLabel(g.identity, hostOf(g)), 120) },
      { text: scopes },
      state,
      { text: ago(st.now - g.createdMs) },
      { text: g.lastUsedMs === null ? t("ui.oauth_flow.never") : ago(st.now - g.lastUsedMs) },
      { text: g.expiresMs === null ? t("ui.oauth_flow.never") : until(g.expiresMs, st.now) },
      { text: g.workspace === undefined ? t("presentation.oauth_page.not_bound") : other ? t("presentation.oauth_page.different_workspace") : t("common.active_workspace") },
    ],
    ...(actions.length ? { actions } : {}),
  };
}

export function authorizedClients(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.oauth_page.authorized_clients"), level: 2 }];
  const page = st.oauthGrants;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthGrantsError ? "warning" : "sync", title: st.oauthGrantsError ? t("presentation.oauth_page.authorized_clients_unavailable") : t("common.checking"), ...(st.oauthGrantsError ? { text: plain(st.oauthGrantsError, 200) } : {}) });
    return blocks;
  }
  const active = st.oauth?.grants.active ?? page.grants.filter((g) => g.status === "active").length;
  // Put destructive bulk actions before the table rather than below its long list.
  if (page.total > 0) blocks.push({
    t: "buttons", label: t("presentation.oauth_page.authorized_clients_actions"),
    items: [{ label: t("ui.oauth_flow.revoke_all"), icon: "trash", action: "oauth.revokeAll", danger: true,
      ...(active === 0 ? { disabledReason: t("presentation.oauth_page.no_client_is_active") } : {}) }],
  });
  blocks.push({
    t: "grid", label: t("presentation.oauth_page.authorized_clients"), pagination: false, compact: true, nowrap: true,
    head: [t("common.client"), t("presentation.oauth_page.identity"), t("common.permissions"), t("common.status"), t("common.connected"), t("presentation.oauth_page.last_used"), t("presentation.oauth_page.expires"), t("common.workspace")],
    rows: page.grants.map((g) => grantRow(g, st)),
    empty: { title: t("presentation.oauth_page.no_client_is_authorized"), text: t("presentation.oauth_page.when_an_mcp_client_connects_through") },
  });
  const from = page.total === 0 ? 0 : page.offset + 1;
  const to = page.offset + page.grants.length;
  blocks.push({ t: "text", small: true, text: page.total === 0 ? t("presentation.oauth_page.no_clients") : `${t("presentation.oauth_page.showing_of", { from, value: to, total: page.total })}${page.dropped > 0 ? ` ${t("presentation.managed_page.could_not_be_read_and_are", { dropped: page.dropped })}` : ""}` });
  if (page.total > PAGE_SIZE) {
    blocks.push({ t: "buttons", label: t("presentation.oauth_page.authorized_clients_pages"), items: [
      { label: t("presentation.oauth_page.previous"), icon: "chevron-left", action: "ui.oauth.page", target: "prev", ...(page.offset <= 0 ? { disabledReason: t("presentation.oauth_page.this_is_the_first_page") } : {}) },
      { label: t("presentation.oauth_page.next"), icon: "chevron-right", action: "ui.oauth.page", target: "next", ...(to >= page.total ? { disabledReason: t("presentation.oauth_page.this_is_the_last_page") } : {}) },
    ] });
  }
  blocks.push({ t: "text", small: true, text: reconnectGuidance() });
  return blocks;
}

/** Clients the owner made for connectors that cannot register themselves (Gemini). The secret is never here: it is shown once when the client is created. */
export function connectorClients(st: UiState): Block[] {
  const blocks: Block[] = [
    { t: "heading", text: t("presentation.oauth_page.connectors_that_need_a_client_id"), level: 2 },
    { t: "text", small: true, text: t("presentation.oauth_page.some_connectors_such_as_gemini_cannot") },
  ];
  const list = st.oauthClients;
  if (!list) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthClientsError ? "warning" : "sync", title: st.oauthClientsError ? t("presentation.oauth_page.connector_clients_unavailable") : t("common.checking"), ...(st.oauthClientsError ? { text: plain(st.oauthClientsError, 200) } : {}) });
  } else {
    blocks.push({
      t: "grid", label: t("presentation.oauth_page.connector_clients"), pagination: false, compact: true,
      head: [t("common.client"), t("common.client_id"), t("presentation.oauth_page.redirect_uris"), t("presentation.oauth_page.created")],
      rows: list.clients.map((c): GridRow => ({
        id: `client.${c.clientId}`,
        cells: [
          { text: shown(c.name, 80), strong: true },
          { text: shown(c.clientId, 140) },
          { text: c.redirectUris.map((u) => shown(u, 200)).join(", ") || t("common.none") },
          { text: ago(st.now - c.createdMs) },
        ],
        actions: [{ label: t("ui.manage.delete"), icon: "trash", action: "oauth.client.delete", target: c.clientId, danger: true }],
      })),
      empty: { title: t("presentation.oauth_page.no_connector_client"), text: t("presentation.oauth_page.create_one_when_a_connector_asks") },
    });
    if (list.dropped > 0) blocks.push({ t: "text", small: true, text: t("presentation.managed_page.could_not_be_read_and_are", { dropped: list.dropped }) });
  }
  blocks.push({ t: "buttons", label: t("presentation.oauth_page.connector_client_actions"), items: [{ label: t("presentation.oauth_page.create_client"), icon: "add", action: "oauth.client.create", primary: true }] });
  return blocks;
}

/** The persistent warning while the local endpoint needs no token. */
export function noAuthBanner(st: UiState): Block | undefined {
  return localAuthOf(st) === "none"
    ? { t: "banner", tone: "warn", icon: "warning", title: t("presentation.oauth_page.no_authentication_is_on_for_the"), text: `${noAuthRisk()} ${t("presentation.oauth_page.it_is_for_local_development_only")}`, actions: [{ label: t("presentation.oauth_page.use_a_bearer_token"), icon: "key", action: "oauth.setMode", target: "bearer", primary: true }] }
    : undefined;
}

export const AUTH_TABS = ["overview", "clients", "configuration", "diagnostics"] as const;
export type AuthTab = (typeof AUTH_TABS)[number];
export const isAuthTab = (v: unknown): v is AuthTab => typeof v === "string" && (AUTH_TABS as readonly string[]).includes(v);
const authTabLabel = (auth: AuthTab): string => (auth === "overview" ? t("common.overview") : auth === "clients" ? t("presentation.oauth_page.authorized_clients") : auth === "configuration" ? t("presentation.oauth_page.configuration") : t("common.diagnostics"));

/**
 * What is known about the two different things people mix up. Discovery: the gateway's own self-test of its metadata and
 * endpoints. Client authorization: a real client that signed in and was approved here. A passing discovery test never says the
 * second one happened, and a failure the gateway reported (for example invalid_client) stays visible as the failure it is.
 */
export function authenticationVerdict(st: UiState): { discovery: string; clients: string } {
  const s = st.oauth;
  if (!s) return { discovery: t("presentation.oauth_page.discovery_checks_not_reported"), clients: t("presentation.oauth_page.client_authorization_not_reported") };
  const tunnel = s.lastSelfTest;
  const discovery = tunnel === undefined ? t("presentation.oauth_page.discovery_checks_not_run_yet") : tunnel.ok ? t("presentation.oauth_page.discovery_checks_passed") : t("presentation.oauth_page.discovery_checks_failed");
  const clients = s.grants.active > 0 ? (t("presentation.oauth_page.clients_authorized", { count: s.grants.active })) : t("presentation.oauth_page.client_authorization_not_verified_no_client");
  return { discovery, clients };
}

function tabs(tab: AuthTab, v: OAuthView): Block {
  return { t: "filters", label: t("presentation.oauth_page.authentication_sections"), items: AUTH_TABS.map((id) => ({ label: authTabLabel(id), ...(id === "clients" && v.status ? { count: v.status.grants.active } : {}), action: "ui.auth.tab" as const, target: id, active: id === tab })) };
}

function overviewTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const verdict = authenticationVerdict(st);
  const blocks: Block[] = [];
  const errorText = s?.error ? plain(`${s.error.code}: ${s.error.message}`, 240) : undefined;
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: t("presentation.oauth_page.oauth_oauth", { oauth: v.badge.label }), text: errorText ?? (s ? `${verdict.discovery} · ${verdict.clients}` : plain(st.oauthError ?? t("presentation.oauth_page.the_gateway_has_not_reported_the"), 240)) });
  if (v.pending > 0) blocks.push({ t: "banner", tone: "warn", icon: "bell", title: t("presentation.oauth_page.connections_awaiting_your_approval", { count: v.pending }), text: t("presentation.oauth_page.a_client_asked_to_connect_you"), actions: [{ label: t("presentation.oauth_page.review_pending_connection"), icon: "bell", action: "oauth.reviewPending", primary: true }] });
  if (s) {
    blocks.push({ t: "facts", items: [
      { k: t("presentation.oauth_page.public_https_address"), v: s.issuer !== "" ? plain(s.issuer, 200) : t("presentation.oauth_page.chosen_when_oauth_is_turned_on") },
      { k: t("presentation.oauth_page.published_through"), v: ingressText(s) },
      { k: t("presentation.oauth_page.mcp_url_give_this_to_the"), v: s.mcpUrl !== "" ? plain(s.mcpUrl, 240) : t("presentation.oauth_page.not_available_yet") },
      { k: t("presentation.oauth_page.permissions_offered"), v: s.scopesOffered.length > 0 ? s.scopesOffered.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? ` ${t("presentation.managed_page.high_risk")}` : ""}`).join(", ") : t("common.not_reported") },
      { k: t("presentation.oauth_page.authorized_clients"), v: t("presentation.oauth_page.active_of", { active: s.grants.active, total: s.grants.total }) },
    ] });
    if (s.issuerChanged) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.oauth_page.the_public_url_changed"), text: t("presentation.oauth_page.clients_approved_for_the_earlier_url") });
  }
  const toggle: Button = s?.enabled === true ? { label: t("common.disable"), icon: "debug-stop", action: "oauth.disable" } : { label: t("common.enable"), icon: "play", action: "oauth.enable", primary: true };
  blocks.push({ t: "buttons", label: t("presentation.oauth_page.oauth_actions"), items: [
    toggle,
    { label: t("presentation.oauth_page.copy_mcp_url"), icon: "copy", action: "oauth.copyUrl", ...(v.copyBlocked !== undefined ? { disabledReason: v.copyBlocked } : { primary: true }) },
    { label: t("presentation.oauth_page.run_discovery_check"), icon: "beaker", action: "oauth.test", ...(s?.enabled === true ? {} : { disabledReason: t("presentation.oauth_page.turn_oauth_on_first") }) },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.oauth_page.a_discovery_check_only_proves_codemcp") });
  return blocks;
}

function configurationTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const mode = currentMode(st);
  const blocks: Block[] = [{ t: "text", text: t("presentation.oauth_page.oauth_lets_a_remote_mcp_client") }];
  blocks.push({ t: "radios", label: t("presentation.oauth_page.how_mcp_clients_authenticate"), hint: t("presentation.oauth_page.choosing_a_mode_asks_for_confirmation"), action: "oauth.setMode", items: (["oauth", "bearer", "none"] as const).map((m) => ({ id: m, label: MODE_LABELS[m].label, text: MODE_LABELS[m].text, checked: mode === m })) });
  if (s) blocks.push({ t: "facts", items: [
    { k: t("presentation.oauth_page.public_https_address"), v: s.issuer !== "" ? plain(s.issuer, 200) : t("presentation.oauth_page.chosen_when_oauth_is_turned_on") },
    { k: t("presentation.oauth_page.published_through"), v: ingressText(s) },
    ...(s.ingress === "manual" ? [{ k: t("presentation.oauth_page.route_your_tunnel_or_proxy_to"), v: s.localOriginUrl !== "" ? plain(s.localOriginUrl, 200) : t("presentation.oauth_page.not_available_yet") }] : []),
  ] });
  const switchable = s !== undefined && s.enabled && (s.ingress === "named" || s.ingress === "quick") && s.available.includes("named");
  blocks.push({ t: "buttons", label: t("presentation.oauth_page.oauth_configuration"), items: [
    ...(switchable ? [{ label: s.ingress === "named" ? t("presentation.oauth_page.switch_to_the_quick_tunnel") : t("presentation.oauth_page.switch_to_the_named_tunnel"), icon: "arrow-swap", action: "oauth.switchIngress" as const }] : []),
    { label: s?.ingress === "manual" ? t("presentation.oauth_page.change_my_own_https_url") : t("presentation.oauth_page.use_my_own_https_url"), icon: "link", action: "oauth.setPublicUrl" },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.oauth_page.codemcp_publishes_oauth_for_you_through") });
  return blocks;
}

function diagnosticsTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const blocks: Block[] = [{ t: "text", small: true, text: t("presentation.oauth_page.discovery_health_whether_codemcp_s_own") }];
  if (s?.error) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.oauth_page.the_gateway_reported_a_problem"), text: plain(`${s.error.code}: ${s.error.message}`, 240) });
  blocks.push({ t: "facts", items: [
    { k: t("presentation.oauth_page.last_discovery_check"), v: s?.lastSelfTest ? t("presentation.oauth_page.value_value2", { value: s.lastSelfTest.ok ? t("presentation.managed_page.passed") : t("common.failed"), value2: ago(st.now - s.lastSelfTest.at) }) : t("presentation.oauth_page.not_run_yet") },
    { k: t("common.state"), v: s ? `${s.state}${s.error ? `, ${plain(s.error.code, 60)}` : ""}` : t("presentation.oauth_page.no_oauth_state_from_the_gateway") },
    { k: t("presentation.oauth_page.local_port"), v: s !== undefined && s.port !== null ? String(s.port) : t("presentation.oauth_page.chosen_by_the_gateway") },
    { k: t("presentation.oauth_page.local_development_origin_http_127_0"), v: s ? (s.devLoopback ? t("presentation.oauth_page.on_for_local_clients_and_tests") : t("common.off")) : t("common.not_reported") },
  ] });
  if (st.oauthTest) {
    blocks.push({ t: "list", label: t("presentation.oauth_page.discovery_checks"), items: st.oauthTest.checks.map((c): Item => ({ id: `check.${c.id}`, title: plain(c.id.replace(/[._:-]+/g, " "), 60), ...(c.detail !== "" ? { subtitle: plain(c.detail, 200) } : {}), status: c.ok ? fixed(t("presentation.managed_page.passed"), "ok", "pass") : fixed(t("common.failed"), "error", "error") })), empty: { title: t("presentation.oauth_page.no_checks"), text: t("presentation.oauth_page.the_gateway_reported_no_checks") } });
  }
  blocks.push({ t: "disclosure", summary: t("presentation.oauth_page.troubleshooting"), blocks: [{ t: "steps", label: t("presentation.oauth_page.troubleshooting"), items: oauthTroubleshooting(), bullets: true }] });
  return blocks;
}

/** The Authentication page: one short screen per section, so status, clients, configuration and diagnostics are not stacked. */
export function authenticationBlocks(st: UiState, tab: AuthTab): Block[] {
  const v = oauthView(st);
  const blocks: Block[] = [];
  const ban = noAuthBanner(st);
  if (ban) blocks.push(ban);
  blocks.push(tabs(tab, v));
  switch (tab) {
    case "overview": blocks.push(...overviewTab(st, v)); break;
    case "clients": blocks.push(...authorizedClients(st), ...connectorClients(st)); break;
    case "configuration": blocks.push(...configurationTab(st, v)); break;
    case "diagnostics": blocks.push(...diagnosticsTab(st, v)); break;
  }
  return blocks;
}