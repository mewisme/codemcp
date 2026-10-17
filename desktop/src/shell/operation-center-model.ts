import type { DesktopDevRestartStatus } from "@/native/dev-restart"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

export type OperationReceipt = {
  key: string
  source: "go" | "native" | "tunnel"
  label: string
  stage: string
  outcome: "verified" | "failed" | "active" | "unverified"
  operationId?: string
  runId?: string
  targetId?: string
  observedAt?: string
  details?: string
}

const failed = new Set(["failed", "cancelled", "degraded", "timed_out"])
const active = new Set([
  "accepted",
  "preflight",
  "draining",
  "replacing",
  "verifying",
])

export function operationReceipts(
  canonical: RuntimeStatusSnapshot,
  targetId: string | undefined,
  restart: DesktopDevRestartStatus,
  tunnel: TunnelReconnectModel,
  developerModeEnabled: boolean
): OperationReceipt[] {
  const result: OperationReceipt[] = []
  if (
    canonical.phase === "ready" &&
    targetId &&
    canonical.targetId === targetId
  ) {
    const operations = new Map<string, OperationReceipt>()
    for (const target of Object.values(canonical.targets)) {
      if (!target.operation_id || !target.operation_step || target.stale)
        continue
      const step = target.operation_step
      const outcome = failed.has(step)
        ? "failed"
        : active.has(step)
          ? "active"
          : step === "ready" &&
              target.ready &&
              target.health === "healthy" &&
              target.phase === "ready"
            ? "verified"
            : "unverified"
      const receipt: OperationReceipt = {
        key: `go:${canonical.runId}:${target.operation_id}`,
        source: "go",
        label: target.id,
        stage: step,
        outcome,
        operationId: target.operation_id,
        runId: canonical.runId,
        targetId: target.id,
        observedAt: target.observed_at,
        details: `${target.owner} · ${target.phase} · ${target.health}`,
      }
      const previous = operations.get(receipt.key)
      if (!previous || (previous.observedAt ?? "") < (receipt.observedAt ?? ""))
        operations.set(receipt.key, receipt)
    }
    result.push(...operations.values())
  }
  if (
    developerModeEnabled &&
    restart.phase !== "idle" &&
    (!restart.target_id || restart.target_id === targetId)
  ) {
    result.push({
      key: `native:${targetId ?? ""}:${restart.started_at ?? "current"}`,
      source: "native",
      label: "Development restart",
      stage: restart.phase,
      outcome:
        restart.phase === "failed"
          ? "failed"
          : restart.phase === "completed"
            ? "verified"
            : "active",
      observedAt: restart.finished_at || restart.started_at,
      details: restart.message || restart.error,
    })
  }
  if (tunnel.stage) {
    const lastEvent = tunnel.events.at(-1)
    result.push({
      key: "tunnel:current",
      source: "tunnel",
      label: "OpenAI Tunnel reconnect",
      stage: tunnel.stage,
      outcome:
        tunnel.stage === "failed"
          ? "failed"
          : tunnel.stage === "connected" && tunnel.status?.tunnel_ready
            ? "verified"
            : tunnel.stage === "timed_out" || tunnel.stage === "connected"
              ? "unverified"
              : "active",
      observedAt: lastEvent?.at,
      details: lastEvent?.message || tunnel.error,
    })
  }
  return result
    .sort(
      (a, b) =>
        (b.observedAt ?? "").localeCompare(a.observedAt ?? "") ||
        a.key.localeCompare(b.key)
    )
    .slice(0, 12)
}
