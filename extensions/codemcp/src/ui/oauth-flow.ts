// What happens when the person enables, changes, tests, copies or revokes OAuth, or picks how clients authenticate. Free of
// `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never a modal), the gateway is called
// only after an explicit choice, dismissing does nothing, nothing is copied that is not public, and no message claims more than
// the gateway reported. A token, code or secret is never read, shown, copied or logged here: none is part of the contract.
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "./models.js";
import type { Choice } from "./operations-flow.js";
import { shown, type PendingConsent } from "./oauth-consent.js";
import {
  CLIENT_ID, GRANT_ID, identityLabel, issuerChangeWarning, issuerWouldChange, noAuthRisk, parseClientList, parseCreatedClient, parseDeletedClient, parseGrantPage, parseOAuthTest, scopeInfo, validatePublicUrl, type AuthMode, type OAuthClient, type OAuthGrant, type OAuthStatus, type OAuthTestResult,
} from "./oauth.js";
import { activeWorkspaceIdentity, copyBlockedReason, localAuthOf } from "./presentation/oauth-page.js";
import { tr } from "../i18n.js";

export interface OAuthFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A Quick Pick yes/no with Cancel as the default. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** An Input Box; `undefined` when dismissed. The validator returns a message or `undefined`. */
  input(opts: { title: string; prompt: string; value?: string; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  copy(text: string): Promise<void>;
  /**
   * A native list that shows values the person must see exactly once (a client secret), one line per value; choosing a line copies it.
   * Resolves when dismissed. Nothing shown here is logged or kept by the caller.
   */
  reveal(title: string, note: string, copies: { label: string; text: string }[]): Promise<void>;
}

export interface ReviewPort {
  pending(): PendingConsent[];
  review(consentId: string): boolean;
}

export interface OAuthFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: OAuthFlowUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the OAuth topics (status and the first page of clients) so a decision is made on current facts. */
  refresh(): Promise<void>;
  setTest(result: OAuthTestResult | undefined): void;
  consents: ReviewPort;
  now(): number;
}

const statusOf = async (d: OAuthFlowDeps): Promise<OAuthStatus | undefined> => { await d.refresh(); return d.state().oauth; };

/** The own-URL question. Resolves the validated origin, `null` for "let CodeMCP choose", or `undefined` when dismissed. */
async function askUrl(d: OAuthFlowDeps, current: string): Promise<string | null | undefined> {
  const text = await d.ui.input({
    title: tr("CodeMCP: your own HTTPS URL for OAuth"),
    prompt: tr("Only if you publish CodeMCP yourself: the https:// address MCP clients will use (origin only, for example https://mcp.example.com); you route your own tunnel or proxy to the local address shown in the Control Center. Leave it empty to let CodeMCP choose (Named Tunnel, otherwise a Quick Tunnel)."),
    ...(current !== "" ? { value: current } : {}),
    validate: (v) => { if (v.trim() === "") return undefined; const r = validatePublicUrl(v); return r.ok ? undefined : r.reason; },
  });
  if (text === undefined) return undefined;
  if (text.trim() === "") return null;
  const r = validatePublicUrl(text);
  return r.ok ? r.origin : undefined;
}

/** Sends `oauth.configure`. A changed issuer is said out loud and confirmed first; a gateway that asks for the confirmation is answered the same way. */
async function configure(d: OAuthFlowDeps, status: OAuthStatus | undefined, enabled: boolean, origin: string | null | undefined): Promise<boolean> {
  let confirmed = false;
  if (typeof origin === "string" && status !== undefined && issuerWouldChange(status.issuer, origin)) {
    const has = status.grants.total > 0;
    if (!(await d.ui.confirm(tr("Change the OAuth public URL?"), `${issuerChangeWarning()}${has ? ` ${status.grants.total === 1 ? tr("{0} authorized client will stop working.", status.grants.total) : tr("{0} authorized clients will stop working.", status.grants.total)}` : ""}`, tr("Change URL")))) return false;
    confirmed = true;
  }
  const payload = (): Record<string, unknown> => ({ enabled, ...(origin !== undefined ? { publicUrl: origin } : {}), ...(confirmed ? { confirmIssuerChange: true } : {}) });
  try {
    await d.gateway("oauth.configure", payload());
  } catch (e) {
    const why = e instanceof Error ? e.message : "";
    if (confirmed || !/issuer/i.test(why)) throw e;
    if (!(await d.ui.confirm(tr("Change the OAuth public URL?"), issuerChangeWarning(), tr("Change URL")))) return false;
    confirmed = true;
    await d.gateway("oauth.configure", payload());
  }
  await d.refresh();
  return true;
}

