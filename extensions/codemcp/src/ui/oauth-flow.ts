// What happens when the person enables, changes, tests, copies or revokes OAuth, or picks how clients authenticate. Free of
// `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never a modal), the gateway is called
// only after an explicit choice, dismissing does nothing, nothing is copied that is not public, and no message claims more than
// the gateway reported. A token, code or secret is never read, shown, copied or logged here: none is part of the contract.
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "./models.js";
import type { Choice } from "./operations-flow.js";
import { shown, type PendingConsent } from "./oauth-consent.js";
import {
  CLIENT_ID, GRANT_ID, identityLabel, issuerChangeWarning, issuerWouldChange, noAuthRisk, parseClientList, parseCreatedClient, parseDeletedClient, parseGrantPage, parseOAuthTest, scopeInfo, validatePublicUrl, type AuthChange, type AuthMode, type OAuthClient, type OAuthGrant, type OAuthStatus, type OAuthTestResult,
} from "./oauth.js";
import { activeWorkspaceIdentity, copyBlockedReason, currentMode, localAuthOf } from "./presentation/oauth-page.js";
import { t } from "../i18n.js";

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
  setAuthChange(change: AuthChange | undefined): void;
  consents: ReviewPort;
  now(): number;
}

const statusOf = async (d: OAuthFlowDeps): Promise<OAuthStatus | undefined> => { await d.refresh(); return d.state().oauth; };

/** The own-URL question. Resolves the validated origin, `null` for "let CodeMCP choose", or `undefined` when dismissed. */
async function askUrl(d: OAuthFlowDeps, current: string): Promise<string | null | undefined> {
  const text = await d.ui.input({
    title: t("ui.oauth_flow.codemcp_your_own_https_url_for"),
    prompt: t("ui.oauth_flow.only_if_you_publish_codemcp_yourself"),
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
    if (!(await d.ui.confirm(t("ui.oauth_flow.change_the_oauth_public_url"), `${issuerChangeWarning()}${has ? ` ${t("ui.oauth_flow.authorized_clients_will_stop_working", { count: status.grants.total })}` : ""}`, t("ui.oauth_flow.change_url")))) return false;
    confirmed = true;
  }
  const payload = (): Record<string, unknown> => ({ enabled, ...(origin !== undefined ? { publicUrl: origin } : {}), ...(confirmed ? { confirmIssuerChange: true } : {}) });
  try {
    await d.gateway("oauth.configure", payload());
  } catch (e) {
    const why = e instanceof Error ? e.message : "";
    if (confirmed || !/issuer/i.test(why)) throw e;
    if (!(await d.ui.confirm(t("ui.oauth_flow.change_the_oauth_public_url"), issuerChangeWarning(), t("ui.oauth_flow.change_url")))) return false;
    confirmed = true;
    await d.gateway("oauth.configure", payload());
  }
  await d.refresh();
  return true;
}

/** Turns OAuth on. No address is asked for: the gateway uses the Named Tunnel when one is set up in OAuth mode, otherwise it starts a Quick Tunnel. */
export async function enableOAuth(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const wasOpen = localAuthOf(d.state()) === "none";
  if (wasOpen) await d.gateway("ingress.setLocalAuth", { mode: "bearer" });
  let on = false;
  try {
    on = await configure(d, status, true, undefined);
  } finally {
    // OAuth did not turn on: the local endpoint goes back to the way it was. A failed restore leaves the stricter token.
    if (!on && wasOpen) await d.gateway("ingress.setLocalAuth", { mode: "none", acknowledge: true }).catch(() => undefined);
  }
  if (!on) return;
  await d.refresh();
  const after = d.state().oauth;
  const where = after?.issuer ? t("ui.oauth_flow.at_issuer", { issuer: after.issuer }) : "";
  switch (after?.ingress) {
    case "named": d.ui.info(t("ui.oauth_flow.oauth_is_on_through_your_named", { where })); break;
    case "quick": d.ui.info(t("ui.oauth_flow.oauth_is_on_through_a_temporary", { where })); break;
    case "manual": d.ui.info(t("ui.oauth_flow.oauth_is_on_at_your_own", { where, value: after.localOriginUrl !== "" ? after.localOriginUrl : t("ui.oauth_flow.the_local_address_in_the_control") })); break;
    default: d.ui.info(t("ui.oauth_flow.oauth_is_on_the_address_is"));
  }
}

/** Moves OAuth between the Named Tunnel and a Quick Tunnel. The public address changes, so this says so and asks first. */
export async function switchIngress(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(t("ui.oauth_flow.turn_oauth_on_before_switching_its")); return; }
  if ((status.ingress !== "named" && status.ingress !== "quick") || !status.available.includes("named")) { d.ui.info(t("ui.oauth_flow.there_is_nothing_to_switch_to")); return; }
  const target = status.ingress === "named" ? "quick" : "named";
  const where = target === "named" ? t("ui.oauth_flow.your_named_tunnel") : t("ui.oauth_flow.a_quick_tunnel");
  const has = status.grants.total > 0 ? ` ${t("ui.oauth_flow.authorized_client_s_will_stop_working", { total: status.grants.total })}` : "";
  if (!(await d.ui.confirm(t("ui.oauth_flow.switch_the_oauth_address"), `${t("ui.oauth_flow.oauth_will_move_to_the_public", { where })}${has}`, t("ui.oauth_flow.switch_address")))) return;
  await d.gateway("oauth.configure", { enabled: true, ingress: target, confirmIssuerChange: true });
  await d.refresh();
  const after = d.state().oauth;
  d.ui.info(t("ui.oauth_flow.oauth_now_uses", { where, value: after?.issuer ? `: ${after.issuer}` : "" }));
}

