import { describe, expect, it } from "vitest"

import type { DesktopDevRestartStatus } from "@/native/dev-restart"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import { operationReceipts } from "./operation-center-model"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

const restart: DesktopDevRestartStatus = { phase: "idle" }
const tunnel: TunnelReconnectModel = {
  status: null,
  stage: null,
  events: [],
  error: "",
  available: false,
  busy: false,
  reconnect: async () => {},
}
function snapshot(
  phase: RuntimeStatusSnapshot["phase"] = "ready"
): RuntimeStatusSnapshot {
  return {
    source: "go-status-sync",
    phase,
    targetId: "target_a",
    switchGeneration: 4,
    runId: "run_a",
    revision: 7,
    cursor: "c",
    error: "",
    sequence: 7,
    targets: {
      "service:worker": {
        id: "service:worker",
        kind: "service",
        owner: "app.Service",
        phase: "ready",
        health: "healthy",
        ready: true,
        enabled: true,
        configured: true,
        generation: 2,
        revision: 7,
        observed_at: "2026-10-17T02:00:00Z",
        stale: false,
        operation_id: "op_01",
        operation_step: "ready",
        actions: [],
      },
      "service:tunnel": {
        id: "service:tunnel",
        kind: "service",
        owner: "tunnel.Client",
        phase: "running",
        health: "unknown",
        ready: false,
        enabled: true,
        configured: true,
        generation: 2,
        revision: 6,
        observed_at: "2026-10-17T01:00:00Z",
        stale: false,
        operation_id: "op_02",
        operation_step: "verifying",
        actions: [],
      },
    },
  }
}

describe("System Center source-bound Operation Center", () => {
  it("exposes real Go IDs, separate native provenance and only verified terminal states", () => {
    const value = operationReceipts(
      snapshot(),
      "target_a",
      {
        phase: "completed",
        target_id: "target_a",
        started_at: "2026-10-17T01:55:00Z",
        finished_at: "2026-10-17T02:03:00Z",
        message: "New Go run verified",
      },
      {
        ...tunnel,
        stage: "timed_out",
        events: [
          {
            stage: "timed_out",
            at: "2026-10-17T02:02:00Z",
            message: "Outcome uncertain after tunnel transport timeout",
          },
        ],
      },
      true
    )
    expect(value.map((item) => item.source)).toEqual([
      "native",
      "tunnel",
      "go",
      "go",
    ])
    expect(value.find((item) => item.operationId === "op_01")).toMatchObject({
      outcome: "verified",
      source: "go",
      runId: "run_a",
      targetId: "service:worker",
    })
    expect(value.find((item) => item.operationId === "op_02")).toMatchObject({
      outcome: "active",
      source: "go",
    })
    expect(value.find((item) => item.source === "tunnel")).toMatchObject({
      outcome: "unverified",
    })
    expect(
      value.find((item) => item.source === "native")?.operationId
    ).toBeUndefined()
    expect(value.some((item) => item.details?.includes("SECRET"))).toBe(false)
  })

  it("discards stale/wrong-runtime Go status and developer records outside developer mode", () => {
    const data = snapshot()
    expect(
      operationReceipts(data, "other_target", restart, tunnel, true)
    ).toEqual([])
    expect(
      operationReceipts(snapshot("idle"), "target_a", restart, tunnel, true)
    ).toEqual([])
    expect(
      operationReceipts(
        data,
        "target_a",
        {
          phase: "building_runtime",
          target_id: "target_a",
          logs: ["SECRET BUILD COMMAND"],
        },
        tunnel,
        false
      ).every((item) => item.source === "go")
    ).toBe(true)
  })

  it("fails closed on stale or unverified Go terminal readiness", () => {
    const data = snapshot()
    const unhealthy = {
      ...data,
      targets: {
        ...data.targets,
        "service:worker": {
          ...data.targets["service:worker"],
          phase: "running",
          ready: false,
          health: "degraded",
        },
      },
    }
    const first = operationReceipts(
      unhealthy,
      "target_a",
      restart,
      tunnel,
      false
    )
    expect(first.find((item) => item.operationId === "op_01")?.outcome).toBe(
      "unverified"
    )
    const stale: RuntimeStatusSnapshot = {
      ...data,
      targets: {
        ...data.targets,
        "service:worker": { ...data.targets["service:worker"], stale: true },
      },
    }
    expect(
      operationReceipts(stale, "target_a", restart, tunnel, false).some(
        (item) => item.operationId === "op_01"
      )
    ).toBe(false)
  })

  it("never promotes native tunnel connected event without Go readiness", () => {
    expect(
      operationReceipts(
        snapshot(),
        "target_a",
        restart,
        {
          ...tunnel,
          stage: "connected",
          status: { tunnel_ready: false } as TunnelReconnectModel["status"],
        },
        false
      ).find((item) => item.source === "tunnel")?.outcome
    ).toBe("unverified")
  })
})
