// The OAuth contract with the gateway as the editor sees it: types, strict parsers for what the gateway answers and asks, and the
// words used for it. Free of `vscode`. Everything that arrives is untrusted JSON until a parser here accepted it: wrong types,
// unknown enum values and oversized strings are rejected, never coerced. No access token, refresh token, code, decision token or
// claim secret is ever part of what the editor parses for display (the decision token of a consent request lives in the
// consent flow's closure only, see oauth-consent.ts).
import { ProtocolError } from "@codemcp/protocol";
import { tr } from "../i18n.js";

export const OAUTH_STATES = ["not_configured", "starting", "ready", "unreachable", "awaiting_approval", "error"] as const;
export type OAuthState = (typeof OAUTH_STATES)[number];
export const CLIENT_IDENTITIES = ["cimd", "dynamic", "known"] as const;
export type ClientIdentity = (typeof CLIENT_IDENTITIES)[number];
export const GRANT_STATUSES = ["active", "revoked", "expired"] as const;
export type GrantStatus = (typeof GRANT_STATUSES)[number];

/** Which way the local listener authenticates: a random bearer token, or nothing (loopback only, runtime only). */
export type LocalAuth = "bearer" | "none";
/** What the person picks on the Connections page. */
export const AUTH_MODES = ["oauth", "bearer", "none"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
export const isAuthMode = (v: unknown): v is AuthMode => typeof v === "string" && (AUTH_MODES as readonly string[]).includes(v);

/** Where the gateway publishes the OAuth origin: `auto` (not chosen yet), the Named Tunnel, a Quick Tunnel it started, or the person's own URL. */
export const OAUTH_INGRESS = ["auto", "named", "quick", "manual"] as const;
export type OAuthIngress = (typeof OAUTH_INGRESS)[number];

export interface OAuthStatus {
  enabled: boolean;
  ingress: OAuthIngress;
  /** The tunnels OAuth could be published through right now (a Named Tunnel in OAuth mode, a Quick Tunnel). */
  available: ("named" | "quick")[];
  /** State of the tunnel that carries the origin (named or quick ingress). */
  tunnel?: { state: string; lastError?: string };
  state: OAuthState;
  issuer: string;
  mcpUrl: string;
  publicHost: string;
  localOriginUrl: string;
  port: number | null;
  devLoopback: boolean;
  scopesOffered: string[];
  pendingConsents: number;
  grants: { active: number; total: number };
  issuerChanged: boolean;
  error?: { code: string; message: string };
  lastSelfTest?: { at: number; ok: boolean };
}

export interface OAuthCheck { id: string; ok: boolean; detail: string }
export interface OAuthTestResult { ok: boolean; checks: OAuthCheck[] }

export interface OAuthGrant {
  id: string;
  clientId: string;
  clientDisplay: string;
  identity: ClientIdentity;
  scopes: string[];
  createdMs: number;
  lastUsedMs: number | null;
  expiresMs: number | null;
  status: GrantStatus;
  workspace?: { identity: string; generation: number };
}
export interface GrantPage { grants: OAuthGrant[]; total: number; offset: number; dropped: number }
/** A client the owner created for a connector that cannot register itself (Gemini). The secret is never part of a listed client. */
export interface OAuthClient { clientId: string; name: string; redirectUris: string[]; createdMs: number }
export interface ClientList { clients: OAuthClient[]; dropped: number }
/** The only answer that carries the secret: shown once, kept nowhere. */
export interface CreatedClient { client: OAuthClient; clientSecret: string }
export interface DeletedClient { deleted: boolean; revoked: number }

/** A consent request from the gateway. `decisionToken` is returned verbatim to the gateway and shown nowhere. */
export interface ConsentRequest {
  consentId: string;
  decisionToken: string;
  client: { display: string; id: string; identity: ClientIdentity; host: string };
  redirectUri: string;
  redirectHost: string;
  redirectLoopback: boolean;
  scopesRequested: string[];
  scopesAllowed: string[];
  resource: string;
  issuer: string;
  workspaceIdentity: string;
  generation: number;
  expiresAtUnixMs: number;
}

/**
 * The gateway asks whether a grant that was approved for another workspace may follow the owner to the one that is active now
 * (`ui.oauth.rebind`). Nothing about the grant changes except that workspace. `decisionToken` is returned verbatim and shown nowhere.
 */
export interface RebindRequest {
  requestId: string;
  decisionToken: string;
  client: { display: string; id: string; identity: ClientIdentity; host: string };
  scopes: string[];
  /** Identity of the workspace the grant was approved for; empty when it had none. */
  fromWorkspace: string;
  workspaceIdentity: string;
  generation: number;
  expiresAtUnixMs: number;
}

/** What the editor answers `ui.oauth.rebind` with. Any failure to decide is `approve: false`. */
export interface RebindAnswer { requestId: string; decisionToken: string; approve: boolean }

/** What the editor answers `ui.oauth.consent` with. Any failure to decide is `approve: false` with no scopes. */
export interface ConsentAnswer { consentId: string; decisionToken: string; approve: boolean; scopes: string[] }

export const PAGE_SIZE = 20;
/** The stable-id shape the gateway uses for grants; also what a Control Center button may carry as a target. */
export const GRANT_ID = /^[A-Za-z0-9._:-]{1,80}$/;
/** The id of an owner-created client (`cm_app_…`); also what a Control Center button may carry as a target. */
export const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SCOPE = /^[A-Za-z][A-Za-z0-9._:-]{0,31}$/;
const OPAQUE = /^[A-Za-z0-9._~:+/=-]{1,256}$/;
const CHECK_ID = /^[A-Za-z0-9._:-]{1,64}$/;

class Bad extends Error {}
const bad = (what: string): never => { throw new Bad(what); };

function record(v: unknown, what: string): object {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(what);
  return v;
}
const field = (o: object, k: string): unknown => Reflect.get(o, k);
function str(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length > max) return bad(what);
  return v;
}
/** A string that may be absent: the gateway says `null` or leaves it out when there is nothing yet. */
function optStr(v: unknown, max: number, what: string): string {
  return v === undefined || v === null ? "" : str(v, max, what);
}
function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") return bad(what);
  return v;
}
function count(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return bad(what);
  return v;
}
function time(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return bad(what);
  return v;
}
function list<T>(v: unknown, max: number, what: string, each: (x: unknown) => T): T[] {
  if (!Array.isArray(v) || v.length > max) return bad(what);
  return v.map(each);
}
function scopes(v: unknown, what: string): string[] {
  const out = list(v, 16, what, (s) => { if (typeof s !== "string" || !SCOPE.test(s)) return bad(what); return s; });
  return [...new Set(out)];
}
function oneOf<T extends string>(v: unknown, set: readonly T[], what: string): T {
  const found = set.find((s) => s === v);
  if (found === undefined) return bad(what);
  return found;
}

