// What the Authentication page and the sidebar say about OAuth, as plain data derived from the gateway's `oauth.*` answers. It is
// one more way an MCP client reaches CodeMCP and is never merged with the tunnels or the chat providers: each has its own
// label. Nothing is "ready" unless the gateway said `ready` and the last self-test (when there was one) passed. No token, code
// or secret exists in this data; client names are neutralised text.
import { tr } from "../../i18n.js";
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

/** The honest badge: tr("Ready") only when the gateway says ready AND the last self-test, if any, passed. */
export function oauthBadge(s: OAuthStatus): Badge {
  const failedTest = s.lastSelfTest !== undefined && !s.lastSelfTest.ok;
  switch (s.state) {
    case "ready": return failedTest ? fixed(tr("Ready, but the last test failed"), "warn", "warning") : fixed(tr("Ready"), "ok", "pass-filled");
    case "awaiting_approval": return fixed(s.pendingConsents > 0 ? tr("{0} awaiting approval", s.pendingConsents) : tr("Awaiting approval"), "warn", "bell");
    case "starting": return fixed(tr("Starting…"), "warn", "sync");
    case "unreachable": return fixed(tr("Unreachable"), "error", "error");
    case "error": return fixed(tr("Error"), "error", "error");
    case "not_configured": return s.enabled ? fixed(tr("Starting…"), "warn", "sync") : fixed(s.publicHost !== "" ? tr("Off") : tr("Not configured"), "neutral", s.publicHost !== "" ? "circle-outline" : "gear");
  }
}

/** Which way the origin is published, in words. */
export function ingressText(s: OAuthStatus): string {
  const t = s.tunnel !== undefined ? ` ${tr("(tunnel {0})", integrationStateWord(s.tunnel.state))}` : "";
  switch (s.ingress) {
    case "named": return `${tr("Your Named Tunnel")}${t}`;
    case "quick": return `${tr("A Quick Tunnel started for OAuth")}${t}${tr(": development only, the address changes on every restart")}`;
    case "manual": return tr("Your own HTTPS URL (you route it yourself)");
    case "auto": return tr("Chosen automatically: your Named Tunnel in OAuth mode, otherwise a Quick Tunnel");
  }
}

export function copyBlockedReason(s: OAuthStatus | undefined): string | undefined {
  if (!s) return tr("The gateway has not reported the OAuth state yet.");
  if (!s.enabled) return tr("Turn OAuth on first.");
  if (s.state !== "ready" && s.state !== "awaiting_approval") return tr("Available when the state is Ready.");
  if (s.mcpUrl === "") return tr("The gateway has no MCP URL yet.");
  return undefined;
}

