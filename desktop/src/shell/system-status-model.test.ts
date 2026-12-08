import { describe, expect, it } from "vitest"

import type { DesktopDevRestartStatus } from "@/native/dev-restart"
import type { RuntimeTargetView } from "@/native/runtime"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import { systemStatusItems, systemStatusSummary } from "./system-status-model"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

const tunnel = {
  available: true,
  busy: false,
  stage: null,
  error: "",
  events: [],
  status: {
    tunnel_enabled: true,
    tunnel_configured: true,
    tunnel_ready: true,
    tunnel_running: true,
  },
  reconnect: async () => {},
} as unknown as TunnelReconnectModel

const target = {
  target_id: "target_main",
  name: "WSL Ubuntu",
  kind: "wsl",
  distribution: "Ubuntu",
  degraded: false,
  ownership_conflict: false,
  readiness: [
    { id: "telegram", label: "Telegram", ready: true, configured: true },
    { id: "optional", label: "Unused", ready: false, configured: false },
  ],
} as RuntimeTargetView

const idle: DesktopDevRestartStatus = { phase: "idle" }

describe("System Center status aggregation", () => {
  it("does not turn a full owner catalog into fabricated healthy services", () => {
    const catalog = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => {
        const id = `service:owner-${index}`
        return [
          id,
          {
            id,
            kind: "service",
            owner: `Go.Owner${index}`,
            phase: "unknown",
            health: "unknown",
            ready: false,
            configured: true,
            enabled: true,
            stale: false,
            revision: 4,
            generation: 1,
            observed_at: "",
          },
        ]
      })
    ) as RuntimeStatusSnapshot["targets"]
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical: {
        source: "go-status-sync",
        phase: "ready",
        targetId: target.target_id,
        switchGeneration: 5,
        runId: "run_current",
        revision: 4,
        cursor: "cursor",
        sequence: 4,
        error: "",
        targets: catalog,
      },
      expectedRunId: "run_current",
      expectedGeneration: 5,
    })
    expect(items.filter((item) => item.source === "go")).toHaveLength(32)
    expect(items.filter((item) => item.label === "Ready")).toHaveLength(0)
    expect(items.some((item) => item.id.startsWith("readiness:"))).toBe(false)
    expect(systemStatusSummary(items)).toMatchObject({
      label: "Unknown",
      tone: "neutral",
      issues: 0,
    })
  })

  it("never includes developer build details in normal mode, including native activity and summary", () => {
    const restart: DesktopDevRestartStatus = {
      phase: "failed",
      target_id: "target_main",
      message: "PRIVATE_SOURCE_PATH",
      error: "PRIVATE_BUILD_ERROR",
    }
    const normal = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart,
      developerModeEnabled: false,
    })
    expect(normal.some((item) => item.group === "activity")).toBe(false)
    expect(
      JSON.stringify({ normal, summary: systemStatusSummary(normal) })
    ).not.toMatch(/PRIVATE_|dev-restart/)
    const dev = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart,
      developerModeEnabled: true,
    })
    expect(dev.find((item) => item.id === "dev-restart")).toMatchObject({
      source: "native",
      label: "Failed",
      priority: 3,
    })
    expect(systemStatusSummary(dev).issues).toBe(
      systemStatusSummary(normal).issues + 1
    )
  })

  it("rejects the entire five-service Go snapshot on target, run or generation mismatch without native overlay promotion", () => {
    const states = [
      "ready",
      "failed",
      "degraded",
      "stale",
      "unsupported",
      "unavailable",
    ] as const
    const canonical: RuntimeStatusSnapshot = {
      source: "go-status-sync",
      phase: "ready",
      targetId: "target_main",
      switchGeneration: 12,
      runId: "run_old",
      revision: 12,
      cursor: "cursor",
      sequence: 12,
      error: "",
      targets: Object.fromEntries(
        states.map((name) => [
          `service:${name}`,
          {
            id: `service:${name}`,
            kind: "service",
            owner: "Go.Owner",
            phase:
              name === "failed"
                ? "failed"
                : name === "degraded"
                  ? "running"
                  : "ready",
            health:
              name === "failed"
                ? "unhealthy"
                : name === "degraded"
                  ? "degraded"
                  : "healthy",
            ready: name === "ready",
            enabled: true,
            configured: true,
            stale: name === "stale",
            revision: 12,
            generation: 12,
            observed_at: "2026-10-17T00:00:00Z",
          },
        ])
      ) as RuntimeStatusSnapshot["targets"],
    }
    const baseline = {
      phase: "connected" as const,
      target,
      tunnel,
      restart: idle,
      canonical,
      expectedRunId: "run_old",
      expectedGeneration: 12,
    }
    const valid = systemStatusItems(baseline)
    expect(valid.filter((item) => item.source === "go")).toHaveLength(6)
    expect(valid.find((item) => item.id === "go:service:failed")).toMatchObject(
      { priority: 3, source: "go" }
    )
    for (const mismatch of [
      { target: { ...target, target_id: "other" } },
      { expectedRunId: "run_new" },
      { expectedGeneration: 13 },
      { phase: "reconnecting" as const },
    ]) {
      const items = systemStatusItems({ ...baseline, ...mismatch })
      expect(
        items.filter((item) => item.id.startsWith("go:service:"))
      ).toHaveLength(0)
      expect(
        items.find((item) => item.id === "go-status-unavailable")
      ).toMatchObject({ source: "go", priority: 0, label: "Unknown" })
      expect(items.some((item) => item.id.startsWith("readiness:"))).toBe(false)
      expect(systemStatusSummary(items).issues).toBe(0)
    }
  })
  it("does not disclose Developer Restart data in normal mode even when native rebuild is active", () => {
    const restart: DesktopDevRestartStatus = {
      phase: "building_runtime",
      target_id: "target_secret",
      message: "Private development source location",
      logs: ["Private command output"],
    }
    const normal = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart,
      developerModeEnabled: false,
    })
    expect(normal.some((item) => item.id === "dev-restart")).toBe(false)
    expect(JSON.stringify(normal)).not.toContain("Private")
    const developer = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart,
      developerModeEnabled: true,
    })
    expect(
      developer.find((item) => item.id === "dev-restart")?.detail
    ).toContain("Private")
  })

  it("keeps 6 independent Go services visible, prioritizes failures and never promotes configured prerequisites to native failure", () => {
    const states = [
      ["ready", "ready", "healthy", true, false],
      ["failed", "failed", "unhealthy", false, false],
      ["degraded", "running", "degraded", false, false],
      ["unsupported", "unsupported", "unsupported", false, false],
      ["disabled", "stopped", "disabled", false, false],
      ["stale", "ready", "healthy", true, true],
    ] as const
    const canonical: RuntimeStatusSnapshot = {
      source: "go-status-sync",
      phase: "ready",
      targetId: target.target_id,
      switchGeneration: 9,
      runId: "run_live",
      revision: 12,
      cursor: "signed-live",
      sequence: 12,
      error: "",
      targets: Object.fromEntries(
        states.map(([name, phase, health, ready, stale]) => [
          `service:${name}`,
          {
            id: `service:${name}`,
            kind: "service",
            owner: "Go.Owner",
            phase,
            health,
            ready,
            enabled: name !== "disabled",
            configured: true,
            stale,
            revision: 12,
            generation: 1,
            observed_at: "2026-10-17T00:00:00Z",
          },
        ])
      ),
    }
    const items = systemStatusItems({
      phase: "connected",
      target: {
        ...target,
        degraded: true,
        readiness: [
          {
            id: "completion-notifications",
            label: "Completion",
            configured: true,
            ready: false,
          },
        ],
      },
      tunnel,
      restart: idle,
      canonical,
      expectedRunId: "run_live",
      expectedGeneration: 9,
    })
    expect(items).toHaveLength(7)
    expect(items.filter((item) => item.source === "go")).toHaveLength(6)
    expect(items[0]).toMatchObject({
      source: "native",
      label: "Connected",
      tone: "success",
    })
    expect(
      items.some((item) => item.id === "readiness:completion-notifications")
    ).toBe(false)
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length)
    expect(items.find((item) => item.id === "go:service:failed")).toMatchObject(
      { label: "Failed", priority: 3 }
    )
    expect(
      items.find((item) => item.id === "go:service:degraded")
    ).toMatchObject({ label: "Degraded", priority: 2 })
    expect(
      items.find((item) => item.id === "go:service:unsupported")
    ).toMatchObject({ label: "Unsupported", priority: 0 })
    expect(items.find((item) => item.id === "go:service:stale")).toMatchObject({
      label: "Stale",
      priority: 0,
    })
    expect(
      items.find((item) => item.id === "go:service:disabled")
    ).toMatchObject({ label: "Disabled", priority: 0 })
    expect(systemStatusSummary(items)).toMatchObject({
      issues: 2,
      tone: "error",
    })
  })

  it("does not hide a failed Go service behind an active native operation", () => {
    const normal = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: { phase: "building_runtime", message: "Building Go" },
      developerModeEnabled: true,
      canonical: {
        source: "go-status-sync",
        phase: "ready",
        targetId: "target_main",
        switchGeneration: 1,
        runId: "run_current",
        revision: 2,
        cursor: "signed",
        sequence: 2,
        error: "",
        targets: {
          "service:telegram": {
            id: "service:telegram",
            kind: "service",
            owner: "telegram.Runtime",
            phase: "failed",
            health: "unhealthy",
            ready: false,
            enabled: true,
            configured: true,
            stale: false,
            revision: 2,
            generation: 2,
            observed_at: "2026-10-16T00:00:00Z",
          },
        },
      },
    })
    expect(systemStatusSummary(normal)).toMatchObject({
      label: "1 issue",
      tone: "error",
    })
  })
  it("uses canonical Go component health without duplicating native readiness and preserves source tags", () => {
    const canonical: RuntimeStatusSnapshot = {
      source: "go-status-sync",
      phase: "ready",
      targetId: "target_main",
      switchGeneration: 3,
      runId: "run_one",
      revision: 4,
      cursor: "signed",
      error: "",
      sequence: 1,
      targets: {
        "service:tunnel": {
          id: "service:tunnel",
          kind: "service",
          owner: "tunnel.Client",
          phase: "ready",
          health: "healthy",
          ready: true,
          enabled: true,
          configured: true,
          generation: 1,
          revision: 4,
          observed_at: "2026-10-16T00:00:00Z",
          stale: false,
        },
        "service:telegram": {
          id: "service:telegram",
          kind: "service",
          owner: "telegram.Runtime",
          phase: "running",
          health: "degraded",
          ready: false,
          enabled: true,
          configured: true,
          generation: 1,
          revision: 2,
          observed_at: "2026-10-16T00:00:00Z",
          stale: false,
        },
      },
    }
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical,
    })
    expect(items.map((item) => item.id)).toEqual([
      "runtime",
      "tunnel",
      "go:service:telegram",
    ])
    expect(items.find((item) => item.id === "runtime")?.source).toBe("native")
    expect(items.find((item) => item.id === "tunnel")).toMatchObject({
      source: "go",
      label: "Ready",
    })
    expect(
      items.find((item) => item.id === "go:service:telegram")
    ).toMatchObject({ source: "go", tone: "warn" })
    const disconnected = systemStatusItems({
      phase: "reconnecting",
      target,
      tunnel,
      restart: idle,
      canonical,
    })
    expect(disconnected.some((item) => item.label === "Ready")).toBe(false)
    expect(
      disconnected.find((item) => item.id === "go-status-unavailable")?.label
    ).toBe("Unknown")
    const stale = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical: { ...canonical, phase: "stale", targets: {} },
    })
    expect(stale.some((item) => item.id === "tunnel")).toBe(false)
    expect(
      stale.find((item) => item.id === "go-status-unavailable")?.source
    ).toBe("go")
    const wrongTarget = systemStatusItems({
      phase: "connected",
      target: { ...target, target_id: "target_next" },
      tunnel,
      restart: idle,
      canonical,
    })
    expect(wrongTarget.some((item) => item.id === "go:service:telegram")).toBe(
      false
    )
    expect(
      wrongTarget.find((item) => item.id === "go-status-unavailable")?.label
    ).toBe("Unknown")
    const previousRun = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical,
      expectedRunId: "run_replacement",
      expectedGeneration: 3,
    })
    expect(previousRun.some((item) => item.id === "tunnel")).toBe(false)
    expect(
      previousRun.find((item) => item.id === "go-status-unavailable")
    ).toMatchObject({ source: "go", label: "Unknown" })
    const previousGeneration = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical,
      expectedRunId: canonical.runId,
      expectedGeneration: 4,
    })
    expect(
      previousGeneration.some((item) => item.id === "go:service:telegram")
    ).toBe(false)
    expect(
      previousGeneration.find((item) => item.id === "go-status-unavailable")
        ?.label
    ).toBe("Unknown")
    const staleOwner = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical: {
        ...canonical,
        targets: {
          "service:telegram": {
            ...canonical.targets["service:telegram"],
            stale: true,
          },
        },
      },
    })
    expect(
      staleOwner.find((item) => item.id === "go:service:telegram")
    ).toMatchObject({ label: "Stale", priority: 0, source: "go" })
  })
  it("shows only configured readiness and verified tunnel state", () => {
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
    })
    expect(items.map((item) => item.id)).toEqual([
      "runtime",
      "tunnel",
      "readiness:telegram",
    ])
    expect(systemStatusSummary(items)).toMatchObject({
      label: "Ready",
      tone: "success",
      issues: 0,
    })
  })

  it("keeps an active native rebuild visible even while Go is disconnected", () => {
    const items = systemStatusItems({
      phase: "disconnected",
      target,
      tunnel,
      restart: {
        phase: "building_runtime",
        target_id: "target_main",
        message: "Building Go",
      },
      developerModeEnabled: true,
    })
    expect(items.find((item) => item.id === "dev-restart")?.label).toBe(
      "In progress"
    )
    expect(systemStatusSummary(items)).toMatchObject({
      label: "1 issue",
      tone: "error",
      issues: 1,
    })
  })

  it("counts degraded tunnel and readiness failures without inventing services", () => {
    const items = systemStatusItems({
      phase: "connected",
      target: {
        ...target,
        readiness: [
          { id: "upstream", label: "Upstream", configured: true, ready: false },
        ],
      },
      tunnel: {
        ...tunnel,
        status: {
          ...tunnel.status,
          tunnel_ready: false,
          tunnel_poll_failures: 2,
        },
      } as TunnelReconnectModel,
      restart: idle,
    })
    expect(systemStatusSummary(items)).toMatchObject({
      label: "2 issues",
      issues: 2,
      tone: "warn",
    })
  })

  it("keeps Go Runtime connected while an OpenAI-only restart is in progress", () => {
    const items = systemStatusItems({
      phase: "connected",
      target: {
        ...target,
        degraded: true, // Native readiness marks the overall target degraded.
        readiness: [
          {
            id: "openai-tunnel",
            label: "OpenAI Tunnel",
            configured: true,
            ready: false,
          },
        ],
      },
      tunnel: {
        ...tunnel,
        stage: "verifying",
        busy: true,
        status: { ...tunnel.status, tunnel_ready: false, tunnel_running: true },
      } as TunnelReconnectModel,
      restart: idle,
    })
    expect(items.find((item) => item.id === "runtime")).toMatchObject({
      label: "Connected",
      tone: "success",
    })
    expect(items.find((item) => item.id === "tunnel")).toMatchObject({
      label: "Reconnecting",
      tone: "active",
    })
    expect(items.some((item) => item.id === "readiness:openai-tunnel")).toBe(
      false
    )
    expect(systemStatusSummary(items)).toMatchObject({
      label: "Tunnel reconnecting",
      issues: 0,
      tone: "active",
    })
  })

  it("still reports actual native transport and target ownership failures", () => {
    const disconnected = systemStatusItems({
      phase: "reconnecting",
      target,
      tunnel,
      restart: idle,
    })
    expect(disconnected.find((item) => item.id === "runtime")?.label).toBe(
      "Connecting"
    )
    const unhealthy = systemStatusItems({
      phase: "connected",
      target: { ...target, degraded: true, ownership_conflict: true },
      tunnel,
      restart: idle,
    })
    expect(unhealthy.find((item) => item.id === "runtime")?.label).toBe(
      "Degraded"
    )
  })

  it("does not claim tunnel health if no tunnel data is present", () => {
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel: { ...tunnel, status: null },
      restart: idle,
    })
    expect(items.some((item) => item.id === "tunnel")).toBe(false)
  })

  it("preserves unsupported, stale, running and unavailable Go owners without false aggregate readiness", () => {
    const base = {
      kind: "service" as const,
      owner: "Go.Owner",
      phase: "unknown" as const,
      health: "unknown" as const,
      ready: false,
      enabled: true,
      configured: true,
      stale: false,
      revision: 8,
      generation: 2,
      observed_at: "2026-10-17T00:00:00Z",
    }
    const canonical: RuntimeStatusSnapshot = {
      source: "go-status-sync",
      phase: "ready",
      targetId: target.target_id,
      switchGeneration: 7,
      runId: "run-live",
      revision: 8,
      cursor: "safe",
      sequence: 8,
      error: "",
      targets: Object.fromEntries(
        (
          [
            ["unsupported", { phase: "unsupported", health: "unsupported" }],
            ["stale", { stale: true }],
            ["running", { phase: "running", health: "unknown" }],
            ["unavailable", { health: "unavailable" }],
            ["disabled", { enabled: false }],
          ] as Array<[string, Record<string, unknown>]>
        ).map(([name, override]) => {
          const id = `service:${name}`
          return [id, { ...base, ...override, id }]
        })
      ) as RuntimeStatusSnapshot["targets"],
    }
    const statuses = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
      canonical,
    })
    const byId = (name: string) =>
      statuses.find((item) => item.id === `go:service:${name}`)
    expect(byId("unsupported")).toMatchObject({
      label: "Unsupported",
      priority: 0,
    })
    expect(byId("stale")).toMatchObject({ label: "Stale", priority: 0 })
    expect(byId("running")).toMatchObject({ label: "Not ready", priority: 0 })
    expect(byId("unavailable")).toMatchObject({
      label: "Unavailable",
      priority: 3,
    })
    expect(byId("disabled")).toMatchObject({ label: "Disabled", priority: 0 })
    expect(systemStatusSummary(statuses).issues).toBe(1)
    const withoutFailure = statuses.filter(
      (item) => item.id !== "go:service:unavailable"
    )
    expect(systemStatusSummary(withoutFailure)).toMatchObject({
      label: "Unknown",
      issues: 0,
      tone: "neutral",
    })
  })

  it("never reports Go component rows while the runtime is offline, even from a previously ready snapshot", () => {
    const component = {
      id: "service:telegram",
      kind: "service" as const,
      owner: "telegram.Runtime",
      phase: "ready" as const,
      health: "healthy" as const,
      ready: true,
      enabled: true,
      configured: true,
      stale: false,
      revision: 3,
      generation: 1,
      observed_at: "2026-10-16T00:00:00Z",
    }
    const items = systemStatusItems({
      phase: "disconnected",
      target,
      tunnel,
      restart: idle,
      expectedRunId: "run_old",
      expectedGeneration: 4,
      canonical: {
        source: "go-status-sync",
        phase: "ready",
        targetId: "target_main",
        switchGeneration: 4,
        runId: "run_old",
        revision: 3,
        cursor: "signed",
        sequence: 3,
        error: "",
        targets: { "service:telegram": component },
      },
    })
    expect(items.find((item) => item.id === "runtime")).toMatchObject({
      source: "native",
      label: "Offline",
    })
    expect(items.some((item) => item.id === "go:service:telegram")).toBe(false)
    expect(items.find((item) => item.id === "go-status-unavailable")).toMatchObject(
      { label: "Unknown", priority: 0 }
    )
  })

  it("keeps pending completion and background owners independent of the native host row", () => {
    const entry = (
      id: string,
      overrides: Partial<RuntimeStatusSnapshot["targets"][string]>
    ): RuntimeStatusSnapshot["targets"][string] => ({
      id,
      kind: "service",
      owner: `Go.${id}`,
      phase: "ready",
      health: "healthy",
      ready: true,
      enabled: true,
      configured: true,
      stale: false,
      revision: 5,
      generation: 1,
      observed_at: "2026-10-16T00:00:00Z",
      ...overrides,
    })
    const items = systemStatusItems({
      phase: "connected",
      target: {
        ...target,
        degraded: true,
        readiness: [
          { id: "completion-notifications", label: "Completion", configured: true, ready: false },
        ],
      },
      tunnel,
      restart: idle,
      expectedRunId: "run_live",
      expectedGeneration: 9,
      canonical: {
        source: "go-status-sync",
        phase: "ready",
        targetId: "target_main",
        switchGeneration: 9,
        runId: "run_live",
        revision: 5,
        cursor: "signed",
        sequence: 5,
        error: "",
        targets: {
          "service:completion-manager": entry("service:completion-manager", {}),
          "service:completion-notifications": entry(
            "service:completion-notifications",
            { phase: "unknown", health: "unknown", ready: false }
          ),
          "service:background-notifications": entry(
            "service:background-notifications",
            { phase: "running", health: "degraded", ready: false }
          ),
        },
      },
    })
    // Native host readiness stays native; a pending completion owner is a Go row.
    expect(items.find((item) => item.id === "runtime")).toMatchObject({
      label: "Connected",
      priority: 0,
    })
    const go = (name: string) => items.find((item) => item.id === `go:service:${name}`)
    expect(go("completion-manager")).toMatchObject({ label: "Ready", priority: 0 })
    expect(go("completion-notifications")).toMatchObject({ label: "Unknown", priority: 0 })
    expect(go("background-notifications")).toMatchObject({ label: "Degraded", priority: 2 })
    expect(items.some((item) => item.id === "readiness:completion-notifications")).toBe(false)
    expect(systemStatusSummary(items)).toMatchObject({ issues: 1, tone: "warn" })
  })
})