/** Turns OAuth on. No address is asked for: the gateway uses the Named Tunnel when one is set up in OAuth mode, otherwise it starts a Quick Tunnel. */
export async function enableOAuth(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (localAuthOf(d.state()) === "none") await d.gateway("ingress.setLocalAuth", { mode: "bearer" });
  if (!(await configure(d, status, true, undefined))) return;
  await d.refresh();
  const after = d.state().oauth;
  const where = after?.issuer ? tr(" at {0}", after.issuer) : "";
  switch (after?.ingress) {
    case "named": d.ui.info(tr("OAuth is on through your Named Tunnel{0}. Use Copy OAuth MCP URL.", where)); break;
    case "quick": d.ui.info(tr("OAuth is on through a temporary Quick Tunnel{0}. Its address changes whenever it restarts and clients must then be added again; set up a Named Tunnel in OAuth mode for a stable address. A new address can take about half a minute to start answering. Use Copy OAuth MCP URL.", where)); break;
    case "manual": d.ui.info(tr("OAuth is on at your own URL{0}. CodeMCP did not publish it: route your tunnel or proxy to {1}. Then use Copy OAuth MCP URL.", where, after.localOriginUrl !== "" ? after.localOriginUrl : tr("the local address in the Control Center"))); break;
    default: d.ui.info(tr("OAuth is on. The address is being prepared; use Copy OAuth MCP URL when the state is Ready."));
  }
}

/** Moves OAuth between the Named Tunnel and a Quick Tunnel. The public address changes, so this says so and asks first. */
export async function switchIngress(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(tr("Turn OAuth on before switching its address.")); return; }
  if ((status.ingress !== "named" && status.ingress !== "quick") || !status.available.includes("named")) { d.ui.info(tr("There is nothing to switch to: the Named Tunnel must be set up in OAuth mode first.")); return; }
  const target = status.ingress === "named" ? "quick" : "named";
  const where = target === "named" ? tr("your Named Tunnel") : tr("a Quick Tunnel");
  const has = status.grants.total > 0 ? ` ${tr("{0} authorized client(s) will stop working.", status.grants.total)}` : "";
  if (!(await d.ui.confirm(tr("Switch the OAuth address?"), `${tr("OAuth will move to {0}. The public address changes, so every authorized client stops working and must connect again; you approve each one again.", where)}${has}`, tr("Switch address")))) return;
  await d.gateway("oauth.configure", { enabled: true, ingress: target, confirmIssuerChange: true });
  await d.refresh();
  const after = d.state().oauth;
  d.ui.info(tr("OAuth now uses {0}{1}.", where, after?.issuer ? `: ${after.issuer}` : ""));
}

export async function setPublicUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const origin = await askUrl(d, status?.issuer ?? "");
  if (origin === undefined) return;
  if (!(await configure(d, status, status?.enabled === true, origin))) return;
  if (origin === null) { d.ui.info(tr("CodeMCP now chooses the OAuth address: your Named Tunnel in OAuth mode, otherwise a Quick Tunnel.")); return; }
  d.ui.info(status?.enabled === true ? tr("The OAuth public URL was updated.") : tr("The OAuth public URL was saved. OAuth is still off: turn it on when you are ready."));
}

export async function disableOAuth(d: OAuthFlowDeps): Promise<boolean> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(tr("OAuth is already off.")); return true; }
  if (!(await d.ui.confirm(tr("Turn OAuth off?"), tr("Clients that connect through OAuth can no longer reach CodeMCP until you turn it on again. Turning it off never switches to a bearer token or to no authentication for them. Authorized clients are kept unless you revoke them."), tr("Turn OAuth off")))) return false;
  await d.gateway("oauth.configure", { enabled: false });
  await d.refresh();
  d.ui.info(tr("OAuth is off."));
  return true;
}

export async function setMode(d: OAuthFlowDeps, mode: AuthMode): Promise<void> {
  const st = d.state();
  const local = localAuthOf(st);
  if (mode === "oauth") {
    if (st.oauth?.enabled === true) { d.ui.info(tr("OAuth is already on.")); return; }
    await enableOAuth(d);
    return;
  }
  if (mode === "bearer") {
    if (local === "none") {
      await d.gateway("ingress.setLocalAuth", { mode: "bearer" });
      d.ui.info(tr("The local MCP endpoint uses a bearer token again."));
    }
    if (st.oauth?.enabled === true && !(await disableOAuth(d))) { await d.refresh(); return; }
    await d.refresh();
    return;
  }
  if (local === "none") { d.ui.info(tr("The local MCP endpoint already needs no authentication.")); return; }
  if (st.oauth?.enabled === true) {
    d.ui.warn(tr("Turn OAuth off first: no authentication is refused while an OAuth origin is configured."));
    return;
  }
  if (!(await d.ui.confirm(tr("Turn off authentication for the local MCP endpoint?"), noAuthRisk(), tr("Turn off authentication")))) return;
  await d.gateway("ingress.setLocalAuth", { mode: "none", acknowledge: true });
  await d.refresh();
  d.ui.warn(tr("The local MCP endpoint needs no token until the gateway restarts or you choose Bearer token. Use this for local development only."));
}

