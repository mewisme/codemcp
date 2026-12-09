// What the Authentication page and the sidebar say about OAuth, as plain data derived from the gateway's `oauth.*` answers. It is
// one more way an MCP client reaches CodeMCP and is never merged with the tunnels or the chat providers: each has its own
// label. Nothing is "ready" unless the gateway said `ready` and the last self-test (when there was one) passed. No token, code
// or secret exists in this data; client names are neutralised text.
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import {
  identityLabel, MODE_LABELS, NO_AUTH_RISK, OAUTH_TROUBLESHOOTING, PAGE_SIZE, RECONNECT_GUIDANCE, scopeInfo, type AuthMode, type LocalAuth, type OAuthGrant, type OAuthStatus,
} from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Item, Tone } from "./blocks.js";
import { ago, plain } from "./copy.js";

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
    case "ready": return failedTest ? fixed("Ready, but the last test failed", "warn", "warning") : fixed("Ready", "ok", "pass-filled");
    case "awaiting_approval": return fixed(s.pendingConsents > 0 ? `${s.pendingConsents} awaiting approval` : "Awaiting approval", "warn", "bell");
    case "starting": return fixed("Starting…", "warn", "sync");
    case "unreachable": return fixed("Unreachable", "error", "error");
    case "error": return fixed("Error", "error", "error");
    case "not_configured": return s.enabled ? fixed("Starting…", "warn", "sync") : fixed(s.publicHost !== "" ? "Off" : "Not configured", "neutral", s.publicHost !== "" ? "circle-outline" : "gear");
  }
}

/** Which way the origin is published, in words. */
export function ingressText(s: OAuthStatus): string {
  const t = s.tunnel !== undefined ? ` (tunnel ${plain(s.tunnel.state.replace(/_/g, " "), 40)})` : "";
  switch (s.ingress) {
    case "named": return `Your Named Tunnel${t}`;
    case "quick": return `A Quick Tunnel started for OAuth${t}: development only, the address changes on every restart`;
    case "manual": return "Your own HTTPS URL (you route it yourself)";
    case "auto": return "Chosen automatically: your Named Tunnel in OAuth mode, otherwise a Quick Tunnel";
  }
}

export function copyBlockedReason(s: OAuthStatus | undefined): string | undefined {
  if (!s) return "The gateway has not reported the OAuth state yet.";
  if (!s.enabled) return "Turn OAuth on first.";
  if (s.state !== "ready" && s.state !== "awaiting_approval") return "Available when the state is Ready.";
  if (s.mcpUrl === "") return "The gateway has no MCP URL yet.";
  return undefined;
}