/** A URL the page may copy or show: http(s) without credentials, query or fragment. `""` stays `""`. */
function safeUrl(v: unknown, what: string): string {
  const s = optStr(v, 2048, what);
  if (s === "") return "";
  let u: URL;
  try { u = new URL(s); } catch { return bad(what); }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return bad(what);
  return s;
}

function parseOr<T>(raw: unknown, f: (raw: unknown) => T): T | undefined {
  try { return f(raw); } catch (e) { if (e instanceof Bad) return undefined; throw e; }
}

export function parseOAuthStatus(raw: unknown): OAuthStatus | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "status");
    const err = field(o, "error");
    const test = field(o, "lastSelfTest");
    const grants = record(field(o, "grants"), "grants");
    const port = field(o, "port");
    const status: OAuthStatus = {
      enabled: bool(field(o, "enabled"), "enabled"),
      ingress: ((): OAuthIngress => { const v = field(o, "ingress"); return v === undefined ? "manual" : oneOf(v, OAUTH_INGRESS, "ingress"); })(),
      available: ((): ("named" | "quick")[] => { const v = field(o, "available"); return Array.isArray(v) ? v.filter((x): x is "named" | "quick" => x === "named" || x === "quick") : []; })(),
      state: oneOf(field(o, "state"), OAUTH_STATES, "state"),
      issuer: safeUrl(field(o, "issuer"), "issuer"),
      mcpUrl: safeUrl(field(o, "mcpUrl"), "mcpUrl"),
      publicHost: optStr(field(o, "publicHost"), 253, "publicHost"),
      localOriginUrl: safeUrl(field(o, "localOriginUrl"), "localOriginUrl"),
      port: port === undefined || port === null ? null : count(port, "port"),
      devLoopback: bool(field(o, "devLoopback"), "devLoopback"),
      scopesOffered: scopes(field(o, "scopesOffered"), "scopesOffered"),
      pendingConsents: count(field(o, "pendingConsents"), "pendingConsents"),
      grants: { active: count(field(grants, "active"), "active"), total: count(field(grants, "total"), "total") },
      issuerChanged: bool(field(o, "issuerChanged"), "issuerChanged"),
    };
    if (err !== undefined && err !== null) {
      const e = record(err, "error");
      status.error = { code: str(field(e, "code"), 64, "error.code"), message: str(field(e, "message"), 500, "error.message") };
    }
    const tun = field(o, "tunnel");
    if (tun !== undefined && tun !== null) {
      const t = record(tun, "tunnel");
      const last = field(t, "lastError");
      status.tunnel = { state: str(field(t, "state"), 40, "tunnel.state"), ...(typeof last === "string" ? { lastError: last.slice(0, 300) } : {}) };
    }
    if (test !== undefined && test !== null) {
      const t = record(test, "lastSelfTest");
      status.lastSelfTest = { at: time(field(t, "at"), "lastSelfTest.at"), ok: bool(field(t, "ok"), "lastSelfTest.ok") };
    }
    return status;
  });
}

