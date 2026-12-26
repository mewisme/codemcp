// The MCP tool mode as the gateway reports it: effective mode, what a client is shown, and when clients have to reconnect.
import { t } from "../../i18n.js";
import type { McpModeName } from "../mcp-mode.js";
import type { Snapshot } from "../status.js";
import type { Block } from "./blocks.js";
import { staleClientBlocks } from "./whats-new-page.js";

const modeName = (m: McpModeName): string => (m === "code" ? t("presentation.mcp_mode.code") : t("presentation.mcp_mode.direct"));

export function mcpModeBlocks(s: Snapshot): Block[] {
  const m = s.mcp;
  const a = m?.actual;
  if (!m || !a) return [];
  const facts = [{ k: t("presentation.mcp_mode.effective_mode"), v: m.stale === true ? `${modeName(a.mode)} ${t("presentation.selectors.last_known_the_gateway_did_not")}` : modeName(a.mode) }];
  if (m.requested !== a.mode) facts.push({ k: t("presentation.mcp_mode.requested_mode"), v: modeName(m.requested) });
  facts.push(
    { k: t("presentation.mcp_mode.native_tools"), v: String(a.toolCount) },
    { k: t("presentation.mcp_mode.publicly_exposed_tools"), v: String(a.publicToolCount) },
  );
  return [{ t: "heading", text: t("presentation.mcp_mode.mcp_tool_mode"), level: 2 }, { t: "facts", items: facts }, ...reconnectBlocks(s)];
}

/** What a changed mode asks of clients: reconnect, and refresh stale tool lists. */
function reconnectBlocks(s: Snapshot): Block[] {
  const m = s.mcp;
  const a = m?.actual;
  if (!m || !a) return [];
  const blocks: Block[] = [];
  if (m.changed === true || a.staleSessions > 0) blocks.push({
    t: "banner", tone: "warn", icon: "debug-restart", title: t("presentation.mcp_mode.reconnect_mcp_clients"),
    text: a.staleSessions > 0 ? t("presentation.mcp_mode.sessions_still_use_the_other_mode", { sessions: a.staleSessions }) : t("presentation.mcp_mode.clients_reconnect_to_refresh"),
  });
  return [...blocks, ...staleClientBlocks(s)];
}

/** The Connections page's "Tool exposure": one row, leading to the mode setting. */
export function mcpExposureBlocks(s: Snapshot): Block[] {
  const m = s.mcp;
  const a = m?.actual;
  if (!m || !a) return [];
  const text = [
    t("presentation.mcp_mode.native_count", { count: a.toolCount }),
    t("presentation.mcp_mode.exposed_count", { count: a.publicToolCount }),
    ...(m.requested !== a.mode ? [t("presentation.mcp_mode.requested_value", { mode: modeName(m.requested) })] : []),
    ...(m.stale === true ? [t("presentation.selectors.last_known_the_gateway_did_not")] : []),
  ].join(" · ");
  const settings = t("presentation.mcp_mode.mode_settings");
  return [
    { t: "heading", text: t("presentation.mcp_mode.tool_exposure"), level: 2 },
    { t: "rows", label: t("presentation.mcp_mode.tool_exposure"), items: [{ id: "mcp.mode", icon: "package", title: t("presentation.mcp_mode.mode_title", { mode: modeName(a.mode) }), text, aside: settings, go: { label: settings, route: "settings" } }] },
    ...reconnectBlocks(s),
  ];
}