export function oauthView(st: UiState): OAuthView {
  if (!attached(st)) return { state: "unknown", badge: fixed("Unknown (gateway not attached)", "neutral", "question"), copyBlocked: "The gateway is not attached.", pending: 0 };
  const s = st.oauth;
  if (!s) return { state: "unknown", badge: st.oauthError ? fixed("Unavailable", "warn", "warning") : fixed("Checking…", "neutral", "sync"), copyBlocked: copyBlockedReason(undefined) ?? "Unavailable.", pending: 0 };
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
  if (none) parts.push("No authentication (loopback only)");
  if (s?.enabled === true || (s !== undefined && s.pendingConsents > 0)) parts.push(`OAuth: ${v.badge.label.toLowerCase()}`);
  const waiting = s?.pendingConsents ?? 0;
  const tip = [none ? NO_AUTH_RISK : "", s?.enabled === true ? `OAuth is ${v.badge.label.toLowerCase()}.` : "", waiting > 0 ? `${waiting} OAuth connection${waiting === 1 ? " is" : "s are"} waiting for your approval.` : ""].filter(Boolean).join(" ");
  const tone: Tone = none ? "warn" : v.badge.tone;
  return { description: parts.join(" · "), tooltip: tip, tone, icon: none ? "warning" : waiting > 0 ? "bell" : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ the page

const until = (ms: number, now: number): string => {
  const s = Math.floor((ms - now) / 1000);
  if (s <= 0) return "expired";
  if (s < 3600) return `in ${Math.max(1, Math.floor(s / 60))} min`;
  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
  return `in ${Math.floor(s / 86400)} d`;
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

export function grantItem(g: OAuthGrant, st: UiState): Item {
  const here = activeWorkspaceIdentity(st);
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const status: Badge = other ? fixed("Denied: approved for another workspace", "error", "circle-slash")
    : g.status === "active" ? fixed("Active", "ok", "pass")
    : g.status === "revoked" ? fixed("Revoked", "neutral", "circle-slash")
    : fixed("Expired", "neutral", "history");
  const scopes = g.scopes.length === 0 ? "No permissions" : g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? " (high risk)" : ""}`).join(", ");
  const meta = [
    `Permissions: ${scopes}`,
    `Connected ${ago(st.now - g.createdMs)} · last used ${g.lastUsedMs === null ? "never" : ago(st.now - g.lastUsedMs)} · expires ${g.expiresMs === null ? "never" : until(g.expiresMs, st.now)}`,
    ...(g.workspace !== undefined ? [other ? "Approved for a different workspace than the active one: its calls are refused here." : "Approved for the active workspace."] : []),
  ];
  const actions: Button[] = g.status === "active" ? [{ label: "Revoke…", icon: "trash", action: "oauth.revoke", target: g.id, danger: true }] : [];
  return { id: `grant.${g.id}`, title: shown(g.clientDisplay, 80), subtitle: shown(identityLabel(g.identity, hostOf(g)), 120), status, meta, ...(actions.length ? { actions } : {}) };
}

export function authorizedClients(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: "Authorized clients", level: 2 }];
  const page = st.oauthGrants;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.oauthGrantsError ? "warning" : "sync", title: st.oauthGrantsError ? "Authorized clients unavailable" : "Checking…", ...(st.oauthGrantsError ? { text: plain(st.oauthGrantsError, 200) } : {}) });
    return blocks;
  }
  blocks.push({
    t: "list", label: "Authorized clients", items: page.grants.map((g) => grantItem(g, st)),
    empty: { title: "No client is authorized", text: "When an MCP client connects through OAuth you approve it once in the editor and it appears here." },
  });
  const from = page.total === 0 ? 0 : page.offset + 1;
  const to = page.offset + page.grants.length;
  blocks.push({ t: "text", small: true, text: page.total === 0 ? "No clients." : `Showing ${from}–${to} of ${page.total}.${page.dropped > 0 ? ` ${page.dropped} could not be read and are not shown.` : ""}` });
  if (page.total > PAGE_SIZE) {
    blocks.push({ t: "buttons", label: "Authorized clients pages", items: [
      { label: "Previous", icon: "chevron-left", action: "ui.oauth.page", target: "prev", ...(page.offset <= 0 ? { disabledReason: "This is the first page." } : {}) },
      { label: "Next", icon: "chevron-right", action: "ui.oauth.page", target: "next", ...(to >= page.total ? { disabledReason: "This is the last page." } : {}) },
    ] });
  }
  const active = st.oauth?.grants.active ?? page.grants.filter((g) => g.status === "active").length;
  blocks.push({ t: "text", small: true, text: RECONNECT_GUIDANCE });
  if (page.total > 0) blocks.push({ t: "buttons", label: "Authorized clients actions", items: [{ label: "Revoke all…", icon: "trash", action: "oauth.revokeAll", danger: true, ...(active === 0 ? { disabledReason: "No client is active." } : {}) }] });
  return blocks;
}

/** The persistent warning while the local endpoint needs no token. */
export function noAuthBanner(st: UiState): Block | undefined {
  return localAuthOf(st) === "none"
    ? { t: "banner", tone: "warn", icon: "warning", title: "No authentication is on for the local MCP endpoint", text: `${NO_AUTH_RISK} It is for local development only.`, actions: [{ label: "Use a bearer token", icon: "key", action: "oauth.setMode", target: "bearer", primary: true }] }
    : undefined;
}

export const AUTH_TABS = ["overview", "clients", "configuration", "diagnostics"] as const;
export type AuthTab = (typeof AUTH_TABS)[number];
export const isAuthTab = (v: unknown): v is AuthTab => typeof v === "string" && (AUTH_TABS as readonly string[]).includes(v);
const AUTH_TAB_LABELS: Record<AuthTab, string> = { overview: "Overview", clients: "Authorized clients", configuration: "Configuration", diagnostics: "Diagnostics" };

/**
 * What is known about the two different things people mix up. Discovery: the gateway's own self-test of its metadata and
 * endpoints. Client authorization: a real client that signed in and was approved here. A passing discovery test never says the
 * second one happened, and a failure the gateway reported (for example invalid_client) stays visible as the failure it is.
 */
export function authenticationVerdict(st: UiState): { discovery: string; clients: string } {
  const s = st.oauth;
  if (!s) return { discovery: "Discovery checks: not reported", clients: "Client authorization: not reported" };
  const t = s.lastSelfTest;
  const discovery = t === undefined ? "Discovery checks not run yet" : t.ok ? "Discovery checks passed" : "Discovery checks failed";
  const clients = s.grants.active > 0 ? `${s.grants.active} client${s.grants.active === 1 ? "" : "s"} authorized` : "Client authorization not verified (no client has signed in and been approved)";
  return { discovery, clients };
}

function tabs(tab: AuthTab, v: OAuthView): Block {
  return { t: "filters", label: "Authentication sections", items: AUTH_TABS.map((id) => ({ label: AUTH_TAB_LABELS[id], ...(id === "clients" && v.status ? { count: v.status.grants.active } : {}), action: "ui.auth.tab" as const, target: id, active: id === tab })) };
}

function overviewTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const verdict = authenticationVerdict(st);
  const blocks: Block[] = [];
  const errorText = s?.error ? plain(`${s.error.code}: ${s.error.message}`, 240) : undefined;
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: `OAuth: ${v.badge.label}`, text: errorText ?? (s ? `${verdict.discovery} · ${verdict.clients}` : plain(st.oauthError ?? "The gateway has not reported the OAuth state yet.", 240)) });
  if (v.pending > 0) blocks.push({ t: "banner", tone: "warn", icon: "bell", title: `${v.pending} connection${v.pending === 1 ? "" : "s"} awaiting your approval`, text: "A client asked to connect. You decide in the editor; nothing is approved without you.", actions: [{ label: "Review pending connection…", icon: "bell", action: "oauth.reviewPending", primary: true }] });
  if (s) {
    blocks.push({ t: "facts", items: [
      { k: "Public HTTPS address", v: s.issuer !== "" ? plain(s.issuer, 200) : "Chosen when OAuth is turned on" },
      { k: "Published through", v: ingressText(s) },
      { k: "MCP URL (give this to the client)", v: s.mcpUrl !== "" ? plain(s.mcpUrl, 240) : "Not available yet" },
      { k: "Permissions offered", v: s.scopesOffered.length > 0 ? s.scopesOffered.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? " (high risk)" : ""}`).join(", ") : "Not reported" },
      { k: "Authorized clients", v: `${s.grants.active} active of ${s.grants.total}` },
    ] });
    if (s.issuerChanged) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "The public URL changed", text: "Clients approved for the earlier URL stop working until they connect again." });
  }
  const toggle: Button = s?.enabled === true ? { label: "Disable", icon: "debug-stop", action: "oauth.disable" } : { label: "Enable", icon: "play", action: "oauth.enable", primary: true };
  blocks.push({ t: "buttons", label: "OAuth actions", items: [
    toggle,
    { label: "Copy MCP URL", icon: "copy", action: "oauth.copyUrl", ...(v.copyBlocked !== undefined ? { disabledReason: v.copyBlocked } : { primary: true }) },
    { label: "Run discovery check", icon: "beaker", action: "oauth.test", ...(s?.enabled === true ? {} : { disabledReason: "Turn OAuth on first." }) },
  ] });
  blocks.push({ t: "text", small: true, text: "A discovery check only proves CodeMCP's own metadata and endpoints answer. It does not prove that a client such as ChatGPT can sign in; that is shown under Authorized clients once a client has been approved." });
  return blocks;
}

function configurationTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const mode = currentMode(st);
  const blocks: Block[] = [{ t: "text", text: "OAuth lets a remote MCP client connect through a stable HTTPS URL that you own. The client signs in at CodeMCP, you approve it once in the editor, and you can revoke it any time. Choosing OAuth does not publish a tunnel: route your own tunnel or proxy to the local address shown below." }];
  blocks.push({ t: "radios", label: "How MCP clients authenticate", hint: "Choosing a mode asks for confirmation when it exposes more or turns something off.", action: "oauth.setMode", items: (["oauth", "bearer", "none"] as const).map((m) => ({ id: m, label: MODE_LABELS[m].label, text: MODE_LABELS[m].text, checked: mode === m })) });
  if (s) blocks.push({ t: "facts", items: [
    { k: "Public HTTPS address", v: s.issuer !== "" ? plain(s.issuer, 200) : "Chosen when OAuth is turned on" },
    { k: "Published through", v: ingressText(s) },
    ...(s.ingress === "manual" ? [{ k: "Route your tunnel or proxy to", v: s.localOriginUrl !== "" ? plain(s.localOriginUrl, 200) : "Not available yet" }] : []),
  ] });
  blocks.push({ t: "buttons", label: "OAuth configuration", items: [{ label: s?.ingress === "manual" ? "Change my own HTTPS URL…" : "Use my own HTTPS URL…", icon: "link", action: "oauth.setPublicUrl" }] });
  blocks.push({ t: "text", small: true, text: "CodeMCP publishes OAuth for you: through the Named Tunnel when one is set up in OAuth mode, otherwise through a Quick Tunnel it starts when needed. A Quick Tunnel is for development: its address changes whenever it restarts. Use your own HTTPS URL only if you publish CodeMCP yourself; leave it empty to go back to automatic." });
  return blocks;
}

