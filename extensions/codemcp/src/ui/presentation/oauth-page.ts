// What the Authentication page and the sidebar say about OAuth, as plain data derived from the gateway's `oauth.*` answers. It is
// one more way an MCP client reaches CodeMCP and is never merged with the tunnels or the chat providers: each has its own
// label. Nothing is "ready" unless the gateway said `ready` and the last self-test (when there was one) passed. No token, code
// or secret exists in this data; client names are neutralised text.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import {
  identityLabel, noAuthRisk, oauthTroubleshooting, PAGE_SIZE, scopeInfo, type LocalAuth, type OAuthGrant, type OAuthStatus,
} from "../oauth.js";
import { choiceOf, type AuthRoute, type AuthSnapshot } from "../auth-policy.js";
import { blockerText, issueText, methodsText, routeName } from "./auth-text.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Item, Row, Tone } from "./blocks.js";
import { ago, integrationStateWord, plain } from "./copy.js";
import { codedText } from "../wire-text.js";
import { freshTokensView, tokensBlocks, type TokensView } from "./tokens-page.js";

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
    case "quick": return `${t("presentation.oauth_page.a_quick_tunnel_started_for_oauth")}${when}${t("presentation.oauth_page.the_address_changes_on_every_restart")}`;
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

/** Why a connector client cannot be created now: the gateway creates one only while its OAuth server runs. */
export type ClientSetup = "off" | "notRunning";
export function clientSetupOf(s: OAuthStatus | undefined): ClientSetup | undefined {
  if (!s) return undefined;
  if (!s.enabled) return "off";
  return s.state === "starting" || s.state === "not_configured" || s.state === "error" ? "notRunning" : undefined;
}

