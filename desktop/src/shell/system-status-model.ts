import type { StatusBadgeTone } from "@/components/display/status-badge-tone"
import type { DesktopDevRestartStatus } from "@/native/dev-restart"
import { devRestartActive } from "@/native/dev-restart"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

export interface SystemStatusItem {
  id: string
  source: "go" | "native"
  title: string
  detail: string
  label: string
  tone: StatusBadgeTone
  priority: number
  group: "runtime" | "services" | "activity"
}

/** Presentation-only registry: native launcher and Go remain the authorities. */
export function systemStatusItems({
  phase,
  target,
  tunnel,
  restart,
  canonical,
  developerModeEnabled = false,
}: {
  phase: DesktopShellPhase
  target: RuntimeTargetView | null
  tunnel: TunnelReconnectModel
  restart: DesktopDevRestartStatus
  canonical?: RuntimeStatusSnapshot
  developerModeEnabled?: boolean
}): SystemStatusItem[] {
  const disconnected = phase === "disconnected"
  const connecting =
    phase === "connecting" ||
    phase === "reconnecting" ||
    phase === "discovering"
  const remoteUncertain = disconnected || connecting
  // Native target.degraded also includes *service* readiness, which belongs
  // in the separate component rows rather than the Go Runtime connection row.
  const runtimeDegraded =
    phase === "degraded" ||
    Boolean(
      target?.ownership_conflict ||
      target?.diagnostics?.some((diagnostic) => Boolean(diagnostic.code))
    )
  const items: SystemStatusItem[] = [
    {
      id: "runtime",
      source: "native",
      title: "Go Runtime",
      detail: target
        ? `${target.name} · ${target.kind === "wsl" ? target.distribution || "WSL" : target.platform}`
        : "No runtime target selected",
      label: disconnected
        ? "Offline"
        : connecting
          ? "Connecting"
          : runtimeDegraded
            ? "Degraded"
            : "Connected",
      tone: disconnected
        ? "error"
        : connecting
          ? "active"
          : runtimeDegraded
            ? "warn"
            : "success",
      priority: disconnected ? 3 : connecting ? 4 : runtimeDegraded ? 2 : 0,
      group: "runtime",
    },
  ]

  const canonicalReady =
    canonical?.phase === "ready" &&
    canonical.targetId === target?.target_id &&
    !remoteUncertain
  const status = canonical ? null : tunnel.status
  if (canonical && !canonicalReady) {
    items.push({
      id: "go-status-unavailable",
      source: "go",
      title: "Go component status",
      detail: canonical.error || "Waiting for authenticated runtime status",
      label: "Unknown",
      tone: "neutral",
      priority: 0,
      group: "services",
    })
  }
  if (canonicalReady) {
    let serviceCount = 0
    for (const entry of Object.values(canonical.targets)) {
      if (entry.kind !== "service" && entry.kind !== "integration") continue
      serviceCount++
      const busy =
        entry.phase === "starting" ||
        entry.phase === "stopping" ||
        (entry.id === "service:tunnel" && tunnel.busy)
      const disabled = entry.enabled === false || entry.health === "disabled"
      const healthy =
        entry.ready &&
        entry.phase === "ready" &&
        entry.health === "healthy" &&
        !entry.stale
      const degraded = entry.health === "degraded"
      const stale = entry.stale
      const failed =
        !stale &&
        (entry.health === "unhealthy" ||
          entry.phase === "failed" ||
          (entry.id === "service:tunnel" && tunnel.stage === "failed"))
      items.push({
        id: entry.id === "service:tunnel" ? "tunnel" : `go:${entry.id}`,
        source: "go",
        title:
          entry.id === "service:tunnel"
            ? "OpenAI Tunnel"
            : entry.id
                .replace(/^(service|integration):/, "")
                .replaceAll("-", " "),
        detail: `${entry.owner} · ${entry.phase}${entry.reason_code ? ` · ${entry.reason_code}` : ""}${stale ? " · stale" : ""}`,
        label: disabled
          ? "Disabled"
          : stale
            ? "Stale"
            : busy
              ? entry.id === "service:tunnel"
                ? "Reconnecting"
                : "Working"
              : failed
                ? "Failed"
                : healthy
                  ? "Ready"
                  : degraded
                    ? "Degraded"
                    : "Unknown",
        tone: disabled
          ? "neutral"
          : stale
            ? "neutral"
            : busy
              ? "active"
              : healthy
                ? "success"
                : failed
                  ? "error"
                  : degraded
                    ? "warn"
                    : "neutral",
        priority: stale ? 0 : busy ? 4 : failed ? 3 : degraded ? 2 : 0,
        group: "services",
      })
    }
    if (serviceCount === 0) {
      items.push({
        id: "go-status-empty",
        source: "go",
        title: "Go component status",
        detail: "No authorized component health data was returned",
        label: "Unknown",
        tone: "neutral",
        priority: 0,
        group: "services",
      })
    }
  }
  if (status && status.tunnel_enabled) {
    const bad = Boolean(tunnel.error || tunnel.stage === "failed")
    const warn = Boolean(
      status.tunnel_poll_failures ||
      status.tunnel_poll_error_code ||
      tunnel.stage === "timed_out"
    )
    const ready =
      !remoteUncertain && Boolean(status.tunnel_ready) && !bad && !warn
    const active = tunnel.busy || status.tunnel_restarting
    items.push({
      id: "tunnel",
      source: "go",
      title: "OpenAI Tunnel",
      detail: status.tunnel_configured
        ? "Secure MCP tunnel · read-only summary"
        : "Configuration required",
      label: bad
        ? "Failed"
        : active
          ? "Reconnecting"
          : remoteUncertain
            ? "Unknown"
            : !status.tunnel_configured
              ? "Unconfigured"
              : ready
                ? "Connected"
                : warn
                  ? "Degraded"
                  : "Connecting",
      tone: bad
        ? "error"
        : active
          ? "active"
          : remoteUncertain
            ? "neutral"
            : ready
              ? "success"
              : "warn",
      priority: bad ? 3 : active ? 4 : remoteUncertain ? 0 : warn ? 2 : 0,
      group: "services",
    })
  }

  for (const part of canonical ? [] : (target?.readiness ?? [])) {
    if (!part.configured) continue
    // The live tunnel status above is authoritative; don't count the same
    // component twice when native inventory still has an older readiness view.
    if (part.id === "openai-tunnel" && status?.tunnel_enabled) continue
    items.push({
      id: `readiness:${part.id}`,
      source: "native",
      title: part.label || part.id,
      detail: "Go prerequisite · reported by native runtime target inspection",
      label: remoteUncertain ? "Unknown" : part.ready ? "Ready" : "Not ready",
      tone: remoteUncertain ? "neutral" : part.ready ? "success" : "warn",
      priority: remoteUncertain || part.ready ? 0 : 2,
      group: "services",
    })
  }

  if (developerModeEnabled && restart.phase !== "idle") {
    const active = devRestartActive(restart.phase)
    items.push({
      id: "dev-restart",
      source: "native",
      title: "Development rebuild",
      detail: restart.message || restart.error || "Go runtime rebuild",
      label:
        restart.phase === "failed"
          ? "Failed"
          : restart.phase === "completed"
            ? "Completed"
            : active
              ? "In progress"
              : "Idle",
      tone:
        restart.phase === "failed" ? "error" : active ? "active" : "success",
      priority: restart.phase === "failed" ? 3 : active ? 4 : 0,
      group: "activity",
    })
  }
  return items
}

export function systemStatusSummary(items: SystemStatusItem[]) {
  const running = items.find((item) => item.priority === 4)
  const active = Boolean(running)
  const issues = items.filter(
    (item) => item.priority === 2 || item.priority === 3
  ).length
  const unknown = items.some(
    (item) => item.source === "go" && item.label === "Unknown"
  )
  const highest = items.reduce(
    (value, item) => Math.max(value, item.priority),
    0
  )
  const tone: StatusBadgeTone =
    highest === 3 || items.some((item) => item.priority === 3)
      ? "error"
      : highest === 4
        ? "active"
        : highest === 2
          ? "warn"
          : unknown
            ? "neutral"
            : "success"
  const label = issues
    ? `${issues} issue${issues === 1 ? "" : "s"}`
    : active
      ? running?.id === "dev-restart"
        ? "Building"
        : running?.id === "tunnel"
          ? "Tunnel reconnecting"
          : (running?.label ?? "Working")
      : unknown
        ? "Unknown"
        : "Ready"
  return { tone, label, issues, active }
}