export function parseOAuthTest(raw: unknown): OAuthTestResult | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "test");
    const checks = list(field(o, "checks"), 40, "checks", (c): OAuthCheck => {
      const x = record(c, "check");
      const id = str(field(x, "id"), 64, "check.id");
      if (!CHECK_ID.test(id)) return bad("check.id");
      return { id, ok: bool(field(x, "ok"), "check.ok"), detail: optStr(field(x, "detail"), 500, "check.detail") };
    });
    return { ok: bool(field(o, "ok"), "ok"), checks };
  });
}

function parseGrant(raw: unknown): OAuthGrant | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "grant");
    const id = str(field(o, "id"), 80, "id");
    if (!GRANT_ID.test(id)) return bad("id");
    const last = field(o, "lastUsedMs");
    const exp = field(o, "expiresMs");
    const ws = field(o, "workspace");
    const grant: OAuthGrant = {
      id,
      clientId: str(field(o, "clientId"), 2048, "clientId"),
      clientDisplay: str(field(o, "clientDisplay"), 300, "clientDisplay"),
      identity: oneOf(field(o, "identity"), CLIENT_IDENTITIES, "identity"),
      scopes: scopes(field(o, "scopes"), "scopes"),
      createdMs: time(field(o, "createdMs"), "createdMs"),
      lastUsedMs: last === undefined || last === null ? null : time(last, "lastUsedMs"),
      expiresMs: exp === undefined || exp === null ? null : time(exp, "expiresMs"),
      status: oneOf(field(o, "status"), GRANT_STATUSES, "status"),
    };
    if (ws !== undefined && ws !== null) {
      const w = record(ws, "workspace");
      grant.workspace = { identity: str(field(w, "identity"), 128, "workspace.identity"), generation: count(field(w, "generation"), "workspace.generation") };
    }
    return grant;
  });
}