export async function copyUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const blocked = copyBlockedReason(status);
  if (blocked !== undefined || status === undefined) { d.ui.warn(tr("The OAuth MCP URL cannot be copied yet. {0}", blocked ?? "").trim()); return; }
  await d.ui.copy(status.mcpUrl);
  d.ui.info(tr("Copied the OAuth MCP URL. It is a public address and holds no token: add it to the client and approve the connection here."));
}

export async function testConnection(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(tr("Turn OAuth on before testing it.")); return; }
  const result = parseOAuthTest(await d.gateway("oauth.test", {}));
  if (!result) throw new ProtocolError("InvalidRequest", "the gateway sent a test result this editor could not read");
  d.setTest(result);
  await d.refresh();
  const failed = result.checks.filter((c) => !c.ok).map((c) => c.id.replace(/[._:-]+/g, " "));
  if (result.ok && failed.length === 0) d.ui.info(result.checks.length === 1 ? tr("OAuth test passed ({0} check).", result.checks.length) : tr("OAuth test passed ({0} checks).", result.checks.length));
  else d.ui.warn(failed.length ? tr("OAuth test failed: {0}. Open the Control Center → Connections for each check.", failed.slice(0, 4).join(", ")) : tr("OAuth test failed. Open the Control Center → Connections for each check."));
}

// ------------------------------------------------------------------------------------------------ authorized clients

const when = (ms: number | null, now: number, never: string): string => {
  if (ms === null) return never;
  const s = Math.floor(Math.abs(now - ms) / 1000);
  if (s < 60) return tr("just now");
  const t = s < 3600 ? tr("{0} min", Math.floor(s / 60)) : s < 86400 ? tr("{0} h", Math.floor(s / 3600)) : tr("{0} d", Math.floor(s / 86400));
  return now >= ms ? tr("{0} ago", t) : tr("in {0}", t);
};

function hostOf(g: OAuthGrant): string {
  if (g.identity !== "cimd") return "";
  try { return new URL(g.clientId).host; } catch { return ""; }
}

