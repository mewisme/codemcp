import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "./coordination.js";
import type { Link } from "./supervisor.js";
import type { CloudflareView } from "./cloudflare.js";
import type { TunnelView } from "./tunnel.js";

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
  switch (s.link.state) {
    case "failed": return { severity: "error", label: "gateway unavailable", detail: s.link.reason };
    case "connecting": return { severity: "pending", label: "starting gateway", detail: "Attaching to the CodeMCP gateway." };
    case "reconnecting": return { severity: "warn", label: "reconnecting to gateway", detail: `Attempt ${s.link.attempt}: ${s.link.reason}` };
    case "stopped": return { severity: "warn", label: "gateway stopped", detail: "The gateway link is stopped." };
    case "attached": break;
  }
  if (s.companion.hello.native.state === "unavailable") {
    return { severity: "warn", label: "degraded (native module unavailable)", detail: s.companion.hello.native.reason ?? "native module unavailable" };
  }
  const c = s.coordination;
  switch (c.state) {
    case "blocked":
      return { severity: "error", label: "blocked: reconciliation needed", detail: `The active workspace is blocked (${c.blockedReason ?? "unknown"}). Effects of a running operation are unknown; reconcile to continue.` };
    case "transferring":
      return { severity: "pending", label: "handing off", detail: "The active workspace is being handed to another window." };
    case "active":
      return c.role === "holder"
        ? { severity: "ok", label: "active here", detail: "This window is the active workspace; MCP tools run here." }
        : { severity: "ok", label: "inactive", detail: `Another window${c.holderLabel ? ` (${c.holderLabel})` : ""} is the active workspace.` };
    default:
      return { severity: "ok", label: "no active workspace", detail: "Connected. Use “Activate Here” to let MCP clients use this workspace." };
  }
}

export interface Row {
  label: string;
  value: string;
  severity: Severity;
}

/** Rows for the status tree view. */
export function toRows(s: Snapshot): Row[] {
  const o = computeOverall(s);
  const rows: Row[] = [{ label: "Overall", value: o.label, severity: o.severity }];
  const c = s.coordination;
  rows.push({
    label: "Active workspace",
    value: c.state === "unknown" ? "unknown (not attached)" : c.state === "none" ? "none" : c.role === "holder" ? "this window" : c.holderLabel ?? "another window",
    severity: c.state === "blocked" ? "error" : c.state === "transferring" ? "pending" : c.state === "unknown" ? "warn" : "ok",
  });
  for (const w of c.windows) {
    rows.push({ label: w.isHolder ? "● Window" : "○ Window", value: `${w.label}${w.windowId === c.youId ? " (this window)" : ""} — ${w.environment}${w.hostConnected ? "" : ", host disconnected"}`, severity: w.hostConnected ? "ok" : "warn" });
  }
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
  switch (s.link.state) {
    case "attached": rows.push({ label: "Gateway", value: `attached${s.link.owner ? " (owner)" : ""} v${s.link.gatewayVersion} pid ${s.link.pid}`, severity: "ok" }); break;
    case "connecting": rows.push({ label: "Gateway", value: "starting", severity: "pending" }); break;
    case "reconnecting": rows.push({ label: "Gateway", value: `reconnecting (attempt ${s.link.attempt})`, severity: "warn" }); break;
    case "stopped": rows.push({ label: "Gateway", value: "stopped", severity: "warn" }); break;
    case "failed": rows.push({ label: "Gateway", value: `failed: ${s.link.reason}`, severity: "error" }); break;
  }
  if (s.pendingApprovals) rows.push({ label: "Pending approvals", value: `${s.pendingApprovals} waiting for your answer`, severity: "warn" });
  if (s.openai) rows.push(openaiRow(s.openai));
  if (s.cloudflare) rows.push(...cloudflareRows(s.cloudflare));
  rows.push({ label: "Protocol", value: `v${s.protocolVersion}`, severity: "ok" });
  rows.push({ label: "Version", value: s.componentVersion, severity: "ok" });
  return rows;
}

function openaiRow(t: TunnelView): Row {
  if (!t.enabled) return { label: "OpenAI tunnel", value: "disabled", severity: "ok" };
  if (t.blocker) return { label: "OpenAI tunnel", value: `not running: ${t.blocker}`, severity: "warn" };
  switch (t.state) {
    case "connected": return { label: "OpenAI tunnel", value: `connected (${t.inFlight ?? 0} running, ${t.completed ?? 0} answered)`, severity: "ok" };
    case "reconnecting": return { label: "OpenAI tunnel", value: `reconnecting (${t.lastError ?? "error"}, retry in ${Math.round((t.nextRetryMs ?? 0) / 1000)}s)`, severity: "warn" };
    case "authFailed": return { label: "OpenAI tunnel", value: `credentials rejected (HTTP ${t.rejectedStatus ?? "?"}): update the key`, severity: "error" };
    case "connecting": return { label: "OpenAI tunnel", value: "connecting", severity: "pending" };
    default: return { label: "OpenAI tunnel", value: "stopped", severity: "warn" };
  }
}

function cloudflareRows(c: CloudflareView): Row[] {
  const rows: Row[] = [];
  if (c.namedEnabled) {
    const n = c.named;
    rows.push(c.blocker
      ? { label: "Cloudflare Named Tunnel", value: `not running: ${c.blocker}`, severity: "warn" }
      : !n.configured
        ? { label: "Cloudflare Named Tunnel", value: "starting", severity: "pending" }
        : { label: "Cloudflare Named Tunnel", value: `${n.state ?? "unknown"}${n.hostname ? ` (${n.hostname})` : ""}${n.restarts ? `, restarted ${n.restarts}x` : ""}`, severity: n.state === "running" ? "ok" : n.state === "stopped" ? "warn" : "pending" });
  }
  if (c.quick.configured) {
    rows.push({ label: "Cloudflare Quick Tunnel (dev only)", value: `${c.quick.state ?? "unknown"}${c.quick.url ? ` ${c.quick.url}` : ""} — anyone with the URL and token can read`, severity: "warn" });
  }
  return rows;
}
