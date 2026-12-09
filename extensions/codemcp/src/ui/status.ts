import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "./coordination.js";
import type { Link } from "./supervisor.js";
import type { CloudflareView } from "./cloudflare.js";
import type { TunnelView } from "./tunnel.js";
import type { LocalHttpView } from "./local-http.js";
import { tr } from "../i18n.js";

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
  openai?: TunnelView | undefined;
  cloudflare?: CloudflareView | undefined;
  /** The opt-in loopback MCP endpoint: requested (setting) and actual (gateway). */
  localHttp?: LocalHttpView | undefined;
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
      return { severity: "error", label: tr("workspace companion missing"), detail: s.companion.reason };
    case "incompatible":
      return { severity: "error", label: tr("version mismatch"), detail: s.companion.reason };
    case "disconnected":
      return { severity: "error", label: tr("workspace disconnected"), detail: s.companion.reason };
    case "connecting":
      return { severity: "pending", label: tr("connecting"), detail: tr("Waiting for the workspace companion.") };
    case "connected":
      break;
  }
  switch (s.link.state) {
    case "failed": return { severity: "error", label: tr("gateway unavailable"), detail: s.link.reason };
    case "connecting": return { severity: "pending", label: tr("starting gateway"), detail: tr("Attaching to the CodeMCP gateway.") };
    case "reconnecting": return { severity: "warn", label: tr("reconnecting to gateway"), detail: tr("Attempt {0}: {1}", s.link.attempt, s.link.reason) };
    case "stopped": return { severity: "warn", label: tr("gateway stopped"), detail: tr("The gateway link is stopped.") };
    case "attached": break;
  }
  if (s.companion.hello.native.state === "unavailable") {
    return { severity: "warn", label: tr("degraded (native module unavailable)"), detail: s.companion.hello.native.reason ?? tr("native module unavailable") };
  }
  const c = s.coordination;
  switch (c.state) {
    case "blocked":
      return { severity: "error", label: tr("blocked: reconciliation needed"), detail: tr("The active workspace is blocked ({0}). Effects of a running operation are unknown; reconcile to continue.", c.blockedReason ?? tr("unknown")) };
    case "transferring":
      return { severity: "pending", label: tr("handing off"), detail: tr("The active workspace is being handed to another window.") };
    case "active":
      return c.role === "holder"
        ? { severity: "ok", label: tr("active here"), detail: tr("This window is the active workspace; MCP tools run here.") }
        : { severity: "ok", label: tr("inactive"), detail: c.holderLabel ? tr("Another window ({0}) is the active workspace.", c.holderLabel) : tr("Another window is the active workspace.") };
    default:
      return { severity: "ok", label: tr("no active workspace"), detail: tr("Connected. Use “Activate Here” to let MCP clients use this workspace.") };
  }
}