/** Rows the editor cannot read are dropped and counted, never shown half-parsed. Returns undefined when the envelope itself is unreadable. */
export function parseGrantPage(raw: unknown, offset: number): GrantPage | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "grants");
    const rows = field(o, "grants");
    if (!Array.isArray(rows) || rows.length > 500) return bad("grants");
    const grants = rows.flatMap((g) => { const p = parseGrant(g); return p ? [p] : []; });
    return { grants, total: count(field(o, "total"), "total"), offset, dropped: rows.length - grants.length };
  });
}

function parseClient(raw: unknown): OAuthClient | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "client");
    const clientId = str(field(o, "clientId"), 128, "clientId");
    if (!CLIENT_ID.test(clientId)) return bad("clientId");
    const name = str(field(o, "name"), 200, "name");
    if (name === "") return bad("name");
    return { clientId, name, redirectUris: list(field(o, "redirectUris"), 10, "redirectUris", (u) => str(u, 2048, "redirectUri")), createdMs: time(field(o, "createdMs"), "createdMs") };
  });
}

/** `oauth.clients`: rows the editor cannot read are dropped and counted. Returns undefined when the envelope is unreadable. */
export function parseClientList(raw: unknown): ClientList | undefined {
  return parseOr(raw, (r) => {
    const rows = field(record(r, "clients"), "clients");
    if (!Array.isArray(rows) || rows.length > 500) return bad("clients");
    const clients = rows.flatMap((c) => { const p = parseClient(c); return p ? [p] : []; });
    return { clients, dropped: rows.length - clients.length };
  });
}

/** `oauth.clientCreate`: the client and its secret, which must reach the owner once and nowhere else. */
export function parseCreatedClient(raw: unknown): CreatedClient | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "created");
    const client = parseClient(field(o, "client"));
    const secret = str(field(o, "clientSecret"), 512, "clientSecret");
    if (!client || secret === "") return bad("created");
    return { client, clientSecret: secret };
  });
}

/** `oauth.clientDelete`. */
export function parseDeletedClient(raw: unknown): DeletedClient | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "deleted");
    return { deleted: bool(field(o, "deleted"), "deleted"), revoked: count(field(o, "revoked"), "revoked") };
  });
}

/** Strict parse of the gateway's `ui.oauth.consent` payload. Throws `InvalidRequest`: a request the editor cannot read is never shown and is answered Deny. */
export function parseConsentRequest(raw: unknown): ConsentRequest {
  try {
    const o = record(raw, "consent");
    const c = record(field(o, "client"), "client");
    const opaque = (v: unknown, what: string): string => { const s = str(v, 256, what); if (!OPAQUE.test(s)) return bad(what); return s; };
    const workspaceIdentity = str(field(o, "workspaceIdentity"), 128, "workspaceIdentity");
    if (workspaceIdentity === "") return bad("workspaceIdentity");
    return {
      consentId: opaque(field(o, "consentId"), "consentId"),
      decisionToken: opaque(field(o, "decisionToken"), "decisionToken"),
      client: {
        display: str(field(c, "display"), 300, "client.display"),
        id: str(field(c, "id"), 2048, "client.id"),
        identity: oneOf(field(c, "identity"), CLIENT_IDENTITIES, "client.identity"),
        host: optStr(field(c, "host"), 253, "client.host"),
      },
      redirectUri: str(field(o, "redirectUri"), 2048, "redirectUri"),
      redirectHost: optStr(field(o, "redirectHost"), 253, "redirectHost"),
      redirectLoopback: bool(field(o, "redirectLoopback"), "redirectLoopback"),
      scopesRequested: scopes(field(o, "scopesRequested"), "scopesRequested"),
      scopesAllowed: scopes(field(o, "scopesAllowed"), "scopesAllowed"),
      resource: optStr(field(o, "resource"), 2048, "resource"),
      issuer: optStr(field(o, "issuer"), 2048, "issuer"),
      workspaceIdentity,
      generation: count(field(o, "generation"), "generation"),
      expiresAtUnixMs: time(field(o, "expiresAtUnixMs"), "expiresAtUnixMs"),
    };
  } catch (e) {
    if (e instanceof Bad) throw new ProtocolError("InvalidRequest", `malformed OAuth consent request (${e.message})`);
    throw e;
  }
}