export async function setPublicUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const origin = await askUrl(d, status?.issuer ?? "");
  if (origin === undefined) return;
  if (!(await configure(d, status, status?.enabled === true, origin))) return;
  if (origin === null) { d.ui.info(t("ui.oauth_flow.codemcp_now_chooses_the_oauth_address")); return; }
  d.ui.info(status?.enabled === true ? t("ui.oauth_flow.the_oauth_public_url_was_updated") : t("ui.oauth_flow.the_oauth_public_url_was_saved"));
}

export async function disableOAuth(d: OAuthFlowDeps): Promise<boolean> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(t("ui.oauth_flow.oauth_is_already_off")); return true; }
  if (!(await d.ui.confirm(t("ui.oauth_flow.turn_oauth_off_2"), t("ui.oauth_flow.clients_that_connect_through_oauth_can"), t("ui.oauth_flow.turn_oauth_off")))) return false;
  await d.gateway("oauth.configure", { enabled: false });
  await d.refresh();
  d.ui.info(t("ui.oauth_flow.oauth_is_off"));
  return true;
}

/**
 * A method chosen on the page or in the Quick Pick. The page keeps the previous one marked until the gateway has answered;
 * a failure is kept beside it with a retry.
 */
export async function setMode(d: OAuthFlowDeps, mode: AuthMode): Promise<void> {
  if (d.state().authChange?.phase === "pending") return;
  const from = currentMode(d.state());
  d.setAuthChange({ mode, ...(from !== undefined ? { from } : {}), phase: "pending" });
  try {
    await applyMode(d, mode);
  } catch (e) {
    d.setAuthChange({ mode, phase: "failed", error: shown(e instanceof Error ? e.message : String(e), 240) });
    await d.refresh().catch(() => undefined);
    throw e;
  }
  d.setAuthChange(undefined);
}

async function applyMode(d: OAuthFlowDeps, mode: AuthMode): Promise<void> {
  const st = d.state();
  const local = localAuthOf(st);
  if (mode === "oauth") {
    if (st.oauth?.enabled === true && local !== "none") { d.ui.info(t("ui.oauth_flow.oauth_is_already_on")); return; }
    const detail = local === "none" ? `${t("ui.oauth_flow.codemcp_publishes_a_public_https_address")} ${t("ui.oauth_flow.the_local_endpoint_will_need_a_token")}` : t("ui.oauth_flow.codemcp_publishes_a_public_https_address");
    if (!(await d.ui.confirm(t("ui.oauth_flow.turn_oauth_on"), detail, t("ui.oauth_flow.turn_oauth_on_2")))) return;
    await enableOAuth(d);
    return;
  }
  if (mode === "bearer") {
    if (local === "none") {
      await d.gateway("ingress.setLocalAuth", { mode: "bearer" });
      d.ui.info(t("ui.oauth_flow.the_local_mcp_endpoint_uses_a"));
    }
    if (st.oauth?.enabled === true && !(await disableOAuth(d))) { await d.refresh(); return; }
    await d.refresh();
    return;
  }
  if (local === "none") { d.ui.info(t("ui.oauth_flow.the_local_mcp_endpoint_already_needs")); return; }
  if (st.oauth?.enabled === true) {
    d.ui.warn(t("ui.oauth_flow.turn_oauth_off_first_no_authentication"));
    return;
  }
  if (!(await d.ui.confirm(t("ui.oauth_flow.turn_off_authentication_for_the_local"), noAuthRisk(), t("ui.oauth_flow.turn_off_authentication")))) return;
  await d.gateway("ingress.setLocalAuth", { mode: "none", acknowledge: true });
  await d.refresh();
  d.ui.warn(t("ui.oauth_flow.the_local_mcp_endpoint_needs_no"));
}