export function oauthView(st: UiState): OAuthView {
  if (!attached(st)) return { state: "unknown", badge: fixed(t("common.unknown_gateway_not_attached"), "neutral", "question"), copyBlocked: t("presentation.oauth_page.the_gateway_is_not_attached"), pending: 0 };
  const s = st.oauth;
  if (!s) return { state: "unknown", badge: st.oauthError ? fixed(t("common.unavailable"), "warn", "warning") : fixed(t("common.checking"), "neutral", "sync"), copyBlocked: copyBlockedReason(undefined) ?? t("presentation.oauth_page.unavailable"), pending: 0 };
  const blocked = copyBlockedReason(s);
  return { state: "known", badge: oauthBadge(s), status: s, ...(blocked !== undefined ? { copyBlocked: blocked } : {}), pending: s.pendingConsents };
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

function grantRow(g: OAuthGrant, st: UiState): Row {
  const here = activeWorkspaceIdentity(st);
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const status: Badge = g.status === "active"
    ? other ? fixed(t("presentation.oauth_page.denied_approved_for_another_workspace"), "error", "error") : fixed(t("common.active"), "ok", "pass-filled")
    : g.status === "revoked" ? fixed(t("presentation.oauth_page.revoked"), "neutral", "circle-slash")
    : fixed(t("presentation.oauth_page.expired_2"), "neutral", "clock");
  const scopes = g.scopes.length === 0 ? t("common.no_permissions")
    : g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? ` ${t("common.high_risk")}` : ""}`).join(", ");
  const button: Button | undefined = g.status === "active"
    ? { label: t("presentation.oauth_page.revoke"), icon: "circle-slash", action: "oauth.revoke", target: g.id, danger: true }
    : g.status === "revoked"
      ? { label: t("ui.manage.delete"), icon: "trash", action: "oauth.deleteRevoked", target: g.id, danger: true }
      : undefined;
  const pair = (k: string, v: string): string => `${k}: ${v}`;
  return {
    id: `grant.${g.id}`, icon: "account", title: shown(g.clientDisplay, 80), status,
    text: [
      shown(identityLabel(g.identity, hostOf(g)), 120), scopes,
      pair(t("common.connected"), ago(st.now - g.createdMs)),
      pair(t("presentation.oauth_page.last_used"), g.lastUsedMs === null ? t("ui.oauth_flow.never") : ago(st.now - g.lastUsedMs)),
      pair(t("presentation.oauth_page.expires"), g.expiresMs === null ? t("ui.oauth_flow.never") : until(g.expiresMs, st.now)),
      pair(t("common.workspace"), g.workspace === undefined ? t("presentation.oauth_page.not_bound") : other ? t("presentation.oauth_page.different_workspace") : t("common.active_workspace")),
    ].join(" · "),
    ...(button ? { button } : {}),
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
  blocks.push({ t: "rows", label: t("presentation.oauth_page.authorized_clients"), items: page.grants.map((g) => grantRow(g, st)),
    empty: { title: t("presentation.oauth_page.no_client_is_authorized"), text: t("presentation.oauth_page.when_an_mcp_client_connects_through") } });
  const from = page.total === 0 ? 0 : page.offset + 1;
  const to = page.offset + page.grants.length;
  // Said only when the list is cut: another page exists or some rows could not be read.
  if (page.total > PAGE_SIZE || page.dropped > 0) blocks.push({ t: "text", small: true, text: `${t("presentation.oauth_page.showing_of", { from, value: to, total: page.total })}${page.dropped > 0 ? ` ${t("common.could_not_be_read_and_are", { dropped: page.dropped })}` : ""}` });
  if (page.total > PAGE_SIZE) {
    blocks.push({ t: "buttons", label: t("presentation.oauth_page.authorized_clients_pages"), items: [
      { label: t("presentation.oauth_page.previous"), icon: "chevron-left", action: "ui.oauth.page", target: "prev", ...(page.offset <= 0 ? { disabledReason: t("presentation.oauth_page.this_is_the_first_page") } : {}) },
      { label: t("presentation.oauth_page.next"), icon: "chevron-right", action: "ui.oauth.page", target: "next", ...(to >= page.total ? { disabledReason: t("presentation.oauth_page.this_is_the_last_page") } : {}) },
    ] });
  }
  // Revoking everything stands apart from the per-client buttons, as red text below the list.
  if (page.total > 0) blocks.push({
    t: "buttons", label: t("presentation.oauth_page.authorized_clients_actions"),
    items: [{ label: t("ui.oauth_flow.revoke_all"), icon: "trash", action: "oauth.revokeAll", danger: true, link: true,
      ...(active === 0 ? { disabledReason: t("presentation.oauth_page.no_client_is_active") } : {}) }],
  });
  return blocks;
}

/** Clients the owner made for connectors that cannot register themselves (Gemini). The secret is never here: it is shown once when the client is created. */
export function connectorClients(st: UiState): Block[] {
  const blocks: Block[] = [
    { t: "heading", text: t("presentation.oauth_page.connectors_that_need_a_client_id"), level: 2 },
    { t: "text", small: true, text: t("presentation.oauth_page.some_connectors_such_as_gemini_cannot") },
  ];
  const list = st.oauthClients;
  // Said before anything is typed; the list cannot be read either while OAuth is off.
  if (clientSetupOf(st.oauth) === "off") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.oauth_page.client_needs_oauth"), actions: [{ label: t("presentation.oauth_page.open_authentication_settings"), icon: "gear", action: "ui.auth.tab", target: "methods", primary: true }] });
    if (!list) return blocks;
  }
  if (!list) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthClientsError ? "warning" : "sync", title: st.oauthClientsError ? t("presentation.oauth_page.connector_clients_unavailable") : t("common.checking"), ...(st.oauthClientsError ? { text: plain(st.oauthClientsError, 200) } : {}) });
  } else {
    blocks.push({
      t: "rows", label: t("presentation.oauth_page.connector_clients"),
      items: list.clients.map((c): Row => ({
        id: `client.${c.clientId}`, icon: "lock", title: shown(c.name, 80),
        text: [
          `${t("common.client_id")}: ${shown(c.clientId, 140)}`,
          `${t("presentation.oauth_page.redirect_uris")}: ${c.redirectUris.map((u) => shown(u, 200)).join(", ") || t("common.none")}`,
          `${t("presentation.oauth_page.created")}: ${ago(st.now - c.createdMs)}`,
        ].join(" · "),
        button: { label: t("ui.manage.delete"), icon: "trash", action: "oauth.client.delete", target: c.clientId, danger: true },
      })),
      empty: { title: t("presentation.oauth_page.no_connector_client"), text: t("presentation.oauth_page.create_one_when_a_connector_asks") },
    });
    if (list.dropped > 0) blocks.push({ t: "text", small: true, text: t("common.could_not_be_read_and_are", { dropped: list.dropped }) });
  }
  return blocks;
}

/** The persistent warning while the local endpoint needs no token; its button leads to the switches, never around them. */
export function noAuthBanner(st: UiState, action: Button = { label: t("presentation.auth.turn_on_authentication"), icon: "key", route: "authentication", primary: true }): Block | undefined {
  return localAuthOf(st) === "none"
    ? { t: "banner", tone: "warn", icon: "warning", title: t("presentation.oauth_page.no_authentication_is_on_for_the"), text: `${noAuthRisk()} ${t("presentation.oauth_page.it_is_for_local_development_only")}`, actions: [action] }
    : undefined;
}

export const AUTH_TABS = ["methods", "tokens", "requests", "clients", "ids", "configuration", "diagnostics"] as const;
export type AuthTab = (typeof AUTH_TABS)[number];
export const isAuthTab = (v: unknown): v is AuthTab => typeof v === "string" && (AUTH_TABS as readonly string[]).includes(v);
export function authTabLabel(auth: AuthTab): string {
  switch (auth) {
    case "methods": return t("presentation.oauth_page.sign_in");
    case "tokens": return t("presentation.oauth_page.bearer_tokens");
    case "requests": return t("presentation.oauth_page.requests");
    case "clients": return t("presentation.oauth_page.authorized_clients");
    case "ids": return t("presentation.oauth_page.client_ids");
    case "configuration": return t("presentation.oauth_page.connection_settings");
    case "diagnostics": return t("common.diagnostics");
  }
}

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

/** Connection settings and diagnostics are reached from the sign-in tab, so they are not tabs; the tabs stay as the way back. */
function tabs(tab: AuthTab, v: OAuthView): Block {
  const count = (id: AuthTab): number | undefined => (id === "requests" ? v.pending || undefined : id === "clients" ? v.status?.grants.active : undefined);
  return {
    t: "filters", tabs: true, label: t("presentation.oauth_page.authentication_sections"),
    items: (["methods", "tokens", "requests", "clients", "ids"] as const).map((id) => { const n = count(id); return { label: authTabLabel(id), ...(n !== undefined ? { count: n } : {}), action: "ui.auth.tab" as const, target: id, active: id === tab }; }),
    ...(tab === "ids" ? { actions: [{ label: t("presentation.oauth_page.create_client"), icon: "add", action: "oauth.client.create" as const, primary: true, ...(clientSetupOf(v.status) === "off" ? { disabledReason: t("presentation.oauth_page.client_needs_oauth") } : {}) }] } : {}),
  };
}

const goTab = (label: string, target: AuthTab): Button => ({ label, action: "ui.auth.tab", target });

const scopeList = (s: OAuthStatus): string =>
  s.scopesOffered.length > 0 ? s.scopesOffered.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? ` ${t("common.high_risk")}` : ""}`).join(", ") : t("common.not_reported");

