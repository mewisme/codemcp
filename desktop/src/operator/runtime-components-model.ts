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
  const serviceId =
    target.kind === "service" &&
    target.id.startsWith("service:") &&
    target.id.length > "service:".length
  const upstreamId =
    target.kind === "upstream" &&
    target.id.startsWith("upstream:") &&
    target.id.length > "upstream:".length
  return (
    snapshot.phase === "ready" &&
    (serviceId || upstreamId) &&
    goRunGeneration(snapshot) !== null &&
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

export type RestartReceiptStep =
  | "accepted"
  | "preflight"
  | "draining"
  | "replacing"
  | "verifying"
  | "ready"
  | "degraded"
  | "failed"
  | "cancelled"

const RECEIPT_STEPS: readonly string[] = [
  "accepted",
  "preflight",
  "draining",
  "replacing",
  "verifying",
  "ready",
  "degraded",
  "failed",
  "cancelled",
]

/**
 * The Go component action ledger receipt. A PID-only `{ok,name,pid}`
 * acknowledgement (or any response without the exact operation identity) is
 * rejected: it cannot be correlated with a terminal status revision.
 */
export function restartOperationReceipt(
  response: unknown,
  expected: {
    runId: string
    runGeneration: number
    targetId: string
    targetGeneration: number
    action?: ComponentActionName
  }
): { id: string; runGeneration: number; step: RestartReceiptStep } {
  const value =
    response && typeof response === "object" && !Array.isArray(response)
      ? (response as Record<string, unknown>)
      : null
  if (
    !value ||
    typeof value.id !== "string" ||
    !/^op_[a-f0-9]{24}$/.test(value.id) ||
    value.run_id !== expected.runId ||
    value.target !== expected.targetId ||
    value.action !== (expected.action ?? "restart") ||
    value.target_generation !== expected.targetGeneration ||
    value.run_generation !== expected.runGeneration ||
    typeof value.step !== "string" ||
    !RECEIPT_STEPS.includes(value.step)
  ) {
    throw new Error(
      "Go component operation receipt does not match the authorized restart"
    )
  }
  return {
    id: value.id,
    runGeneration: expected.runGeneration,
    step: value.step as RestartReceiptStep,
  }
}

export interface RestartLifecycle {
  targetId: string
  componentId: string
  runId: string
  switchGeneration: number
  revision: number
  componentGeneration: number
  operationId: string | null
  /** Go run generation (runtime target generation), not the native switch. */
  runGeneration: number | null
  receiptStep?: RestartReceiptStep | null
}

/**
 * Success is ONLY the same operation ID reaching terminal `ready` while the
 * owner is healthy and fresh. A newer unrelated revision, the receipt alone or
 * a PID acknowledgement never counts. The Go run generation is compared with
 * the Go runtime target; the native switch generation is compared separately.
 */
export function restartTerminalOutcome(
  snapshot: RuntimeStatusSnapshot,
  lifecycle: RestartLifecycle
): "ready" | "failed" | "degraded" | "cancelled" | null {
  const status = snapshot.targets[lifecycle.componentId]
  const goRun = goRunGeneration(snapshot)
  const correlated =
    lifecycle.operationId !== null &&
    goRun !== null &&
    lifecycle.runGeneration === goRun &&
    snapshot.phase === "ready" &&
    snapshot.targetId === lifecycle.targetId &&
    snapshot.switchGeneration === lifecycle.switchGeneration &&
    snapshot.runId === lifecycle.runId &&
    status?.operation_id === lifecycle.operationId &&
    !status.stale &&
    status.revision > lifecycle.revision &&
    status.generation >= lifecycle.componentGeneration &&
    snapshot.revision >= status.revision
  if (correlated && status) {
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
  }
  // The Go ledger can already have reported a terminal non-ready outcome in
  // the receipt; this never upgrades to ready without the status proof.
  if (
    lifecycle.operationId !== null &&
    (lifecycle.receiptStep === "failed" ||
      lifecycle.receiptStep === "cancelled" ||
      lifecycle.receiptStep === "degraded")
  )
    return lifecycle.receiptStep
  return null
}

export type ComponentActionName = "restart" | "reconnect" | "refresh"

/** Go run generation lives on the canonical `runtime` target. */
export function goRunGeneration(
  snapshot: RuntimeStatusSnapshot
): number | null {
  const runtime = snapshot.targets.runtime
  return runtime &&
    runtime.kind === "runtime" &&
    !runtime.stale &&
    Number.isSafeInteger(runtime.generation) &&
    runtime.generation > 0
    ? runtime.generation
    : null
}

export interface ComponentActionRequest {
  target: string
  action: ComponentActionName
  expected_run_generation: number
  expected_target_generation: number
  idempotency_key: string
  confirm_disruption: true
}

/** A stable key for ONE pending action; Go replays it instead of restarting twice. */
export function newComponentActionKey(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return `restart_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
}

export function componentRestartRequest(
  snapshot: RuntimeStatusSnapshot,
  target: StatusSyncTarget,
  idempotencyKey: string
): ComponentActionRequest {
  const runGeneration = goRunGeneration(snapshot)
  if (runGeneration === null || !idempotencyKey)
    throw new Error("Go runtime generation is unavailable for this action")
  return {
    target: target.id,
    action: "restart",
    expected_run_generation: runGeneration,
    expected_target_generation: target.generation,
    idempotency_key: idempotencyKey,
    confirm_disruption: true,
  }
}
