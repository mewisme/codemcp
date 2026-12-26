// The complete MCP URL a client is given for one channel, taken only from what the gateway last reported. The page uses it to
// show the address (or why there is none) and the host resolves it again, after a fresh read, when Copy is pressed. An OpenAI
// tunnel has no address a client dials, so it is not a channel here. No credential is ever part of a URL. Pure (no `vscode`).
import { t } from "../../i18n.js";
import type { AuthRouteId, AuthSnapshot } from "../auth-policy.js";
import type { CfSlotView, CloudflareView } from "../cloudflare.js";
import type { Snapshot } from "../status.js";

export const MCP_CHANNELS = ["local", "named", "quick", "oauthQuick"] as const;
export type McpChannel = (typeof MCP_CHANNELS)[number];
export const isMcpChannel = (v: unknown): v is McpChannel => typeof v === "string" && (MCP_CHANNELS as readonly string[]).includes(v);

export const channelName = (c: McpChannel): string =>
  c === "local" ? t("common.local_mcp") : c === "named" ? t("presentation.connections_page.cloudflare_named") : c === "quick" ? t("presentation.connections_page.cloudflare_quick") : t("presentation.mcp_url.oauth_quick");

export type McpUrl = { url: string } | { reason: string };

/** The public origin with `/mcp`, refusing anything that could carry a secret or is not a plain HTTPS origin. */
function publicMcp(origin: string | undefined): McpUrl {
  try {
    const u = new URL(origin ?? "");
    if (u.protocol === "https:" && u.username === "" && u.password === "" && u.search === "" && u.hash === "" && u.pathname === "/") return { url: `${u.origin}/mcp` };
  } catch { /* not a URL */ }
  return { reason: t("presentation.mcp_url.the_gateway_has_not_reported_an") };
}

/** Why a connector that is not registered cannot be dialled yet. */
function connectorReason(slot: CfSlotView): string | undefined {
  switch (slot.state) {
    case "ready": return undefined;
    case "auth_failed": return t("presentation.connections_page.auth_failed_token_refused");
    case "failed": return t("presentation.connections_page.unavailable_failed");
    case "stopping": case "stopped": return t("presentation.mcp_url.the_tunnel_is_stopped");
    default: return t("presentation.mcp_url.the_tunnel_is_still_connecting");
  }
}

function named(c: CloudflareView): McpUrl {
  if (!c.namedEnabled) return { reason: t("presentation.connections_page.turn_the_named_tunnel_on_and") };
  if (c.blocker !== undefined) return { reason: c.blocker };
  if (c.named.state === "waiting_for_remote_config" || (c.named.state === "ready" && c.named.routesReady !== true)) return { reason: t("presentation.connections_page.waiting_for_remote_configuration") };
  const reason = connectorReason(c.named);
  if (reason !== undefined) return { reason };
  return publicMcp(c.named.hostname === undefined ? undefined : `https://${c.named.hostname}`);
}

function quick(slot: CfSlotView | undefined): McpUrl {
  if (slot?.configured !== true) return { reason: t("presentation.mcp_url.the_quick_tunnel_is_not_running") };
  const reason = connectorReason(slot);
  return reason === undefined ? publicMcp(slot.url) : { reason };
}

const ROUTE_OF: Record<McpChannel, AuthRouteId> = { local: "local", named: "named", quick: "quick", oauthQuick: "oauth" };

/** A route that requires a credential but has no usable kind refuses every request, so its address is not offered. An unread policy blocks nothing. */
function unusable(auth: AuthSnapshot | undefined, channel: McpChannel): boolean {
  if (auth?.requireAuth !== true) return false;
  const route = auth.routes.find((r) => r.id === ROUTE_OF[channel]);
  return route !== undefined && route.configured && route.layer !== "access" && route.effective.length === 0;
}

export function mcpUrlOf(s: Pick<Snapshot, "link" | "localHttp" | "cloudflare">, channel: McpChannel, auth?: AuthSnapshot): McpUrl {
  const r = addressOf(s, channel);
  return "url" in r && unusable(auth, channel) ? { reason: t("presentation.mcp_url.no_sign_in_method_can_use") } : r;
}

function addressOf(s: Pick<Snapshot, "link" | "localHttp" | "cloudflare">, channel: McpChannel): McpUrl {
  if (s.link.state !== "attached") return { reason: t("common.not_attached_to_the_gateway") };
  const stale = { reason: t("presentation.connections_page.unavailable_the_gateway_did_not_answer") };
  if (channel === "local") {
    const lh = s.localHttp;
    if (!lh || lh.stale === true) return stale;
    if (!lh.enabled || lh.actual?.enabled !== true) return { reason: t("ui.local_http.turn_on_local_mcp_http_first") };
    return lh.actual.url === null ? { reason: t("presentation.mcp_url.the_gateway_has_not_reported_an") } : { url: lh.actual.url };
  }
  const c = s.cloudflare;
  if (!c || c.stale === true) return stale;
  return channel === "named" ? named(c) : quick(channel === "quick" ? c.quick : c.oauthQuick);
}

export interface CopyMcpUrlDeps {
  /** Reads the channel's live state again. */
  refresh(channel: McpChannel): Promise<void>;
  snapshot(): Pick<Snapshot, "link" | "localHttp" | "cloudflare">;
  /** The authentication policy read now; undefined when it cannot be read. */
  authPolicy(): Promise<AuthSnapshot | undefined>;
  write(text: string): PromiseLike<void>;
}

export type CopyResult = { ok: true } | { ok: false; reason: string };

/** Resolves the URL at the moment of the click and writes it; nothing is written when there is no current address. */
export async function copyMcpUrl(channel: McpChannel, d: CopyMcpUrlDeps): Promise<CopyResult> {
  const [, auth] = await Promise.all([d.refresh(channel), d.authPolicy()]);
  const r = mcpUrlOf(d.snapshot(), channel, auth);
  if ("reason" in r) return { ok: false, reason: r.reason };
  await d.write(r.url);
  return { ok: true };
}