const discoveryCheck = (): Button => ({ label: t("presentation.oauth_page.run_discovery_check"), icon: "beaker", action: "oauth.test" });

const issuerChanged = (s: OAuthStatus | undefined): Block[] =>
  s?.issuerChanged ? [{ t: "banner", tone: "warn", icon: "warning", title: t("presentation.oauth_page.the_public_url_changed"), text: t("presentation.oauth_page.clients_approved_for_the_earlier_url") }] : [];

/** An address that waits for the owner: OAuth comes back by itself when the tunnel does, or moves once the owner accepts what that costs. */
function addressProblem(code: string): Block | undefined {
  const text = code === "named_unavailable" ? t("presentation.oauth_page.the_named_tunnel_is_not_connected")
    : code === "address_changed" ? t("presentation.oauth_page.the_named_tunnel_has_another_hostname") : undefined;
  return text === undefined ? undefined : { t: "banner", tone: "error", icon: "error", title: t("presentation.oauth_page.oauth_waits_for_its_address"), text, actions: [{ label: t("presentation.oauth_page.use_another_address"), icon: "arrow-swap", action: "oauth.enable" }] };
}

const gatewayProblem = (s: OAuthStatus | undefined): Block[] =>
  s?.error ? [addressProblem(s.error.code) ?? { t: "banner", tone: "error", icon: "error", title: t("presentation.oauth_page.the_gateway_reported_a_problem"), text: plain(`${s.error.code}: ${s.error.message}`, 240) }] : [];

