import { describe, expect, it } from "vitest"

import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import type { StatusSyncTarget } from "@/runtime/status-sync"

import {
  componentRestartAllowed,
  componentRestartRequest,
  componentState,
  componentTitle,
  newComponentActionKey,
  restartOperationReceipt,
  restartTerminalOutcome,
  runtimeComponents,
  verifiedReadyCount,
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
  revision: Math.max(6, ...items.map((item) => item.revision)),
  cursor: "signed",
  sequence: 1,
  error: "",
  targets: Object.fromEntries(items.map((item) => [item.id, item])),
})
const runtime = target("runtime", {
  kind: "runtime",
  // Go run generation; deliberately different from the native switch (7).
  generation: 12,
  actions: [],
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
    const current = snapshot([runtime, allowed])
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
      target("upstream:alpha", { kind: "service", actions: allowed.actions }),
      target("service:alpha", { kind: "upstream", actions: allowed.actions }),
    ]) {
      expect(
        componentRestartAllowed(snapshot([runtime, candidate]), candidate)
      ).toBe(false)
    }
    const upstream = target("upstream:alpha", {
      kind: "upstream",
      configured: null,
      enabled: null,
      actions: allowed.actions,
    })
    expect(
      componentRestartAllowed(snapshot([runtime, upstream]), upstream)
    ).toBe(true)
    // Without a valid Go run generation (or with a stale runtime target)
    // no restart is possible, regardless of the native switch generation.
    expect(componentRestartAllowed(snapshot([allowed]), allowed)).toBe(false)
    for (const broken of [
      target("runtime", { kind: "runtime", generation: 0, actions: [] }),
      target("runtime", { kind: "runtime", stale: true, actions: [] }),
      target("runtime", { kind: "service", actions: [] }),
    ]) {
      expect(
        componentRestartAllowed(snapshot([broken, allowed]), allowed)
      ).toBe(false)
    }
    expect(
      componentRestartAllowed(snapshot([runtime, allowed], "stale"), allowed)
    ).toBe(false)
    expect(componentRestartAllowed(snapshot([runtime]), allowed)).toBe(false)
    expect(
      componentRestartAllowed(
        current,
        target("service:telegram", { revision: 4, actions: allowed.actions })
      )
    ).toBe(false)
  })

  it("never makes unknown, stale, disabled or unobserved health ready", () => {
    expect(componentState(target("service:a"))).toBe("ready")
    expect(componentState(target("service:a", { stale: true }))).toBe("stale")
    expect(componentState(target("service:a", { health: "degraded" }))).toBe(
      "degraded"
    )
    expect(componentState(target("service:a", { health: "unhealthy" }))).toBe(
      "failed"
    )
    expect(componentState(target("service:a", { health: "unknown" }))).toBe(
      "unknown"
    )
    expect(componentState(target("service:a", { enabled: false }))).toBe(
      "disabled"
    )
    expect(
      componentState(
        target("service:a", {
          phase: "unsupported",
          health: "unsupported",
          ready: false,
        })
      )
    ).toBe("unsupported")
    expect(
      componentState(
        target("service:a", {
          phase: "running",
          health: "unknown",
          ready: false,
        })
      )
    ).toBe("running")
    expect(
      componentState(
        target("service:a", { health: "unavailable", ready: false })
      )
    ).toBe("unavailable")
  })
  it("keeps unknown and unsupported separate from failures and verified ready count", () => {
    const all = snapshot([
      target("service:ready"),
      target("service:running", {
        phase: "running",
        health: "unknown",
        ready: false,
      }),
      target("service:unsupported", {
        phase: "unsupported",
        health: "unsupported",
        ready: false,
      }),
      target("service:stale", { stale: true }),
      target("service:unknown", {
        phase: "unknown",
        health: "unknown",
        ready: false,
      }),
      target("service:failed", {
        phase: "failed",
        health: "unhealthy",
        ready: false,
        reason_code: "worker_start_failed",
      }),
    ])
    expect(runtimeComponents(all)).toHaveLength(6)
    expect(verifiedReadyCount(all)).toBe(1)
    expect(runtimeComponents(all, "", "issues").map((item) => item.id)).toEqual(
      ["service:failed"]
    )
    expect(
      runtimeComponents(all, "", "unsupported").map((item) => item.id)
    ).toEqual(["service:unsupported"])
    expect(runtimeComponents(all, "", "stale").map((item) => item.id)).toEqual([
      "service:stale",
    ])
    expect(
      runtimeComponents(all, "", "running").map((item) => item.id)
    ).toEqual(["service:running"])
  })

  it("never treats an ACK, a forged operation identity or a different Go run as a terminal receipt", () => {
    const expected = {
      runId: "run_bound",
      runGeneration: 12,
      targetId: "service:tunnel",
      targetGeneration: 4,
    }
    const record = {
      id: `op_${"a".repeat(24)}`,
      run_id: "run_bound",
      target: "service:tunnel",
      target_generation: 4,
      run_generation: 12,
      action: "restart",
      step: "verifying",
    }
    expect(() =>
      restartOperationReceipt({ ok: true, name: "tunnel", pid: 123 }, expected)
    ).toThrow(/does not match/)
    expect(restartOperationReceipt(record, expected)).toEqual({
      id: record.id,
      runGeneration: 12,
      step: "verifying",
    })
    for (const forged of [
      { ...record, run_id: "another-run" },
      { ...record, target: "service:telegram" },
      { ...record, target_generation: 5 },
      { ...record, id: "op_invalid" },
      { ...record, run_generation: 0 },
      { ...record, step: "success" },
    ]) {
      expect(() => restartOperationReceipt(forged, expected)).toThrow(
        /does not match/
      )
    }
  })

  it("confirms only the correlated terminal Go operation and never another ready revision", () => {
    const op = `op_${"b".repeat(24)}`
    const lifecycle = {
      targetId: "target_bound",
      componentId: "service:tunnel",
      runId: "run_bound",
      switchGeneration: 7,
      // Go run generation (runtime target), not the native switch (7).
      runGeneration: 12,
      revision: 6,
      componentGeneration: 4,
      operationId: op,
    }
    const ready = target("service:tunnel", {
      revision: 7,
      generation: 5,
      operation_id: op,
      operation_step: "ready",
    })
    expect(restartTerminalOutcome(snapshot([runtime, ready]), lifecycle)).toBe(
      "ready"
    )
    expect(
      restartTerminalOutcome(snapshot([runtime, ready]), {
        ...lifecycle,
        operationId: null,
      })
    ).toBeNull()
    expect(
      restartTerminalOutcome(snapshot([runtime, ready]), {
        ...lifecycle,
        runId: "old_run",
      })
    ).toBeNull()
    // The native switch generation can never stand in for the Go run.
    expect(
      restartTerminalOutcome(snapshot([runtime, ready]), {
        ...lifecycle,
        runGeneration: 7,
      })
    ).toBeNull()
    expect(
      restartTerminalOutcome(
        snapshot([
          target("runtime", { kind: "runtime", generation: 13, actions: [] }),
          ready,
        ]),
        lifecycle
      )
    ).toBeNull()
    expect(restartTerminalOutcome(snapshot([ready]), lifecycle)).toBeNull()
    for (const wrong of [
      { ...ready, operation_id: `op_${"c".repeat(24)}` },
      { ...ready, operation_step: "verifying" },
      { ...ready, revision: 6 },
      { ...ready, generation: 3 },
      { ...ready, stale: true },
      { ...ready, ready: false },
    ]) {
      expect(
        restartTerminalOutcome(snapshot([runtime, wrong]), lifecycle)
      ).toBeNull()
    }
    const failed = {
      ...ready,
      phase: "failed",
      health: "unhealthy",
      ready: false,
      operation_step: "failed",
    }
    expect(restartTerminalOutcome(snapshot([runtime, failed]), lifecycle)).toBe(
      "failed"
    )
    expect(
      restartTerminalOutcome(
        snapshot([runtime, { ...failed, stale: true }]),
        lifecycle
      )
    ).toBeNull()
    expect(
      restartTerminalOutcome(snapshot([runtime, failed], "stale"), lifecycle)
    ).toBeNull()
    // A Go-declared terminal non-ready receipt is reported, but a receipt can
    // never upgrade an operation to ready.
    expect(
      restartTerminalOutcome(snapshot([runtime]), {
        ...lifecycle,
        receiptStep: "failed",
      })
    ).toBe("failed")
    expect(
      restartTerminalOutcome(snapshot([runtime]), {
        ...lifecycle,
        receiptStep: "ready",
      })
    ).toBeNull()
  })

  it("builds the full fenced restart request from the Go run generation", () => {
    const tunnel = target("service:tunnel", { generation: 4 })
    expect(
      componentRestartRequest(
        snapshot([runtime, tunnel]),
        tunnel,
        "restart_key_1"
      )
    ).toEqual({
      target: "service:tunnel",
      action: "restart",
      expected_run_generation: 12,
      expected_target_generation: 4,
      idempotency_key: "restart_key_1",
      confirm_disruption: true,
    })
    expect(() =>
      componentRestartRequest(snapshot([tunnel]), tunnel, "key")
    ).toThrow()
    expect(() =>
      componentRestartRequest(snapshot([runtime, tunnel]), tunnel, "")
    ).toThrow()
    expect(newComponentActionKey()).toMatch(/^restart_[a-f0-9]{24}$/)
    expect(newComponentActionKey()).not.toBe(newComponentActionKey())
  })
})