export function oauthView(st: UiState): OAuthView {
  if (!attached(st)) return { state: "unknown", badge: fixed(tr("Unknown (gateway not attached)"), "neutral", "question"), copyBlocked: tr("The gateway is not attached."), pending: 0 };
  const s = st.oauth;
  if (!s) return { state: "unknown", badge: st.oauthError ? fixed(tr("Unavailable"), "warn", "warning") : fixed(tr("Checking…"), "neutral", "sync"), copyBlocked: copyBlockedReason(undefined) ?? tr("Unavailable."), pending: 0 };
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
  if (none) parts.push(tr("No authentication (loopback only)"));
  if (s?.enabled === true || (s !== undefined && s.pendingConsents > 0)) parts.push(tr("OAuth: {0}", v.badge.label.toLowerCase()));
  const waiting = s?.pendingConsents ?? 0;
  const tip = [none ? noAuthRisk() : "", s?.enabled === true ? tr("OAuth is {0}.", v.badge.label.toLowerCase()) : "", waiting > 0 ? (waiting === 1 ? tr("1 OAuth connection is waiting for your approval.") : tr("{0} OAuth connections are waiting for your approval.", waiting)) : ""].filter(Boolean).join(" ");
  const tone: Tone = none ? "warn" : v.badge.tone;
  return { description: parts.join(" · "), tooltip: tip, tone, icon: none ? "warning" : waiting > 0 ? "bell" : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ the page

const until = (ms: number, now: number): string => {
  const s = Math.floor((ms - now) / 1000);
  if (s <= 0) return tr("expired");
  if (s < 3600) return tr("in {0} min", Math.max(1, Math.floor(s / 60)));
  if (s < 86400) return tr("in {0} h", Math.floor(s / 3600));
  return tr("in {0} d", Math.floor(s / 86400));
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
    ? { text: tr("Denied: approved for another workspace"), tone: "error" as const }
    : g.status === "active" ? { text: tr("Active"), tone: "ok" as const }
    : g.status === "revoked" ? { text: tr("Revoked"), tone: "neutral" as const }
    : { text: tr("Expired"), tone: "neutral" as const };
  const scopes = g.scopes.length === 0 ? tr("No permissions")
    : g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? ` ${tr("(high risk)")}` : ""}`).join(", ");
  const actions: Button[] = g.status === "active"
    ? [{ label: tr("Revoke"), icon: "trash", action: "oauth.revoke", target: g.id, danger: true }]
    : g.status === "revoked"
      ? [{ label: tr("Delete"), icon: "trash", action: "oauth.deleteRevoked", target: g.id, danger: true }]
      : [];
  return {
    id: `grant.${g.id}`,
    cells: [
      { text: shown(g.clientDisplay, 80), strong: true },
      { text: shown(identityLabel(g.identity, hostOf(g)), 120) },
      { text: scopes },
      state,
      { text: ago(st.now - g.createdMs) },
      { text: g.lastUsedMs === null ? tr("never") : ago(st.now - g.lastUsedMs) },
      { text: g.expiresMs === null ? tr("never") : until(g.expiresMs, st.now) },
      { text: g.workspace === undefined ? tr("Not bound") : other ? tr("Different workspace") : tr("Active workspace") },
    ],
    ...(actions.length ? { actions } : {}),
  };
}

export function authorizedClients(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: tr("Authorized clients"), level: 2 }];
  const page = st.oauthGrants;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthGrantsError ? "warning" : "sync", title: st.oauthGrantsError ? tr("Authorized clients unavailable") : tr("Checking…"), ...(st.oauthGrantsError ? { text: plain(st.oauthGrantsError, 200) } : {}) });
    return blocks;
  }
  const active = st.oauth?.grants.active ?? page.grants.filter((g) => g.status === "active").length;
  // Put destructive bulk actions before the table rather than below its long list.
  if (page.total > 0) blocks.push({
    t: "buttons", label: tr("Authorized clients actions"),
    items: [{ label: tr("Revoke all"), icon: "trash", action: "oauth.revokeAll", danger: true,
      ...(active === 0 ? { disabledReason: tr("No client is active.") } : {}) }],
  });
  blocks.push({
    t: "grid", label: tr("Authorized clients"), pagination: false, compact: true, nowrap: true,
    head: [tr("Client"), tr("Identity"), tr("Permissions"), tr("Status"), tr("Connected"), tr("Last used"), tr("Expires"), tr("Workspace")],
    rows: page.grants.map((g) => grantRow(g, st)),
    empty: { title: tr("No client is authorized"), text: tr("When an MCP client connects through OAuth you approve it once in the editor and it appears here.") },
  });
  const from = page.total === 0 ? 0 : page.offset + 1;
  const to = page.offset + page.grants.length;
  blocks.push({ t: "text", small: true, text: page.total === 0 ? tr("No clients.") : `${tr("Showing {0}–{1} of {2}.", from, to, page.total)}${page.dropped > 0 ? ` ${tr("{0} could not be read and are not shown.", page.dropped)}` : ""}` });
  if (page.total > PAGE_SIZE) {
    blocks.push({ t: "buttons", label: tr("Authorized clients pages"), items: [
      { label: tr("Previous"), icon: "chevron-left", action: "ui.oauth.page", target: "prev", ...(page.offset <= 0 ? { disabledReason: tr("This is the first page.") } : {}) },
      { label: tr("Next"), icon: "chevron-right", action: "ui.oauth.page", target: "next", ...(to >= page.total ? { disabledReason: tr("This is the last page.") } : {}) },
    ] });
  }
  blocks.push({ t: "text", small: true, text: reconnectGuidance() });
  return blocks;
}

/** Clients the owner made for connectors that cannot register themselves (Gemini). The secret is never here: it is shown once when the client is created. */
export function connectorClients(st: UiState): Block[] {
  const blocks: Block[] = [
    { t: "heading", text: tr("Connectors that need a client ID"), level: 2 },
    { t: "text", small: true, text: tr("Some connectors, such as Gemini, cannot register themselves and ask for an OAuth client ID and secret instead. Create a client here, paste the redirect URI the connector shows, then copy the client ID and secret into the connector. The secret is shown once, when you create the client, and cannot be shown again.") },
  ];
  const list = st.oauthClients;
  if (!list) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthClientsError ? "warning" : "sync", title: st.oauthClientsError ? tr("Connector clients unavailable") : tr("Checking…"), ...(st.oauthClientsError ? { text: plain(st.oauthClientsError, 200) } : {}) });
  } else {
    blocks.push({
      t: "grid", label: tr("Connector clients"), pagination: false, compact: true,
      head: [tr("Client"), tr("Client ID"), tr("Redirect URIs"), tr("Created")],
      rows: list.clients.map((c): GridRow => ({
        id: `client.${c.clientId}`,
        cells: [
          { text: shown(c.name, 80), strong: true },
          { text: shown(c.clientId, 140) },
          { text: c.redirectUris.map((u) => shown(u, 200)).join(", ") || tr("none") },
          { text: ago(st.now - c.createdMs) },
        ],
        actions: [{ label: tr("Delete"), icon: "trash", action: "oauth.client.delete", target: c.clientId, danger: true }],
      })),
      empty: { title: tr("No connector client"), text: tr("Create one when a connector asks for an OAuth client ID and secret.") },
    });
    if (list.dropped > 0) blocks.push({ t: "text", small: true, text: tr("{0} could not be read and are not shown.", list.dropped) });
  }
  blocks.push({ t: "buttons", label: tr("Connector client actions"), items: [{ label: tr("Create client"), icon: "add", action: "oauth.client.create", primary: true }] });
  return blocks;
}

/** The persistent warning while the local endpoint needs no token. */
export function noAuthBanner(st: UiState): Block | undefined {
  return localAuthOf(st) === "none"
    ? { t: "banner", tone: "warn", icon: "warning", title: tr("No authentication is on for the local MCP endpoint"), text: `${noAuthRisk()} ${tr("It is for local development only.")}`, actions: [{ label: tr("Use a bearer token"), icon: "key", action: "oauth.setMode", target: "bearer", primary: true }] }
    : undefined;
}

export const AUTH_TABS = ["overview", "clients", "configuration", "diagnostics"] as const;
export type AuthTab = (typeof AUTH_TABS)[number];
export const isAuthTab = (v: unknown): v is AuthTab => typeof v === "string" && (AUTH_TABS as readonly string[]).includes(v);
const authTabLabel = (t: AuthTab): string => (t === "overview" ? tr("Overview") : t === "clients" ? tr("Authorized clients") : t === "configuration" ? tr("Configuration") : tr("Diagnostics"));

/**
 * What is known about the two different things people mix up. Discovery: the gateway's own self-test of its metadata and
 * endpoints. Client authorization: a real client that signed in and was approved here. A passing discovery test never says the
 * second one happened, and a failure the gateway reported (for example invalid_client) stays visible as the failure it is.
 */
export function authenticationVerdict(st: UiState): { discovery: string; clients: string } {
  const s = st.oauth;
  if (!s) return { discovery: tr("Discovery checks: not reported"), clients: tr("Client authorization: not reported") };
  const t = s.lastSelfTest;
  const discovery = t === undefined ? tr("Discovery checks not run yet") : t.ok ? tr("Discovery checks passed") : tr("Discovery checks failed");
  const clients = s.grants.active > 0 ? (s.grants.active === 1 ? tr("1 client authorized") : tr("{0} clients authorized", s.grants.active)) : tr("Client authorization not verified (no client has signed in and been approved)");
  return { discovery, clients };
}

function tabs(tab: AuthTab, v: OAuthView): Block {
  return { t: "filters", label: tr("Authentication sections"), items: AUTH_TABS.map((id) => ({ label: authTabLabel(id), ...(id === "clients" && v.status ? { count: v.status.grants.active } : {}), action: "ui.auth.tab" as const, target: id, active: id === tab })) };
}

function overviewTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const verdict = authenticationVerdict(st);
  const blocks: Block[] = [];
  const errorText = s?.error ? plain(`${s.error.code}: ${s.error.message}`, 240) : undefined;
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: tr("OAuth: {0}", v.badge.label), text: errorText ?? (s ? `${verdict.discovery} · ${verdict.clients}` : plain(st.oauthError ?? tr("The gateway has not reported the OAuth state yet."), 240)) });
  if (v.pending > 0) blocks.push({ t: "banner", tone: "warn", icon: "bell", title: v.pending === 1 ? tr("1 connection awaiting your approval") : tr("{0} connections awaiting your approval", v.pending), text: tr("A client asked to connect. You decide in the editor; nothing is approved without you."), actions: [{ label: tr("Review pending connection"), icon: "bell", action: "oauth.reviewPending", primary: true }] });
  if (s) {
    blocks.push({ t: "facts", items: [
      { k: tr("Public HTTPS address"), v: s.issuer !== "" ? plain(s.issuer, 200) : tr("Chosen when OAuth is turned on") },
      { k: tr("Published through"), v: ingressText(s) },
      { k: tr("MCP URL (give this to the client)"), v: s.mcpUrl !== "" ? plain(s.mcpUrl, 240) : tr("Not available yet") },
      { k: tr("Permissions offered"), v: s.scopesOffered.length > 0 ? s.scopesOffered.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? ` ${tr("(high risk)")}` : ""}`).join(", ") : tr("Not reported") },
      { k: tr("Authorized clients"), v: tr("{0} active of {1}", s.grants.active, s.grants.total) },
    ] });
    if (s.issuerChanged) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("The public URL changed"), text: tr("Clients approved for the earlier URL stop working until they connect again.") });
  }
  const toggle: Button = s?.enabled === true ? { label: tr("Disable"), icon: "debug-stop", action: "oauth.disable" } : { label: tr("Enable"), icon: "play", action: "oauth.enable", primary: true };
  blocks.push({ t: "buttons", label: tr("OAuth actions"), items: [
    toggle,
    { label: tr("Copy MCP URL"), icon: "copy", action: "oauth.copyUrl", ...(v.copyBlocked !== undefined ? { disabledReason: v.copyBlocked } : { primary: true }) },
    { label: tr("Run discovery check"), icon: "beaker", action: "oauth.test", ...(s?.enabled === true ? {} : { disabledReason: tr("Turn OAuth on first.") }) },
  ] });
  blocks.push({ t: "text", small: true, text: tr("A discovery check only proves CodeMCP's own metadata and endpoints answer. It does not prove that a client such as ChatGPT can sign in; that is shown under Authorized clients once a client has been approved.") });
  return blocks;
}

function configurationTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const mode = currentMode(st);
  const blocks: Block[] = [{ t: "text", text: tr("OAuth lets a remote MCP client connect through a stable HTTPS URL that you own. The client signs in at CodeMCP, you approve it once in the editor, and you can revoke it any time. Choosing OAuth does not publish a tunnel: route your own tunnel or proxy to the local address shown below.") }];
  blocks.push({ t: "radios", label: tr("How MCP clients authenticate"), hint: tr("Choosing a mode asks for confirmation when it exposes more or turns something off."), action: "oauth.setMode", items: (["oauth", "bearer", "none"] as const).map((m) => ({ id: m, label: MODE_LABELS[m].label, text: MODE_LABELS[m].text, checked: mode === m })) });
  if (s) blocks.push({ t: "facts", items: [
    { k: tr("Public HTTPS address"), v: s.issuer !== "" ? plain(s.issuer, 200) : tr("Chosen when OAuth is turned on") },
    { k: tr("Published through"), v: ingressText(s) },
    ...(s.ingress === "manual" ? [{ k: tr("Route your tunnel or proxy to"), v: s.localOriginUrl !== "" ? plain(s.localOriginUrl, 200) : tr("Not available yet") }] : []),
  ] });
  const switchable = s !== undefined && s.enabled && (s.ingress === "named" || s.ingress === "quick") && s.available.includes("named");
  blocks.push({ t: "buttons", label: tr("OAuth configuration"), items: [
    ...(switchable ? [{ label: s.ingress === "named" ? tr("Switch to the Quick Tunnel") : tr("Switch to the Named Tunnel"), icon: "arrow-swap", action: "oauth.switchIngress" as const }] : []),
    { label: s?.ingress === "manual" ? tr("Change my own HTTPS URL") : tr("Use my own HTTPS URL"), icon: "link", action: "oauth.setPublicUrl" },
  ] });
  blocks.push({ t: "text", small: true, text: tr("CodeMCP publishes OAuth for you: through the Named Tunnel when one is set up in OAuth mode, otherwise through a Quick Tunnel it starts when needed. A Quick Tunnel is for development: its address changes whenever it restarts. Use your own HTTPS URL only if you publish CodeMCP yourself; leave it empty to go back to automatic.") });
  return blocks;
}

function diagnosticsTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const blocks: Block[] = [{ t: "text", small: true, text: tr("Discovery health: whether CodeMCP's own metadata and endpoints answer. It says nothing about whether a client has authorized.") }];
  if (s?.error) blocks.push({ t: "banner", tone: "error", icon: "error", title: tr("The gateway reported a problem"), text: plain(`${s.error.code}: ${s.error.message}`, 240) });
  blocks.push({ t: "facts", items: [
    { k: tr("Last discovery check"), v: s?.lastSelfTest ? tr("{0} {1}", s.lastSelfTest.ok ? tr("Passed") : tr("Failed"), ago(st.now - s.lastSelfTest.at)) : tr("Not run yet") },
    { k: tr("State"), v: s ? `${s.state}${s.error ? `, ${plain(s.error.code, 60)}` : ""}` : tr("No OAuth state from the gateway") },
    { k: tr("Local port"), v: s !== undefined && s.port !== null ? String(s.port) : tr("Chosen by the gateway") },
    { k: tr("Local development origin (http://127.0.0.1)"), v: s ? (s.devLoopback ? tr("On: for local clients and tests only") : tr("Off")) : tr("Not reported") },
  ] });
  if (st.oauthTest) {
    blocks.push({ t: "list", label: tr("Discovery checks"), items: st.oauthTest.checks.map((c): Item => ({ id: `check.${c.id}`, title: plain(c.id.replace(/[._:-]+/g, " "), 60), ...(c.detail !== "" ? { subtitle: plain(c.detail, 200) } : {}), status: c.ok ? fixed(tr("Passed"), "ok", "pass") : fixed(tr("Failed"), "error", "error") })), empty: { title: tr("No checks"), text: tr("The gateway reported no checks.") } });
  }
  blocks.push({ t: "disclosure", summary: tr("Troubleshooting"), blocks: [{ t: "steps", label: tr("Troubleshooting"), items: oauthTroubleshooting(), bullets: true }] });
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