export async function copyUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const blocked = copyBlockedReason(status);
  if (blocked !== undefined || status === undefined) { d.ui.warn(t("ui.oauth_flow.the_oauth_mcp_url_cannot_be", { value: blocked ?? "" }).trim()); return; }
  await d.ui.copy(status.mcpUrl);
  d.ui.info(t("ui.oauth_flow.copied_the_oauth_mcp_url_it"));
}

export async function testConnection(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(t("ui.oauth_flow.turn_oauth_on_before_testing_it")); return; }
  const result = parseOAuthTest(await d.gateway("oauth.test", {}));
  if (!result) throw new ProtocolError("InvalidRequest", "the gateway sent a test result this editor could not read");
  d.setTest(result);
  await d.refresh();
  const failed = result.checks.filter((c) => !c.ok).map((c) => c.id.replace(/[._:-]+/g, " "));
  if (result.ok && failed.length === 0) d.ui.info(t("ui.oauth_flow.oauth_test_passed_checks", { count: result.checks.length, list: result.checks.map((c) => c.id.replace(/[._:-]+/g, " ")).join("; ") }));
  else d.ui.warn(failed.length ? t("ui.oauth_flow.oauth_test_failed_open_the_control", { detail: failed.slice(0, 4).join(", ") }) : t("ui.oauth_flow.oauth_test_failed_open_the_control_2"));
}

// ------------------------------------------------------------------------------------------------ authorized clients

const when = (ms: number | null, now: number, never: string): string => {
  if (ms === null) return never;
  const s = Math.floor(Math.abs(now - ms) / 1000);
  if (s < 60) return t("ui.oauth_flow.just_now");
  const when = s < 3600 ? t("ui.oauth_flow.value_min", { value: Math.floor(s / 60) }) : s < 86400 ? t("ui.oauth_flow.value_h", { value: Math.floor(s / 3600) }) : t("ui.oauth_flow.value_d", { value: Math.floor(s / 86400) });
  return now >= ms ? t("ui.oauth_flow.when_ago", { when }) : t("ui.oauth_flow.in_when", { when });
};

function hostOf(g: OAuthGrant): string {
  if (g.identity !== "cimd") return "";
  try { return new URL(g.clientId).host; } catch { return ""; }
}

