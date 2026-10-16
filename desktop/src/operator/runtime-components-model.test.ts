import { describe, expect, it } from "vitest"

import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import type { StatusSyncTarget } from "@/runtime/status-sync"

import {
  componentRestartAllowed,
  componentState,
  componentTitle,
  runtimeComponents,
} from "./runtime-components-model"

const target = (
  id: string,
  overrides: Partial<StatusSyncTarget> = {}
): StatusSyncTarget => ({
  id,
  kind: "service",
  owner: "Go Owner",
  phase: "ready",
  health: "healthy",
  ready: true,
  stale: false,
  configured: true,
  enabled: true,
  generation: 4,
  revision: 6,
  observed_at: "2026-10-16T00:00:00Z",
  actions: [{ action: "restart", supported: true, allowed: false }],
  ...overrides,
})
const snapshot = (
  items: StatusSyncTarget[],
  phase: RuntimeStatusSnapshot["phase"] = "ready"
): RuntimeStatusSnapshot => ({
  phase,
  source: "go-status-sync",
  targetId: "target_bound",
  switchGeneration: 7,
  runId: "run_bound",
  revision: 6,
  cursor: "signed",
  sequence: 1,
  error: "",
  targets: Object.fromEntries(items.map((item) => [item.id, item])),
})

describe("runtime components canonical action/health projection", () => {
  it("filters/sorts dynamic Go services without displaying native or unauthorized targets", () => {
    const items = [
      target("service:z", { health: "degraded", ready: false }),
      target("integration:c", { kind: "integration", enabled: false }),
      target("approval:x", { kind: "approval" }),
      target("service:a"),
      target("service:search-agent", {
        owner: "Go Search",
        health: "unhealthy",
        ready: false,
      }),
    ]
    expect(runtimeComponents(snapshot(items)).map((item) => item.id)).toEqual([
      "integration:c",
      "service:a",
      "service:search-agent",
      "service:z",
    ])
    expect(
      runtimeComponents(snapshot(items), "go search").map((item) => item.id)
    ).toEqual(["service:search-agent"])
    expect(
      runtimeComponents(snapshot(items), "", "issues").map((item) => item.id)
    ).toEqual(["service:search-agent", "service:z"])
    expect(
      runtimeComponents(snapshot(items), "", "disabled").map((item) => item.id)
    ).toEqual(["integration:c"])
    expect(
      runtimeComponents(snapshot(items), "", "ready").map((item) => item.id)
    ).toEqual(["service:a"])
    expect(runtimeComponents(snapshot(items, "stale"))).toEqual([])
    expect(componentTitle(target("service:tunnel"))).toBe("OpenAI Tunnel")
  })

  it("requires live supported and allowed restart plus current owned target identity", () => {
    const baseline = target("service:telegram")
    const allowed = target("service:telegram", {
      actions: [{ action: "restart", supported: true, allowed: true }],
    })
    const current = snapshot([allowed])
    expect(componentRestartAllowed(current, baseline)).toBe(false)
    expect(componentRestartAllowed(current, allowed)).toBe(true)
    for (const candidate of [
      target("service:telegram", { stale: true, actions: allowed.actions }),
      target("service:telegram", { enabled: false, actions: allowed.actions }),
      target("service:telegram", {
        configured: false,
        actions: allowed.actions,
      }),
      target("service:telegram", {
        actions: [{ action: "restart", supported: false, allowed: true }],
      }),
      target("service:telegram", {
        actions: [{ action: "restart", supported: true, allowed: false }],
      }),
      target("integration:telegram", {
        kind: "integration",
        actions: allowed.actions,
      }),
    ]) {
      expect(componentRestartAllowed(snapshot([candidate]), candidate)).toBe(
        false
      )
    }
    expect(componentRestartAllowed(snapshot([allowed], "stale"), allowed)).toBe(
      false
    )
    expect(componentRestartAllowed(snapshot([]), allowed)).toBe(false)
    expect(
      componentRestartAllowed(
        current,
        target("service:telegram", { revision: 4, actions: allowed.actions })
      )
    ).toBe(false)
  })

  it("never makes unknown, stale, disabled or unobserved health ready", () => {
    expect(componentState(target("service:a"))).toBe("ready")
    expect(componentState(target("service:a", { stale: true }))).toBe("unknown")
    expect(componentState(target("service:a", { health: "degraded" }))).toBe(
      "issue"
    )
    expect(componentState(target("service:a", { health: "unhealthy" }))).toBe(
      "issue"
    )
    expect(componentState(target("service:a", { health: "unknown" }))).toBe(
      "unknown"
    )
    expect(componentState(target("service:a", { enabled: false }))).toBe(
      "disabled"
    )
  })
})
