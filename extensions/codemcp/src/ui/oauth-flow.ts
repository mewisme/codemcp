// What happens when the person enables, changes, tests, copies or revokes OAuth, or picks how clients authenticate. Free of
// `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never a modal), the gateway is called
// only after an explicit choice, dismissing does nothing, nothing is copied that is not public, and no message claims more than
// the gateway reported. A token, code or secret is never read, shown, copied or logged here: none is part of the contract.
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "./models.js";
import type { Choice } from "./operations-flow.js";
import { shown, type PendingConsent } from "./oauth-consent.js";
import {
  GRANT_ID, identityLabel, ISSUER_CHANGE_WARNING, issuerWouldChange, NO_AUTH_RISK, parseGrantPage, parseOAuthTest, scopeInfo, validatePublicUrl, type AuthMode, type OAuthGrant, type OAuthStatus, type OAuthTestResult,
} from "./oauth.js";
import { activeWorkspaceIdentity, copyBlockedReason, localAuthOf } from "./presentation/oauth-page.js";

export interface OAuthFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A Quick Pick yes/no with Cancel as the default. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** An Input Box; `undefined` when dismissed. The validator returns a message or `undefined`. */
  input(opts: { title: string; prompt: string; value?: string; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  copy(text: string): Promise<void>;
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
    title: "CodeMCP: your own HTTPS URL for OAuth",
    prompt: "Only if you publish CodeMCP yourself: the https:// address MCP clients will use (origin only, for example https://mcp.example.com); you route your own tunnel or proxy to the local address shown in the Control Center. Leave it empty to let CodeMCP choose (Named Tunnel, otherwise a Quick Tunnel).",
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
    if (!(await d.ui.confirm("Change the OAuth public URL?", `${ISSUER_CHANGE_WARNING}${has ? ` ${status.grants.total} authorized client${status.grants.total === 1 ? "" : "s"} will stop working.` : ""}`, "Change URL"))) return false;
    confirmed = true;
  }
  const payload = (): Record<string, unknown> => ({ enabled, ...(origin !== undefined ? { publicUrl: origin } : {}), ...(confirmed ? { confirmIssuerChange: true } : {}) });
  try {
    await d.gateway("oauth.configure", payload());
  } catch (e) {
    const why = e instanceof Error ? e.message : "";
    if (confirmed || !/issuer/i.test(why)) throw e;
    if (!(await d.ui.confirm("Change the OAuth public URL?", ISSUER_CHANGE_WARNING, "Change URL"))) return false;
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
  const where = after?.issuer ? ` at ${after.issuer}` : "";
  switch (after?.ingress) {
    case "named": d.ui.info(`OAuth is on through your Named Tunnel${where}. Use Copy OAuth MCP URL.`); break;
    case "quick": d.ui.info(`OAuth is on through a temporary Quick Tunnel${where}. Its address changes whenever it restarts and clients must then be added again; set up a Named Tunnel in OAuth mode for a stable address. A new address can take about half a minute to start answering. Use Copy OAuth MCP URL.`); break;
    case "manual": d.ui.info(`OAuth is on at your own URL${where}. CodeMCP did not publish it: route your tunnel or proxy to ${after.localOriginUrl !== "" ? after.localOriginUrl : "the local address in the Control Center"}. Then use Copy OAuth MCP URL.`); break;
    default: d.ui.info("OAuth is on. The address is being prepared; use Copy OAuth MCP URL when the state is Ready.");
  }
}

export async function setPublicUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const origin = await askUrl(d, status?.issuer ?? "");
  if (origin === undefined) return;
  if (!(await configure(d, status, status?.enabled === true, origin))) return;
  if (origin === null) { d.ui.info("CodeMCP now chooses the OAuth address: your Named Tunnel in OAuth mode, otherwise a Quick Tunnel."); return; }
  d.ui.info(status?.enabled === true ? "The OAuth public URL was updated." : "The OAuth public URL was saved. OAuth is still off: turn it on when you are ready.");
}

export async function disableOAuth(d: OAuthFlowDeps): Promise<boolean> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info("OAuth is already off."); return true; }
  if (!(await d.ui.confirm("Turn OAuth off?", "Clients that connect through OAuth can no longer reach CodeMCP until you turn it on again. Turning it off never switches to a bearer token or to no authentication for them. Authorized clients are kept unless you revoke them.", "Turn OAuth off"))) return false;
  await d.gateway("oauth.configure", { enabled: false });
  await d.refresh();
  d.ui.info("OAuth is off.");
  return true;
}

export async function setMode(d: OAuthFlowDeps, mode: AuthMode): Promise<void> {
  const st = d.state();
  const local = localAuthOf(st);
  if (mode === "oauth") {
    if (st.oauth?.enabled === true) { d.ui.info("OAuth is already on."); return; }
    await enableOAuth(d);
    return;
  }
  if (mode === "bearer") {
    if (local === "none") {
      await d.gateway("ingress.setLocalAuth", { mode: "bearer" });
      d.ui.info("The local MCP endpoint uses a bearer token again.");
    }
    if (st.oauth?.enabled === true && !(await disableOAuth(d))) { await d.refresh(); return; }
    await d.refresh();
    return;
  }
  if (local === "none") { d.ui.info("The local MCP endpoint already needs no authentication."); return; }
  if (st.oauth?.enabled === true) {
    d.ui.warn("Turn OAuth off first: no authentication is refused while an OAuth origin is configured.");
    return;
  }
  if (!(await d.ui.confirm("Turn off authentication for the local MCP endpoint?", NO_AUTH_RISK, "Turn off authentication"))) return;
  await d.gateway("ingress.setLocalAuth", { mode: "none", acknowledge: true });
  await d.refresh();
  d.ui.warn("The local MCP endpoint needs no token until the gateway restarts or you choose Bearer token. Use this for local development only.");
}