function diagnosticsTab(st: UiState, v: OAuthView): Block[] {
  const s = v.status;
  const blocks: Block[] = [{ t: "text", small: true, text: "Discovery health: whether CodeMCP's own metadata and endpoints answer. It says nothing about whether a client has authorized." }];
  if (s?.error) blocks.push({ t: "banner", tone: "error", icon: "error", title: "The gateway reported a problem", text: plain(`${s.error.code}: ${s.error.message}`, 240) });
  blocks.push({ t: "facts", items: [
    { k: "Last discovery check", v: s?.lastSelfTest ? `${s.lastSelfTest.ok ? "Passed" : "Failed"} ${ago(st.now - s.lastSelfTest.at)}` : "Not run yet" },
    { k: "State", v: s ? `${s.state}${s.error ? `, ${plain(s.error.code, 60)}` : ""}` : "No OAuth state from the gateway" },
    { k: "Local port", v: s !== undefined && s.port !== null ? String(s.port) : "Chosen by the gateway" },
    { k: "Local development origin (http://127.0.0.1)", v: s ? (s.devLoopback ? "On: for local clients and tests only" : "Off") : "Not reported" },
  ] });
  if (st.oauthTest) {
    blocks.push({ t: "list", label: "Discovery checks", items: st.oauthTest.checks.map((c): Item => ({ id: `check.${c.id}`, title: plain(c.id.replace(/[._:-]+/g, " "), 60), ...(c.detail !== "" ? { subtitle: plain(c.detail, 200) } : {}), status: c.ok ? fixed("Passed", "ok", "pass") : fixed("Failed", "error", "error") })), empty: { title: "No checks", text: "The gateway reported no checks." } });
  }
  blocks.push({ t: "disclosure", summary: "Troubleshooting", blocks: [{ t: "steps", label: "Troubleshooting", items: OAUTH_TROUBLESHOOTING, bullets: true }] });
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
    case "clients": blocks.push(...authorizedClients(st)); break;
    case "configuration": blocks.push(...configurationTab(st, v)); break;
    case "diagnostics": blocks.push(...diagnosticsTab(st, v)); break;
  }
  return blocks;
}
