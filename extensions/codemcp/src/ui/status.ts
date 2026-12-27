import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "./coordination.js";
import type { Link } from "./supervisor.js";
import type { CloudflareView } from "./cloudflare.js";
import type { TunnelView } from "./tunnel.js";
import type { LocalHttpView } from "./local-http.js";
import type { McpModeView } from "./mcp-mode.js";
import type { WhatsNewView } from "./whats-new.js";
import { t } from "../i18n.js";

export type Severity = "ok" | "warn" | "error" | "pending";

export type CompanionState =
  | { state: "connecting" }
  | { state: "connected"; hello: HelloResult }
  | { state: "missing"; reason: string }
  | { state: "incompatible"; reason: string }
  | { state: "disconnected"; reason: string };

export interface Snapshot {
  componentVersion: string;
  protocolVersion: number;
  windowInstanceId: string;
  companion: CompanionState;
  link: Link;
  coordination: CoordinationView;
  /** This window's workspace folder names, in root index order. */
  folders?: string[] | undefined;
  openai?: TunnelView | undefined;
  cloudflare?: CloudflareView | undefined;
  /** The opt-in loopback MCP endpoint: requested (setting) and actual (gateway). */
  localHttp?: LocalHttpView | undefined;
  mcp?: McpModeView | undefined;
  /** Release notes to show and which of their actions are done. */
  whatsNew?: WhatsNewView | undefined;
  pendingApprovals?: number | undefined;
}

export interface Overall {
  severity: Severity;
  /** Short text for the status bar. */
  label: string;
  detail: string;
}

/** Derives the headline state. No component may be reported healthier than it is. */
export function computeOverall(s: Snapshot): Overall {
  switch (s.companion.state) {
    case "missing":
      return { severity: "error", label: t("ui.status.workspace_companion_missing"), detail: s.companion.reason };
    case "incompatible":
      return { severity: "error", label: t("ui.status.version_mismatch"), detail: s.companion.reason };
    case "disconnected":
      return { severity: "error", label: t("ui.status.workspace_disconnected"), detail: s.companion.reason };
    case "connecting":
      return { severity: "pending", label: t("ui.models.connecting"), detail: t("ui.status.waiting_for_the_workspace_companion") };
    case "connected":
      break;
  }
  switch (s.link.state) {
    case "failed": return { severity: "error", label: t("ui.status.gateway_unavailable"), detail: s.link.reason };
    case "connecting": return { severity: "pending", label: t("ui.status.starting_gateway"), detail: t("ui.status.attaching_to_the_codemcp_gateway") };
    case "reconnecting": return { severity: "warn", label: t("ui.status.reconnecting_to_gateway"), detail: t("presentation.selectors.attempt_attempt_reason", { attempt: s.link.attempt, reason: s.link.reason }) };
    case "stopped": return { severity: "warn", label: t("ui.status.gateway_stopped"), detail: t("presentation.selectors.the_gateway_link_is_stopped") };
    case "attached": break;
  }
  if (s.companion.hello.native.state === "unavailable") {
    return { severity: "warn", label: t("ui.status.degraded_native_module_unavailable"), detail: s.companion.hello.native.reason ?? t("ui.status.native_module_unavailable") };
  }
  const c = s.coordination;
  switch (c.state) {
    case "blocked":
      return { severity: "error", label: t("ui.status.blocked_reconciliation_needed"), detail: t("ui.status.the_active_workspace_is_blocked_effects", { value: c.blockedReason ?? t("common.unknown") }) };
    case "transferring":
      return { severity: "pending", label: t("ui.status.handing_off"), detail: t("ui.status.the_active_workspace_is_being_handed") };
    case "active":
      return c.role === "holder"
        ? { severity: "ok", label: t("ui.status.active_here"), detail: t("ui.status.this_window_is_the_active_workspace") }
        : { severity: "ok", label: t("ui.models.inactive"), detail: c.holderLabel ? t("ui.status.another_window_is_the_active_workspace", { holderLabel: c.holderLabel }) : t("ui.status.another_window_is_the_active_workspace_2") };
    default:
      return { severity: "ok", label: t("ui.models.no_active_workspace"), detail: t("ui.status.connected_use_activate_here_to_let") };
  }
}