/** Strict parse of the gateway's `ui.oauth.rebind` payload. Throws `InvalidRequest`: a request the editor cannot read is never shown and is answered Deny. */
export function parseRebindRequest(raw: unknown): RebindRequest {
  try {
    const o = record(raw, "rebind");
    const c = record(field(o, "client"), "client");
    const opaque = (v: unknown, what: string): string => { const s = str(v, 256, what); if (!OPAQUE.test(s)) return bad(what); return s; };
    const workspaceIdentity = str(field(o, "workspaceIdentity"), 128, "workspaceIdentity");
    if (workspaceIdentity === "") return bad("workspaceIdentity");
    return {
      requestId: opaque(field(o, "requestId"), "requestId"),
      decisionToken: opaque(field(o, "decisionToken"), "decisionToken"),
      client: {
        display: str(field(c, "display"), 300, "client.display"),
        id: str(field(c, "id"), 2048, "client.id"),
        identity: oneOf(field(c, "identity"), CLIENT_IDENTITIES, "client.identity"),
        host: optStr(field(c, "host"), 253, "client.host"),
      },
      scopes: scopes(field(o, "scopes"), "scopes"),
      fromWorkspace: optStr(field(o, "fromWorkspace"), 128, "fromWorkspace"),
      workspaceIdentity,
      generation: count(field(o, "generation"), "generation"),
      expiresAtUnixMs: time(field(o, "expiresAtUnixMs"), "expiresAtUnixMs"),
    };
  } catch (e) {
    if (e instanceof Bad) throw new ProtocolError("InvalidRequest", `malformed OAuth rebind request (${e.message})`);
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ words

export const oauthNotASignIn = (): string => tr("This allows an MCP client to use CodeMCP tools in this workspace. It does not sign you in to any website.");

/** What a scope lets a client do, in words; `high` scopes are flagged on the consent page and in the lists. Words are looked up on access, so they follow the display language. */
export const SCOPE_INFO: Record<string, { word: string; help: string; high: boolean }> = {
  read: { get word() { return tr("Read"); }, get help() { return tr("Read and search files, Git state and diagnostics."); }, high: false },
  write: { get word() { return tr("Write"); }, get help() { return tr("Edit, create, rename or delete files; commit."); }, high: false },
  execute: { get word() { return tr("Execute"); }, get help() { return tr("Run commands, tests and debug sessions."); }, high: true },
  network: { get word() { return tr("Network"); }, get help() { return tr("Use the web and the browser."); }, high: false },
  control: { get word() { return tr("Control"); }, get help() { return tr("Change CodeMCP's own state, such as starting chat tasks."); }, high: true },
};
export const scopeInfo = (scope: string): { word: string; help: string; high: boolean } =>
  SCOPE_INFO[scope] ?? { word: scope, help: tr("A permission this editor does not know. Treat it as sensitive."), high: true };

/** How sure the editor is who the client is. A client name is never verified identity; this says how far the gateway could check. */
export function identityLabel(identity: ClientIdentity, host: string): string {
  switch (identity) {
    case "cimd": return host !== "" ? tr("Verified document at {0}", host) : tr("Verified document (no host was given)");
    case "dynamic": return tr("Unverified (dynamic registration)");
    case "known": return tr("Known client");
  }
}

export const MODE_LABELS: Record<AuthMode, { label: string; text: string }> = {
  oauth: {
    get label() { return tr("OAuth (recommended for remote clients)"); },
    get text() { return tr("Remote MCP clients connect through a public HTTPS address and you approve each client once in the editor. CodeMCP publishes it for you: through your Named Tunnel when one is set up in OAuth mode, otherwise through a Quick Tunnel it starts when needed (development: the address changes whenever it restarts)."); },
  },
  bearer: {
    get label() { return tr("Bearer token (all connections)"); },
    get text() { return tr("Every connection that uses a token (clients on this machine and the Quick Tunnel) sends the random token CodeMCP creates. It changes whenever the gateway restarts."); },
  },
  none: {
    get label() { return tr("No authentication (local dev only — loopback only)"); },
    get text() { return tr("Any program on this machine can call CodeMCP without a token. Only for local development. The gateway refuses it while a tunnel or OAuth origin is configured."); },
  },
};

export const noAuthRisk = (): string => tr("Any program or web page that can reach 127.0.0.1 on this machine can use the active workspace's tools without a token. Writes and commands still follow the permission mode, but nothing proves who is asking. This lasts until the gateway restarts, is refused while a tunnel or OAuth origin is configured, and never applies to remote clients.");

export const issuerChangeWarning = (): string => tr("Changing the public URL changes the address every connected client was approved for. Every authorized client stops working and must connect again, and you approve each one again.");

export const oauthTroubleshooting = (): string[] => [
  tr("The HTTPS URL does not match (your own URL only): the address you route to CodeMCP must be exactly the URL entered here, with no path."),
  tr("A Quick Tunnel address changed: every restart gets a new address, so clients added earlier stop working. Set up a Named Tunnel in OAuth mode for a stable address."),
  tr("A Named Tunnel in Access mode cannot carry OAuth: switch it to OAuth mode, or turn it off so a Quick Tunnel is used."),
  tr("Metadata is not reachable: open the MCP URL's host from outside your network; the tunnel or proxy must forward the OAuth discovery paths and the MCP path to the local address."),
  tr("The client does not support the registration CodeMCP offers (client ID metadata documents or dynamic registration): use a client that does, or Bearer token for local use."),
  tr("The sign-in step failed (PKCE): the client must send the code challenge it used to start. Start the connection again from the client."),
  tr("Authorization was refused: you denied the consent, it expired, or the workspace changed before you approved. Start the connection again from the client."),
  tr("A refresh token expired: the client lost access after sitting unused. Reconnect from the client; no change is needed here."),
];

export const reconnectGuidance = (): string => tr("To reconnect a client that was revoked or expired, run its own connect flow again; CodeMCP asks you to approve it once more.");

/** Validates the stable public URL like the gateway: an https origin only (host and optional port; no credentials, path, query or fragment). Returns the origin or a reason. */
export function validatePublicUrl(input: string): { ok: true; origin: string } | { ok: false; reason: string } {
  const s = input.trim();
  if (s === "") return { ok: false, reason: tr("Enter the stable HTTPS URL clients will use.") };
  if (s.length > 2048) return { ok: false, reason: tr("That URL is too long.") };
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, reason: tr("That is not a URL. Example: https://mcp.example.com") }; }
  if (u.protocol !== "https:") return { ok: false, reason: tr("Use an https:// URL.") };
  if (u.username !== "" || u.password !== "") return { ok: false, reason: tr("Remove the user name or password from the URL.") };
  if (u.search !== "" || u.hash !== "") return { ok: false, reason: tr("Remove the query or fragment: only the origin is used.") };
  if (u.pathname !== "/" && u.pathname !== "") return { ok: false, reason: tr("Remove the path: only the origin (https://host) is used.") };
  if (u.hostname === "") return { ok: false, reason: tr("The URL has no host.") };
  return { ok: true, origin: u.origin };
}

/** Whether an OAuth origin changed in a way that invalidates grants (a different origin than the configured issuer). */
export function issuerWouldChange(currentIssuer: string, nextOrigin: string): boolean {
  if (currentIssuer === "") return false;
  try { return new URL(currentIssuer).origin !== nextOrigin; } catch { return true; }
}