function pendingBlocks(st: UiState, v: OAuthView): Block[] {
  const review: Button = { label: t("presentation.oauth_page.review_request"), action: "oauth.reviewPending" };
  const waiting = st.oauthPending ?? [];
  const [first, ...more] = waiting;
  const blocks: Block[] = [{ t: "heading", text: t("presentation.oauth_page.waiting_for_a_decision"), level: 2 }];
  if (first) {
    blocks.push({ t: "card", tone: "neutral", icon: "shield", title: first.client, text: t("presentation.oauth_page.requests_access_to_the_active_workspace"), button: review,
      body: [{ t: "facts", items: [
        { k: t("common.client_id"), v: first.clientId ?? t("common.not_reported") },
        { k: t("presentation.oauth_page.redirect_uri"), v: first.redirectUri ?? t("common.not_reported") },
      ] }] });
    if (more.length > 0) blocks.push({ t: "rows", label: t("presentation.oauth_page.waiting_for_a_decision"), items: more.map((w): Row => ({ id: `consent.${w.consentId}`, icon: "shield", title: w.client, ...(w.redirectUri !== undefined ? { text: w.redirectUri } : {}) })) });
  } else if (v.pending > 0) {
    blocks.push({ t: "card", tone: "warn", icon: "bell", title: t("presentation.oauth_page.connections_awaiting_your_approval", { count: v.pending }), text: t("presentation.oauth_page.a_client_asked_to_connect_you"), button: review });
  } else {
    blocks.push({ t: "text", small: true, text: t("presentation.oauth_page.no_request_is_waiting") });
  }
  return blocks;
}

/** What the page's host said about the last Save of the switches. */
export interface AuthFormView { attempt: number; error?: string; declined?: true }

function routeRow(r: AuthRoute, policy: AuthSnapshot): Row {
  const open = !policy.requireAuth && r.id === "local";
  const status: Badge = !r.configured ? fixed(t("presentation.copy.not_configured"), "neutral", "circle-outline")
    : open ? fixed(t("presentation.auth.no_authentication"), "warn", "warning")
    : r.effective.length > 0 ? fixed(methodsText(r.effective), "ok", "pass")
    : r.layer === "access" ? fixed(t("presentation.auth.cloudflare_access"), "ok", "shield")
    : fixed(t("presentation.auth.refuses_everything"), "error", "error");
  const text = [
    r.supported.length > 0 ? t("presentation.auth.supports", { methods: methodsText(r.supported) }) : "",
    r.layer === "access" ? t("presentation.auth.access_checks_every_request") : "",
    ...(r.configured ? r.issues.map(issueText) : []),
  ].filter(Boolean).join(" ");
  const grant = r.configured && r.issues.some((i) => i.key === "bearer_no_grant");
  return { id: `auth.route.${r.id}`, icon: "plug", title: routeName(r.id), status, ...(text ? { text } : {}), ...(grant ? { button: { label: t("presentation.auth.manage_tokens"), icon: "key", action: "ui.auth.tab" as const, target: "tokens" } } : {}) };
}

/** How the gateway reads a request. Read only: no credential is ever typed into this page. */
function classification(): Block {
  return { t: "disclosure", summary: t("presentation.auth.how_requests_are_classified"), blocks: [
    { t: "text", small: true, text: t("presentation.auth.header_alone_does_not_pick") },
    { t: "facts", items: [
      { k: t("presentation.auth.valid_codemcp_token"), v: t("presentation.auth.uses_the_tokens_permissions") },
      { k: t("presentation.auth.valid_oauth_token"), v: t("presentation.auth.uses_the_approved_permissions") },
      { k: t("presentation.auth.no_credential"), v: t("presentation.auth.refused_401_with_discovery") },
      { k: t("presentation.auth.rejected_token"), v: t("presentation.auth.refused_no_fallback") },
      { k: t("presentation.auth.missing_permission"), v: t("presentation.auth.refused_403") },
    ] },
  ] };
}