export async function copyUrl(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const blocked = copyBlockedReason(status);
  if (blocked !== undefined || status === undefined) { d.ui.warn(`The OAuth MCP URL cannot be copied yet. ${blocked ?? ""}`.trim()); return; }
  await d.ui.copy(status.mcpUrl);
  d.ui.info("Copied the OAuth MCP URL. It is a public address and holds no token: add it to the client and approve the connection here.");
}

export async function testConnection(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn("Turn OAuth on before testing it."); return; }
  const result = parseOAuthTest(await d.gateway("oauth.test", {}));
  if (!result) throw new ProtocolError("InvalidRequest", "the gateway sent a test result this editor could not read");
  d.setTest(result);
  await d.refresh();
  const failed = result.checks.filter((c) => !c.ok).map((c) => c.id.replace(/[._:-]+/g, " "));
  if (result.ok && failed.length === 0) d.ui.info(`OAuth test passed (${result.checks.length} check${result.checks.length === 1 ? "" : "s"}).`);
  else d.ui.warn(`OAuth test failed${failed.length ? `: ${failed.slice(0, 4).join(", ")}` : ""}. Open the Control Center → Connections for each check.`);
}

// ------------------------------------------------------------------------------------------------ authorized clients

const when = (ms: number | null, now: number, never: string): string => {
  if (ms === null) return never;
  const s = Math.floor(Math.abs(now - ms) / 1000);
  const t = s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
  return t === "just now" ? t : now >= ms ? `${t} ago` : `in ${t}`;
};

function hostOf(g: OAuthGrant): string {
  if (g.identity !== "cimd") return "";
  try { return new URL(g.clientId).host; } catch { return ""; }
}

export function grantChoice(g: OAuthGrant, now: number, here: string | undefined): Choice<string> {
  const other = g.workspace !== undefined && here !== undefined && g.workspace.identity !== here;
  const scopes = g.scopes.map((s) => `${scopeInfo(s).word}${scopeInfo(s).high ? "!" : ""}`).join(", ") || "no permissions";
  return {
    label: shown(g.clientDisplay, 60),
    description: `${g.status}${other ? " · denied: approved for another workspace" : ""} · ${scopes}`,
    detail: `${shown(identityLabel(g.identity, hostOf(g)), 100)} · connected ${when(g.createdMs, now, "never")} · last used ${when(g.lastUsedMs, now, "never")} · expires ${when(g.expiresMs, now, "never")}`,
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
  if (!g) { d.ui.warn("That client is no longer in the list."); await d.refresh(); return; }
  if (!(await d.ui.confirm(`Revoke ${shown(g.clientDisplay, 60)}?`, `${shown(g.clientDisplay, 60)} stops working immediately and its tokens are refused. To use it again the client must run its connect flow and you approve it once more.`, "Revoke client"))) return;
  await d.gateway("oauth.revoke", { grantId: g.id });
  await d.refresh();
  d.ui.info(`Revoked ${shown(g.clientDisplay, 60)}.`);
}

export async function revokeAll(d: OAuthFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const n = status?.grants.active ?? 0;
  if (n === 0) { d.ui.info("No authorized client is active."); return; }
  if (!(await d.ui.confirm("Revoke every authorized MCP client?", `${n} client${n === 1 ? " stops" : "s stop"} working immediately. Each must run its own connect flow again and you approve it once more.`, "Revoke all clients"))) return;
  await d.gateway("oauth.revokeAll", {});
  await d.refresh();
  d.ui.info("Revoked every authorized client.");
}

/** The Quick Pick list: one line per client, choosing an active one asks to revoke it. */
export async function showClients(d: OAuthFlowDeps): Promise<void> {
  const grants = await grantList(d);
  if (grants.length === 0) { d.ui.info("No MCP client is authorized. When one connects through OAuth you approve it once in the editor."); return; }
  const here = activeWorkspaceIdentity(d.state());
  const active = grants.filter((g) => g.status === "active");
  const items: Choice<string>[] = [
    { label: `${active.length} active of ${grants.length} shown`, description: "Choose an active client to revoke it", separator: true },
    ...grants.map((g) => grantChoice(g, d.now(), here)),
    ...(active.length > 0 ? [{ label: "Revoke all…", description: "Every active client", detail: "You are asked to confirm.", value: "*" }] : []),
  ];
  const id = await d.ui.choose<string>("CodeMCP: authorized MCP clients", "Choose a client to revoke it (Escape does nothing)", items);
  if (id === undefined) return;
  if (id === "*") { await revokeAll(d); return; }
  const g = grants.find((x) => x.id === id);
  if (g?.status !== "active") { d.ui.info(`${g ? shown(g.clientDisplay, 60) : "That client"} is ${g?.status ?? "no longer listed"}. ${g ? "Run its connect flow again to reconnect it." : ""}`.trim()); return; }
  await revokeGrant(d, id);
}

/** Opens the review of the consent that is waiting (asks which when several are). */
export async function reviewPending(d: OAuthFlowDeps): Promise<void> {
  const waiting = d.consents.pending();
  if (waiting.length === 0) { d.ui.info("No OAuth connection is waiting for your approval."); return; }
  let id = waiting[0]?.consentId;
  if (waiting.length > 1) {
    id = await d.ui.choose<string>("CodeMCP: pending OAuth connections", "Choose one to review", waiting.map((w): Choice<string> => ({ label: w.client, description: `expires in ${w.remainingText}`, value: w.consentId })));
  }
  if (id !== undefined && !d.consents.review(id)) d.ui.info("That request is no longer waiting.");
}
