import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import type { StatusSyncTarget } from "@/runtime/status-sync"

export type ComponentState =
  | "ready"
  | "running"
  | "failed"
  | "degraded"
  | "stale"
  | "disabled"
  | "unsupported"
  | "unavailable"
  | "unknown"
export type ComponentFilter =
  | "all"
  | "issues"
  | "ready"
  | "running"
  | "failed"
  | "degraded"
  | "stale"
  | "disabled"
  | "unsupported"
  | "unavailable"
  | "unknown"

export function componentState(target: StatusSyncTarget): ComponentState {
  if (target.enabled === false || target.health === "disabled")
    return "disabled"
  if (target.stale) return "stale"
  if (target.phase === "unsupported" || target.health === "unsupported")
    return "unsupported"
  if (target.phase === "failed" || target.health === "unhealthy")
    return "failed"
  if (target.health === "unavailable") return "unavailable"
  if (target.health === "degraded") return "degraded"
  if (target.ready && target.phase === "ready" && target.health === "healthy")
    return "ready"
  if (
    target.phase === "running" ||
    target.phase === "starting" ||
    target.phase === "stopping"
  )
    return "running"
  return "unknown"
}

export function componentStateLabel(state: ComponentState) {
  return state === "running" ? "Not ready" : state
}

export function componentIssue(state: ComponentState) {
  return state === "failed" || state === "degraded" || state === "unavailable"
}

export function verifiedReadyCount(snapshot: RuntimeStatusSnapshot) {
  return runtimeComponents(snapshot).filter(
    (target) => componentState(target) === "ready"
  ).length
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
        (filter === "issues"
          ? componentIssue(componentState(target))
          : componentState(target) === filter)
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
    snapshot.targets[target.id].generation === target.generation &&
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

export function restartOperationReceipt(
  response: unknown,
  expected: {
    runId: string
    runGeneration: number
    targetId: string
    targetGeneration: number
  }
): { id: string; runGeneration: number } | null {
  if (!response || typeof response !== "object" || Array.isArray(response))
    return null
  const value = response as Record<string, unknown>
  if (!("id" in value)) return null
  if (
    typeof value.id !== "string" ||
    !/^op_[a-f0-9]{24}$/.test(value.id) ||
    value.run_id !== expected.runId ||
    value.target !== expected.targetId ||
    value.action !== "restart" ||
    value.target_generation !== expected.targetGeneration ||
    value.run_generation !== expected.runGeneration ||
    ![
      "accepted",
      "preflight",
      "draining",
      "replacing",
      "verifying",
      "ready",
      "degraded",
      "failed",
      "cancelled",
    ].includes(String(value.step))
  ) {
    throw new Error(
      "Go component operation receipt does not match the authorized restart"
    )
  }
  return { id: value.id, runGeneration: expected.runGeneration }
}

export function restartTerminalOutcome(
  snapshot: RuntimeStatusSnapshot,
  lifecycle: {
    targetId: string
    componentId: string
    runId: string
    switchGeneration: number
    revision: number
    componentGeneration: number
    operationId: string | null
    runGeneration: number | null
  }
): "ready" | "failed" | "degraded" | "cancelled" | null {
  const status = snapshot.targets[lifecycle.componentId]
  const correlated =
    lifecycle.operationId !== null &&
    lifecycle.runGeneration === lifecycle.switchGeneration &&
    snapshot.phase === "ready" &&
    snapshot.targetId === lifecycle.targetId &&
    snapshot.switchGeneration === lifecycle.switchGeneration &&
    snapshot.runId === lifecycle.runId &&
    status?.operation_id === lifecycle.operationId &&
    !status.stale &&
    status.revision > lifecycle.revision &&
    status.generation >= lifecycle.componentGeneration &&
    snapshot.revision >= status.revision
  if (!correlated || !status) return null
  if (
    status.operation_step === "ready" &&
    status.ready &&
    status.health === "healthy" &&
    !status.stale
  )
    return "ready"
  if (
    status.operation_step === "failed" ||
    status.operation_step === "degraded" ||
    status.operation_step === "cancelled"
  )
    return status.operation_step
  return null
}
