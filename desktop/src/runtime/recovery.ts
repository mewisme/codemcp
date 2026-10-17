import type {
  DesktopConnectionSnapshot,
  DesktopRuntimeAttachmentStatus,
  RuntimeTargetView,
} from "@/native/runtime"

import type { DesktopShellPhase } from "./runtime-shell"

export type DesktopRecovery = {
  message: string
  action: "refresh" | "settings" | "runtime" | null
  severity: "default" | "destructive"
}

// Only Go/native target and connection state select recovery actions; the
// launcher never guesses whether to reinstall, retry or replace a runtime.
export function desktopRecovery(
  phase: DesktopShellPhase,
  error: string,
  target: RuntimeTargetView | null,
  connection: DesktopConnectionSnapshot,
  attachment?: DesktopRuntimeAttachmentStatus | null
): DesktopRecovery | null {
  if (error && phase !== "connected")
    return { message: error, action: "refresh", severity: "destructive" }
  if (
    target?.recovery === "prerequisite_required" ||
    target?.binary_installed === false
  ) {
    return {
      message:
        "No verified CodeMCP runtime executable is available for this target. Native startup and installation require a trusted executable; setup cannot bootstrap an unverified binary.",
      action: "runtime",
      severity: "default",
    }
  }
  if (target?.recovery === "setup_required" || target?.state === "missing") {
    return {
      message: "This runtime requires initial setup before it can be attached.",
      action: "runtime",
      severity: "default",
    }
  }
  if (
    target?.recovery === "update_required" ||
    target?.state === "incompatible" ||
    connection.reason === "incompatible_protocol"
  ) {
    return {
      message:
        "The selected runtime is incompatible with this Desktop protocol. Check the Go runtime version and update it through the canonical runtime workflow.",
      action: "runtime",
      severity: "destructive",
    }
  }
  if (connection.reason === "authentication_rejected") {
    return {
      message:
        "The runtime rejected the Desktop session. Refresh the target to establish a new authenticated session.",
      action: "refresh",
      severity: "destructive",
    }
  }
  if (connection.reason === "runtime_replaced" && phase !== "connected") {
    return {
      message:
        "The Go runtime was replaced. Desktop is recovering its session and native surfaces.",
      action: "refresh",
      severity: "default",
    }
  }
  const nativeDegraded = Boolean(
    target?.ownership_conflict ||
    target?.diagnostics?.some((diagnostic) => Boolean(diagnostic.code))
  )
  if (phase === "connected" && !nativeDegraded) return null
  if (phase === "connecting" && attachment && attachment.stage !== "idle") {
    const stages: Record<string, string> = {
      inspecting: "Inspecting selected runtime",
      bootstrapping: "Bootstrapping Desktop session",
      preparing: "Preparing runtime session",
    }
    const stageMessage = stages[attachment.stage]
    if (stageMessage) {
      const seconds = Math.floor(attachment.elapsed_ms / 15000) * 15
      return {
        message: `${stageMessage} (attempt ${attachment.attempt}${seconds ? `, ${seconds}s elapsed` : ""}).`,
        action: "runtime",
        severity: "default",
      }
    }
  }
  if (nativeDegraded || phase === "degraded") {
    return {
      message: target?.ownership_conflict
        ? "The selected runtime has a native ownership conflict. Managed lifecycle operations are unavailable; inspect the target before retrying."
        : nativeDegraded
          ? "The selected runtime reports native target diagnostics. Review the recorded codes in Runtime Diagnostics; OpenAI WebView health has not been established."
          : !connection.control_connected
            ? "Go runtime control transport is degraded. Native WebView readiness is not determined by this connection."
            : !connection.stream_connected
              ? "Go runtime event stream is degraded. Service status may be stale; native WebView readiness is not determined by this stream."
              : "Go runtime connection is degraded. Check authenticated transport and status freshness.",
      action: "runtime",
      severity: "destructive",
    }
  }
  const messages: Record<DesktopShellPhase, string> = {
    discovering: "Discovering local and WSL runtime targets.",
    disconnected: "Desktop is not attached to a runtime target.",
    connecting: "Connecting to selected runtime target.",
    connected: "",
    degraded: "Runtime connection is degraded.",
    reconnecting: "Runtime connection was interrupted and is reconnecting.",
  }
  return {
    message: messages[phase],
    action:
      phase === "discovering" || phase === "connecting" ? "runtime" : "refresh",
    severity: "default",
  }
}