export function grantChoice(g: OAuthGrant, now: number, here: string | undefined): Choice<string> {
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const scopes = g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? "!" : ""}`).join(", ") || tr("no permissions");
  return {
    label: shown(g.clientDisplay, 60),
    description: `${g.status}${other ? ` · ${tr("denied: approved for another workspace")}` : ""} · ${scopes}`,
    detail: `${shown(identityLabel(g.identity, hostOf(g)), 100)} · ${tr("connected {0}", when(g.createdMs, now, tr("never")))} · ${tr("last used {0}", when(g.lastUsedMs, now, tr("never")))} · ${tr("expires {0}", when(g.expiresMs, now, tr("never")))}`,
    value: g.id,
  };
}

async function grantList(d: OAuthFlowDeps): Promise<OAuthGrant[]> {
  const r = await d.gateway("oauth.grants", { offset: 0, limit: 100 });
  const page = parseGrantPage(r, 0);
  if (!page) throw new ProtocolError("InvalidRequest", "the gateway sent a list of authorized clients this editor could not read");
  return page.grants;
}

/** Revokes one grant after a confirmation naming the client. */
export async function revokeGrant(d: OAuthFlowDeps, grantId: string): Promise<void> {
  if (!GRANT_ID.test(grantId)) throw new ProtocolError("InvalidRequest", "that is not a client id");
  const g = (await grantList(d)).find((x) => x.id === grantId);
  if (!g) { d.ui.warn(tr("That client is no longer in the list.")); await d.refresh(); return; }
  if (!(await d.ui.confirm(tr("Revoke {0}?", shown(g.clientDisplay, 60)), tr("{0} stops working immediately and its tokens are refused. To use it again the client must run its connect flow and you approve it once more.", shown(g.clientDisplay, 60)), tr("Revoke client")))) return;
  await d.gateway("oauth.revoke", { grantId: g.id });
  await d.refresh();
  d.ui.info(tr("Revoked {0}.", shown(g.clientDisplay, 60)));
}

/** Irreversibly forgets a revoked grant's history and token hashes. This is
 * NOT a revocation action; the gateway refuses deletion of active grants. */
export async function deleteRevokedGrant(d: OAuthFlowDeps, grantId: string): Promise<void> {
  if (!GRANT_ID.test(grantId)) throw new ProtocolError("InvalidRequest", "that is not a grant id");
  const grant = d.state().oauthGrants?.grants.find((g) => g.id === grantId);
  if (!grant || grant.status !== "revoked") {
    d.ui.warn(tr("Only revoked clients can be deleted."));
    await d.refresh();
    return;
  }
  const name = shown(grant.clientDisplay, 60);
  if (!(await d.ui.confirm(
    tr("Delete revoked client {0}?", name),
    tr("Permanently remove this revoked authorization and its token records? The client stays disconnected. This cannot be undone."),
    tr("Delete record"),
  ))) return;
  const result = await d.gateway("oauth.deleteRevoked", { grantId });
  if (typeof result.deleted !== "boolean") throw new ProtocolError("InvalidRequest", "unreadable OAuth delete response");
  await d.refresh();
  if (result.deleted) d.ui.info(tr("Deleted revoked client {0}.", name));
  else d.ui.warn(tr("That revoked client is no longer in the list."));
}

export async function revokeAll(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const n = status?.grants.active ?? 0;
  if (n === 0) { d.ui.info(tr("No authorized client is active.")); return; }
  if (!(await d.ui.confirm(tr("Revoke every authorized MCP client?"), n === 1 ? tr("{0} client stops working immediately. Each must run its own connect flow again and you approve it once more.", n) : tr("{0} clients stop working immediately. Each must run its own connect flow again and you approve it once more.", n), tr("Revoke all clients")))) return;
  await d.gateway("oauth.revokeAll", {});
  await d.refresh();
  d.ui.info(tr("Revoked every authorized client."));
}

/** The Quick Pick list: one line per client, choosing an active one asks to revoke it. */
export async function showClients(d: OAuthFlowDeps): Promise<void> {
  const grants = await grantList(d);
  if (grants.length === 0) { d.ui.info(tr("No MCP client is authorized. When one connects through OAuth you approve it once in the editor.")); return; }
  const here = activeWorkspaceIdentity(d.state());
  const active = grants.filter((g) => g.status === "active");
  const items: Choice<string>[] = [
    { label: tr("{0} active of {1} shown", active.length, grants.length), description: tr("Choose an active client to revoke it"), separator: true },
    ...grants.map((g) => grantChoice(g, d.now(), here)),
    ...(active.length > 0 ? [{ label: tr("Revoke all"), description: tr("Every active client"), detail: tr("You are asked to confirm."), value: "*" }] : []),
  ];
  const id = await d.ui.choose<string>(tr("CodeMCP: authorized MCP clients"), tr("Choose a client to revoke it (Escape does nothing)"), items);
  if (id === undefined) return;
  if (id === "*") { await revokeAll(d); return; }
  const g = grants.find((x) => x.id === id);
  if (g?.status !== "active") { d.ui.info(g ? tr("{0} is {1}. Run its connect flow again to reconnect it.", shown(g.clientDisplay, 60), g.status) : tr("That client is no longer listed.")); return; }
  await revokeGrant(d, id);
}

// ------------------------------------------------------------------------------------------------ connector clients

const MAX_REDIRECTS = 10;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** Splits what was typed (separated by spaces, commas or semicolons) into redirect URIs; a reason when one is not acceptable to the gateway. */
export function parseRedirectUris(text: string): { ok: true; uris: string[] } | { ok: false; reason: string } {
  const uris = [...new Set(text.split(/[\s,;]+/).filter((u) => u !== ""))];
  if (uris.length === 0) return { ok: false, reason: tr("Enter the redirect URI the connector shows.") };
  if (uris.length > MAX_REDIRECTS) return { ok: false, reason: tr("At most {0} redirect URIs.", MAX_REDIRECTS) };
  for (const raw of uris) {
    let u: URL;
    try { u = new URL(raw); } catch { return { ok: false, reason: tr("{0} is not a URL.", shown(raw, 60)) }; }
    const loopback = u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname);
    if (u.protocol !== "https:" && !loopback) return { ok: false, reason: tr("A redirect URI must use https (http only for localhost).") };
    if (u.username !== "" || u.password !== "" || u.hash !== "") return { ok: false, reason: tr("A redirect URI cannot hold credentials or a fragment.") };
  }
  return { ok: true, uris };
}

/**
 * Creates a client for a connector that cannot register itself (Gemini). The secret exists only in the gateway's answer: it is shown
 * once through the reveal port and is in no state, snapshot or log. Dismissing any question creates nothing.
 */
export async function createClient(d: OAuthFlowDeps): Promise<void> {
  const name = await d.ui.input({
    title: tr("CodeMCP: new connector client"),
    prompt: tr("A name for the connector that will use this client"),
    value: "Gemini",
    validate: (v) => (v.trim() === "" ? tr("Enter a name.") : v.trim().length > 100 ? tr("At most 100 characters.") : undefined),
  });
  if (name === undefined) return;
  const typed = await d.ui.input({
    title: tr("CodeMCP: redirect URI of the connector"),
    prompt: tr("Paste the redirect URI the connector shows (separate several with spaces)"),
    validate: (v) => { const r = parseRedirectUris(v); return r.ok ? undefined : r.reason; },
  });
  if (typed === undefined) return;
  const redirects = parseRedirectUris(typed);
  if (!redirects.ok) return;
  const created = parseCreatedClient(await d.gateway("oauth.clientCreate", { name: name.trim(), redirectUris: redirects.uris }));
  if (!created) throw new ProtocolError("InvalidRequest", "the gateway created a client but sent an answer this editor could not read; delete it in the Control Center and create it again");
  await d.ui.reveal(
    tr("Client created: {0}", shown(created.client.name, 60)),
    tr("The secret is shown only now and cannot be shown again. Choose a line to copy it; copy both into the connector before you press Escape."),
    [{ label: tr("Copy client ID"), text: created.client.clientId }, { label: tr("Copy secret"), text: created.clientSecret }],
  );
  await d.refresh();
}

async function clientList(d: OAuthFlowDeps): Promise<OAuthClient[]> {
  const list = parseClientList(await d.gateway("oauth.clients", {}));
  if (!list) throw new ProtocolError("InvalidRequest", "the gateway sent a list of OAuth clients this editor could not read");
  return list.clients;
}

/** Deletes a client after a confirmation naming it; its grants stop working. Without an id, asks which. */
export async function deleteClient(d: OAuthFlowDeps, clientId?: string): Promise<void> {
  if (clientId !== undefined && !CLIENT_ID.test(clientId)) throw new ProtocolError("InvalidRequest", "that is not a client id");
  const clients = await clientList(d);
  let id = clientId;
  if (id === undefined) {
    if (clients.length === 0) { d.ui.info(tr("No connector client exists.")); return; }
    id = await d.ui.choose<string>(tr("CodeMCP: delete a connector client"), tr("Choose a client to delete (Escape does nothing)"), clients.map((c): Choice<string> => ({ label: shown(c.name, 60), description: shown(c.clientId, 100), value: c.clientId })));
    if (id === undefined) return;
  }
  const c = clients.find((x) => x.clientId === id);
  if (!c) { d.ui.warn(tr("That client is no longer in the list.")); await d.refresh(); return; }
  const label = shown(c.name, 60);
  if (!(await d.ui.confirm(tr("Delete {0}?", label), tr("{0} ({1}) is removed and every connection that was approved through it stops working immediately. The connector must be given a new client ID and secret.", label, shown(c.clientId, 100)), tr("Delete client")))) return;
  const r = parseDeletedClient(await d.gateway("oauth.clientDelete", { clientId: c.clientId }));
  if (!r) throw new ProtocolError("InvalidRequest", "the gateway sent an answer to deleting the client that this editor could not read");
  await d.refresh();
  if (!r.deleted) d.ui.warn(tr("{0} was already gone.", label));
  else d.ui.info(r.revoked === 1 ? tr("Deleted {0} and revoked 1 connection.", label) : tr("Deleted {0} and revoked {1} connections.", label, r.revoked));
}

/** Opens the review of the consent that is waiting (asks which when several are). */
export async function reviewPending(d: OAuthFlowDeps): Promise<void> {
  const waiting = d.consents.pending();
  if (waiting.length === 0) { d.ui.info(tr("No OAuth connection is waiting for your approval.")); return; }
  let id = waiting[0]?.consentId;
  if (waiting.length > 1) {
    id = await d.ui.choose<string>(tr("CodeMCP: pending OAuth connections"), tr("Choose one to review"), waiting.map((w): Choice<string> => ({ label: w.client, description: w.open ? tr("expires in {0}", w.remainingText) : tr("waiting for the open request, expires in {0}", w.remainingText), value: w.consentId })));
  }
  if (id !== undefined && !d.consents.review(id)) d.ui.info(tr("That request is no longer waiting."));
}