function policyBlocks(st: UiState, form: AuthFormView | undefined): Block[] {
  const policy = st.authPolicy;
  if (!policy) return [{ t: "banner", tone: "neutral", icon: st.authPolicyError ? "warning" : "sync", title: st.authPolicyError ? t("presentation.auth.policy_unavailable") : t("common.checking"), ...(st.authPolicyError ? { text: plain(st.authPolicyError, 200) } : {}) }];
  return [
    { t: "heading", text: t("presentation.auth.sign_in_methods"), level: 2, link: goTab(t("presentation.auth.manage_tokens"), "tokens") },
    ...(policy.storageError !== null ? [{ t: "banner", tone: "error", icon: "error", title: t("presentation.auth.policy_could_not_be_read"), text: plain(policy.storageError, 240) } as Block] : []),
    { t: "authPolicy", policy: {
      revision: policy.revision, saved: choiceOf(policy), attempt: form?.attempt ?? 0,
      ...(form?.declined ? { declined: true as const } : {}), ...(form?.error !== undefined ? { error: form.error } : {}),
      offBlockers: policy.offBlockers.map((key) => ({ key, text: blockerText(key) })),
    } },
    { t: "heading", text: t("presentation.auth.what_each_connection_accepts"), level: 3 },
    { t: "rows", label: t("presentation.auth.what_each_connection_accepts"), items: policy.routes.map((r) => routeRow(r, policy)) },
    classification(),
  ];
}

/** Sign-in: the switches, what each route accepts now, and below them what can be done with OAuth while it is on. */
function methodsTab(st: UiState, v: OAuthView, form: AuthFormView | undefined): Block[] {
  const s = v.status;
  const blocks = policyBlocks(st, form);
  const settings = goTab(t("presentation.oauth_page.connection_settings"), "configuration");
  if (!s) blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: t("presentation.oauth_page.oauth_oauth", { oauth: v.badge.label }), text: plain(st.oauthError ?? v.copyBlocked ?? "", 240) });
  if (s?.enabled === true) {
    const verdict = authenticationVerdict(st);
    blocks.push(
      { t: "heading", text: t("presentation.oauth_page.oauth_oauth", { oauth: v.badge.label }), level: 2, link: settings },
      ...gatewayProblem(s), ...issuerChanged(s),
      { t: "facts", items: [
        { k: t("presentation.oauth_page.public_https_address"), v: s.issuer !== "" ? plain(s.issuer, 200) : t("presentation.oauth_page.not_available_yet") },
        { k: t("presentation.oauth_page.mcp_url_give_this_to_the"), v: s.mcpUrl !== "" ? plain(s.mcpUrl, 240) : t("presentation.oauth_page.not_available_yet") },
        { k: t("presentation.oauth_page.permissions_offered"), v: scopeList(s) },
      ] },
      { t: "text", small: true, text: `${verdict.discovery} · ${verdict.clients}` },
      { t: "buttons", label: t("presentation.oauth_page.oauth_actions"), items: [
        ...(v.copyBlocked === undefined ? [{ label: t("presentation.oauth_page.copy_mcp_url"), icon: "copy", action: "oauth.copyUrl" as const, primary: true }] : []),
        discoveryCheck(),
      ] },
    );
    if (v.copyBlocked !== undefined) blocks.push({ t: "text", small: true, text: v.copyBlocked });
  } else {
    // The tunnel and the own-URL choice can be prepared before OAuth is turned on.
    blocks.push({ t: "buttons", label: t("presentation.oauth_page.oauth_configuration"), items: [{ ...settings, icon: "gear" }] });
  }
  return blocks;
}

function configurationTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const blocks: Block[] = [
    { t: "heading", text: t("presentation.oauth_page.connection_settings"), level: 3, link: goTab(t("common.diagnostics"), "diagnostics") },
    { t: "text", text: t("presentation.oauth_page.oauth_lets_a_remote_mcp_client") },
    ...gatewayProblem(s),
  ];
  if (!s) blocks.push({ t: "text", small: true, text: plain(st.oauthError ?? t("presentation.oauth_page.the_gateway_has_not_reported_the"), 240) });
  else blocks.push({ t: "facts", items: [
    { k: t("presentation.oauth_page.public_https_address"), v: s.issuer !== "" ? plain(s.issuer, 200) : t("presentation.oauth_page.chosen_when_oauth_is_turned_on") },
    { k: t("presentation.oauth_page.published_through"), v: ingressText(s) },
    ...(s.ingress === "manual" ? [{ k: t("presentation.oauth_page.route_your_tunnel_or_proxy_to"), v: s.localOriginUrl !== "" ? plain(s.localOriginUrl, 200) : t("presentation.oauth_page.not_available_yet") }] : []),
  ] }, ...issuerChanged(s));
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
  const blocks: Block[] = [
    { t: "heading", text: t("common.diagnostics"), level: 3, link: goTab(t("presentation.oauth_page.connection_settings"), "configuration") },
    { t: "text", small: true, text: t("presentation.oauth_page.discovery_health_whether_codemcp_s_own") },
  ];
  blocks.push(...gatewayProblem(s));
  blocks.push({ t: "facts", items: [
    { k: t("presentation.oauth_page.last_discovery_check"), v: s?.lastSelfTest ? t("presentation.oauth_page.value_value2", { value: s.lastSelfTest.ok ? t("common.passed") : t("common.failed"), value2: ago(st.now - s.lastSelfTest.at) }) : t("presentation.oauth_page.not_run_yet") },
    { k: t("common.state"), v: s ? `${oauthBadge(s).label}${s.error ? `, ${plain(s.error.code, 60)}` : ""}` : t("presentation.oauth_page.no_oauth_state_from_the_gateway") },
    { k: t("presentation.oauth_page.local_port"), v: s !== undefined && s.port !== null ? String(s.port) : t("presentation.oauth_page.chosen_by_the_gateway") },
    { k: t("presentation.oauth_page.local_development_origin_http_127_0"), v: s ? (s.devLoopback ? t("presentation.oauth_page.on_for_local_clients_and_tests") : t("common.off")) : t("common.not_reported") },
  ] });
  if (s?.enabled === true) blocks.push({ t: "buttons", label: t("presentation.oauth_page.oauth_actions"), items: [discoveryCheck()] });
  if (st.oauthTest) {
    blocks.push({ t: "list", label: t("presentation.oauth_page.discovery_checks"), items: st.oauthTest.checks.map((c): Item => ({ id: `check.${c.id}`, title: plain(c.id.replace(/[._:-]+/g, " "), 60), ...(codedText(c) !== "" ? { subtitle: plain(codedText(c), 200) } : {}), status: c.ok ? fixed(t("common.passed"), "ok", "pass") : fixed(t("common.failed"), "error", "error") })), empty: { title: t("presentation.oauth_page.no_checks"), text: t("presentation.oauth_page.the_gateway_reported_no_checks") } });
  }
  blocks.push({ t: "disclosure", summary: t("presentation.oauth_page.troubleshooting"), blocks: [{ t: "steps", label: t("presentation.oauth_page.troubleshooting"), items: oauthTroubleshooting(), bullets: true }] });
  return blocks;
}

/** The Authentication page: one short screen per section, so status, clients, configuration and diagnostics are not stacked. */
export function authenticationBlocks(st: UiState, tab: AuthTab, tokens: TokensView = freshTokensView(), form?: AuthFormView): Block[] {
  const v = oauthView(st);
  const blocks: Block[] = [];
  // The sign-in tab has the switches themselves, so its copy of the warning needs no button.
  const ban = noAuthBanner(st, goTab(t("presentation.auth.turn_on_authentication"), "methods"));
  if (ban) blocks.push(tab === "methods" && ban.t === "banner" ? { ...ban, actions: [] } : ban);
  blocks.push(tabs(tab, v));
  switch (tab) {
    case "methods": blocks.push(...methodsTab(st, v, form)); break;
    case "tokens": blocks.push(...tokensBlocks(st, tokens)); break;
    case "requests": blocks.push(...issuerChanged(v.status), ...pendingBlocks(st, v)); break;
    case "clients": blocks.push(...authorizedClients(st)); break;
    case "ids": blocks.push(...connectorClients(st)); break;
    case "configuration": blocks.push(...configurationTab(st, v)); break;
    case "diagnostics": blocks.push(...diagnosticsTab(st, v)); break;
  }
  return blocks;
}