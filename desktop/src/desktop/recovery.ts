import type { DesktopConnectionSnapshot, RuntimeTargetView } from "./native"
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
  connection: DesktopConnectionSnapshot
): DesktopRecovery | null {
  if (error)
    return { message: error, action: "refresh", severity: "destructive" }
  if (target?.recovery === "setup_required" || target?.state === "missing") {
    return {
      message: "This runtime requires initial setup before it can be attached.",
      action: "settings",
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
  if (phase === "connected" && !target?.degraded) return null
  if (target?.degraded || phase === "degraded") {
    return {
      message: target?.degraded
        ? "The runtime is connected, but native host capabilities are degraded. Some OpenAI surfaces may be unavailable."
        : "Runtime connection is degraded. Some operations may fail.",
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
      phase === "discovering" || phase === "connecting" ? null : "refresh",
    severity: "default",
  }
}
