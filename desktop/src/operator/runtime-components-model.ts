import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import type { StatusSyncTarget } from "@/runtime/status-sync"

export type ComponentFilter = "all" | "issues" | "ready" | "disabled"
export type ComponentState = "ready" | "issue" | "disabled" | "unknown"

export function componentState(target: StatusSyncTarget): ComponentState {
  if (target.enabled === false || target.health === "disabled")
    return "disabled"
  if (
    target.stale ||
    target.health === "unknown" ||
    target.health === "unavailable"
  )
    return "unknown"
  if (
    target.phase === "failed" ||
    target.health === "unhealthy" ||
    target.health === "degraded"
  )
    return "issue"
  if (target.ready && target.phase === "ready" && target.health === "healthy")
    return "ready"
  return "unknown"
}

export function runtimeComponents(
  snapshot: RuntimeStatusSnapshot,
  query = "",
  filter: ComponentFilter = "all"
): StatusSyncTarget[] {
  if (snapshot.phase !== "ready") return []
  const normalized = query.trim().toLowerCase()
  return Object.values(snapshot.targets)
    .filter(
      (target) => target.kind === "service" || target.kind === "integration"
    )
    .filter(
      (target) =>
        !normalized ||
        [
          target.id,
          target.owner,
          target.phase,
          target.health,
          target.reason_code ?? "",
        ].some((part) => part.toLowerCase().includes(normalized))
    )
    .filter(
      (target) =>
        filter === "all" ||
        componentState(target) === (filter === "issues" ? "issue" : filter)
    )
    .sort((a, b) => a.id.localeCompare(b.id))
}

export function componentRestartAllowed(
  snapshot: RuntimeStatusSnapshot,
  target: StatusSyncTarget
): boolean {
  return (
    snapshot.phase === "ready" &&
    target.kind === "service" &&
    target.id.startsWith("service:") &&
    target.id.length > "service:".length &&
    target.id in snapshot.targets &&
    snapshot.targets[target.id].revision === target.revision &&
    target.enabled !== false &&
    !target.stale &&
    target.configured !== false &&
    target.actions?.some(
      (action) =>
        action.action === "restart" && action.supported && action.allowed
    ) === true
  )
}

export function componentTitle(target: StatusSyncTarget): string {
  return target.id === "service:tunnel"
    ? "OpenAI Tunnel"
    : target.id.replace(/^(service|integration):/, "").replaceAll("-", " ")
}

export function componentImpact(target: StatusSyncTarget): string {
  const affected =
    target.id === "service:tunnel"
      ? "Active OpenAI sessions may disconnect."
      : "Active work using this component may be interrupted."
  return `Restart ${componentTitle(target)} independently via the Go runtime. ${affected} This action may replace the current service generation.`
}