export function grantChoice(g: OAuthGrant, now: number, here: string | undefined): Choice<string> {
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const scopes = g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? "!" : ""}`).join(", ") || t("ui.oauth_flow.no_permissions");
  return {
    label: shown(g.clientDisplay, 60),
    description: `${g.status}${other ? ` · ${t("ui.oauth_flow.denied_approved_for_another_workspace")}` : ""} · ${scopes}`,
    detail: `${shown(identityLabel(g.identity, hostOf(g)), 100)} · ${t("ui.oauth_flow.connected", { connected: when(g.createdMs, now, t("ui.oauth_flow.never")) })} · ${t("ui.oauth_flow.last_used", { used: when(g.lastUsedMs, now, t("ui.oauth_flow.never")) })} · ${t("ui.oauth_flow.expires_expires", { expires: when(g.expiresMs, now, t("ui.oauth_flow.never")) })}`,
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
  if (!g) { d.ui.warn(t("ui.oauth_flow.that_client_is_no_longer_in")); await d.refresh(); return; }
  if (!(await d.ui.confirm(t("ui.oauth_flow.revoke_revoke", { revoke: shown(g.clientDisplay, 60) }), t("ui.oauth_flow.stops_working_immediately_and_its_tokens", { value: shown(g.clientDisplay, 60) }), t("ui.oauth_flow.revoke_client")))) return;
  await d.gateway("oauth.revoke", { grantId: g.id });
  await d.refresh();
  d.ui.info(t("ui.oauth_flow.revoked_revoked", { revoked: shown(g.clientDisplay, 60) }));
}

/** Irreversibly forgets a revoked grant's history and token hashes. This is
 * NOT a revocation action; the gateway refuses deletion of active grants. */
export async function deleteRevokedGrant(d: OAuthFlowDeps, grantId: string): Promise<void> {
  if (!GRANT_ID.test(grantId)) throw new ProtocolError("InvalidRequest", "that is not a grant id");
  const grant = d.state().oauthGrants?.grants.find((g) => g.id === grantId);
  if (!grant || grant.status !== "revoked") {
    d.ui.warn(t("ui.oauth_flow.only_revoked_clients_can_be_deleted"));
    await d.refresh();
    return;
  }
  const name = shown(grant.clientDisplay, 60);
  if (!(await d.ui.confirm(
    t("ui.oauth_flow.delete_revoked_client", { name }),
    t("ui.oauth_flow.permanently_remove_this_revoked_authorization_and"),
    t("ui.oauth_flow.delete_record"),
  ))) return;
  const result = await d.gateway("oauth.deleteRevoked", { grantId });
  if (typeof result.deleted !== "boolean") throw new ProtocolError("InvalidRequest", "unreadable OAuth delete response");
  await d.refresh();
  if (result.deleted) d.ui.info(t("ui.oauth_flow.deleted_revoked_client", { name }));
  else d.ui.warn(t("ui.oauth_flow.that_revoked_client_is_no_longer"));
}

export async function revokeAll(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const n = status?.grants.active ?? 0;
  if (n === 0) { d.ui.info(t("ui.oauth_flow.no_authorized_client_is_active")); return; }
  if (!(await d.ui.confirm(t("ui.oauth_flow.revoke_every_authorized_mcp_client"), t("ui.oauth_flow.clients_stop_working_immediately_each_must", { count: n }), t("ui.oauth_flow.revoke_all_clients")))) return;
  await d.gateway("oauth.revokeAll", {});
  await d.refresh();
  d.ui.info(t("ui.oauth_flow.revoked_every_authorized_client"));
}

/** The Quick Pick list: one line per client, choosing an active one asks to revoke it. */
export async function showClients(d: OAuthFlowDeps): Promise<void> {
  const grants = await grantList(d);
  if (grants.length === 0) { d.ui.info(t("ui.oauth_flow.no_mcp_client_is_authorized_when")); return; }
  const here = activeWorkspaceIdentity(d.state());
  const active = grants.filter((g) => g.status === "active");
  const items: Choice<string>[] = [
    { label: t("ui.oauth_flow.active_of_shown", { count: active.length, count2: grants.length }), description: t("ui.oauth_flow.choose_an_active_client_to_revoke"), separator: true },
    ...grants.map((g) => grantChoice(g, d.now(), here)),
    ...(active.length > 0 ? [{ label: t("ui.oauth_flow.revoke_all"), description: t("ui.oauth_flow.every_active_client"), detail: t("ui.oauth_flow.you_are_asked_to_confirm"), value: "*" }] : []),
  ];
  const id = await d.ui.choose<string>(t("ui.oauth_flow.codemcp_authorized_mcp_clients"), t("ui.oauth_flow.choose_a_client_to_revoke_it"), items);
  if (id === undefined) return;
  if (id === "*") { await revokeAll(d); return; }
  const g = grants.find((x) => x.id === id);
  if (g?.status !== "active") { d.ui.info(g ? t("ui.oauth_flow.is_run_its_connect_flow_again", { value: shown(g.clientDisplay, 60), status: g.status }) : t("ui.oauth_flow.that_client_is_no_longer_listed")); return; }
  await revokeGrant(d, id);
}

// ------------------------------------------------------------------------------------------------ connector clients

const MAX_REDIRECTS = 10;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** Splits what was typed (separated by spaces, commas or semicolons) into redirect URIs; a reason when one is not acceptable to the gateway. */
export function parseRedirectUris(text: string): { ok: true; uris: string[] } | { ok: false; reason: string } {
  const uris = [...new Set(text.split(/[\s,;]+/).filter((u) => u !== ""))];
  if (uris.length === 0) return { ok: false, reason: t("ui.oauth_flow.enter_the_redirect_uri_the_connector") };
  if (uris.length > MAX_REDIRECTS) return { ok: false, reason: t("ui.oauth_flow.at_most_redirect_uris", { MAX_REDIRECTS }) };
  for (const raw of uris) {
    let u: URL;
    try { u = new URL(raw); } catch { return { ok: false, reason: t("ui.oauth_flow.is_not_a_url", { value: shown(raw, 60) }) }; }
    const loopback = u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname);
    if (u.protocol !== "https:" && !loopback) return { ok: false, reason: t("ui.oauth_flow.a_redirect_uri_must_use_https") };
    if (u.username !== "" || u.password !== "" || u.hash !== "") return { ok: false, reason: t("ui.oauth_flow.a_redirect_uri_cannot_hold_credentials") };
  }
  return { ok: true, uris };
}

/**
 * Creates a client for a connector that cannot register itself (Gemini). The secret exists only in the gateway's answer: it is shown
 * once through the reveal port and is in no state, snapshot or log. Dismissing any question creates nothing.
 */
export async function createClient(d: OAuthFlowDeps): Promise<void> {
  const name = await d.ui.input({
    title: t("ui.oauth_flow.codemcp_new_connector_client"),
    prompt: t("ui.oauth_flow.a_name_for_the_connector_that"),
    validate: (v) => (v.trim().length > 100 ? t("ui.oauth_flow.at_most_100_characters") : undefined),
  });
  if (name === undefined) return;
  const typed = await d.ui.input({
    title: t("ui.oauth_flow.codemcp_redirect_uri_of_the_connector"),
    prompt: t("ui.oauth_flow.paste_the_redirect_uri_the_connector"),
    validate: (v) => { const r = parseRedirectUris(v); return r.ok ? undefined : r.reason; },
  });
  if (typed === undefined) return;
  const redirects = parseRedirectUris(typed);
  if (!redirects.ok) return;
  const created = parseCreatedClient(await d.gateway("oauth.clientCreate", { name: name.trim(), redirectUris: redirects.uris }));
  if (!created) throw new ProtocolError("InvalidRequest", "the gateway created a client but sent an answer this editor could not read; delete it in the Control Center and create it again");
  await d.ui.reveal(
    t("ui.oauth_flow.client_created", { created: shown(created.client.name, 60) }),
    t("ui.oauth_flow.the_secret_is_shown_only_now"),
    [{ label: t("ui.oauth_flow.copy_client_id"), text: created.client.clientId }, { label: t("ui.oauth_flow.copy_secret"), text: created.clientSecret }],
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
    if (clients.length === 0) { d.ui.info(t("ui.oauth_flow.no_connector_client_exists")); return; }
    id = await d.ui.choose<string>(t("ui.oauth_flow.codemcp_delete_a_connector_client"), t("ui.oauth_flow.choose_a_client_to_delete_escape"), clients.map((c): Choice<string> => ({ label: shown(c.name, 60), description: shown(c.clientId, 100), value: c.clientId })));
    if (id === undefined) return;
  }
  const c = clients.find((x) => x.clientId === id);
  if (!c) { d.ui.warn(t("ui.oauth_flow.that_client_is_no_longer_in")); await d.refresh(); return; }
  const label = shown(c.name, 60);
  if (!(await d.ui.confirm(t("ui.oauth_flow.delete_label", { label }), t("ui.oauth_flow.is_removed_and_every_connection_that", { label, value: shown(c.clientId, 100) }), t("ui.oauth_flow.delete_client")))) return;
  const r = parseDeletedClient(await d.gateway("oauth.clientDelete", { clientId: c.clientId }));
  if (!r) throw new ProtocolError("InvalidRequest", "the gateway sent an answer to deleting the client that this editor could not read");
  await d.refresh();
  if (!r.deleted) d.ui.warn(t("ui.oauth_flow.was_already_gone", { label }));
  else d.ui.info(r.revoked === 1 ? t("ui.oauth_flow.deleted_and_revoked_1_connection", { label }) : t("ui.oauth_flow.deleted_and_revoked_connections", { label, revoked: r.revoked }));
}

/** Opens the review of the consent that is waiting (asks which when several are). */
export async function reviewPending(d: OAuthFlowDeps): Promise<void> {
  const waiting = d.consents.pending();
  if (waiting.length === 0) { d.ui.info(t("ui.oauth_flow.no_oauth_connection_is_waiting_for")); return; }
  let id = waiting[0]?.consentId;
  if (waiting.length > 1) {
    id = await d.ui.choose<string>(t("ui.oauth_flow.codemcp_pending_oauth_connections"), t("ui.oauth_flow.choose_one_to_review"), waiting.map((w): Choice<string> => ({ label: w.client, description: w.open ? t("ui.oauth_flow.expires_in", { remainingText: w.remainingText }) : t("ui.oauth_flow.waiting_for_the_open_request_expires", { remainingText: w.remainingText }), value: w.consentId })));
  }
  if (id !== undefined && !d.consents.review(id)) d.ui.info(t("ui.oauth_flow.that_request_is_no_longer_waiting"));
}