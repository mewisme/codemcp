import type { HelloResult } from "@codemcp/protocol";
import type { GatewayState } from "./gateway.js";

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
  gateway: GatewayState;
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
      return { severity: "error", label: "workspace companion missing", detail: s.companion.reason };
    case "incompatible":
      return { severity: "error", label: "version mismatch", detail: s.companion.reason };
    case "disconnected":
      return { severity: "error", label: "workspace disconnected", detail: s.companion.reason };
    case "connecting":
      return { severity: "pending", label: "connecting", detail: "Waiting for the workspace companion." };
    case "connected":
      break;
  }
  if (s.gateway.state === "failed") return { severity: "error", label: "gateway unavailable", detail: s.gateway.reason };
  if (s.gateway.state === "starting") return { severity: "pending", label: "starting gateway", detail: "The gateway process is starting." };
  if (s.gateway.state === "stopped") return { severity: "warn", label: "gateway stopped", detail: "The gateway process is not running." };
  if (s.companion.hello.native.state === "unavailable") {
    return { severity: "warn", label: "degraded (native module unavailable)", detail: s.companion.hello.native.reason ?? "native module unavailable" };
  }
  return { severity: "ok", label: "connected", detail: "UI companion, workspace companion and gateway are healthy." };
}

export interface Row {
  label: string;
  value: string;
  severity: Severity;
}

/** Rows for the status tree view. */
export function toRows(s: Snapshot): Row[] {
  const rows: Row[] = [];
  rows.push({ label: "Overall", value: computeOverall(s).label, severity: computeOverall(s).severity });
  switch (s.companion.state) {
    case "connected": {
      const h = s.companion.hello;
      rows.push({ label: "Workspace companion", value: `connected (${h.remoteName ?? "local"}, ${h.platform}-${h.arch})`, severity: "ok" });
      rows.push(h.native.state === "loaded"
        ? { label: "Native module", value: `loaded ${h.native.version ?? ""}`.trim(), severity: "ok" }
        : { label: "Native module", value: `unavailable: ${h.native.reason ?? "unknown"}`, severity: "warn" });
      break;
    }
    case "connecting":
      rows.push({ label: "Workspace companion", value: "connecting", severity: "pending" });
      break;
    default:
      rows.push({ label: "Workspace companion", value: `${s.companion.state}: ${s.companion.reason}`, severity: "error" });
  }
  switch (s.gateway.state) {
    case "ready": rows.push({ label: "Gateway", value: `ready (pid ${s.gateway.pid}, v${s.gateway.version})`, severity: "ok" }); break;
    case "starting": rows.push({ label: "Gateway", value: "starting", severity: "pending" }); break;
    case "stopped": rows.push({ label: "Gateway", value: "stopped", severity: "warn" }); break;
    case "failed": rows.push({ label: "Gateway", value: `failed: ${s.gateway.reason}`, severity: "error" }); break;
  }
  rows.push({ label: "Protocol", value: `v${s.protocolVersion}`, severity: "ok" });
  rows.push({ label: "Version", value: s.componentVersion, severity: "ok" });
  return rows;
}
