import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  RuntimeSwitchResult,
  RuntimeTargetsSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"

import type { DesktopSetupClient } from "../setup/client"
import {
  resolveDesktopActiveRuntimeSession,
  resolveDesktopShellPhase,
  runtimeInventoryNeedsSync,
  useDesktopRuntimeShell,
} from "./runtime-shell"

describe("Desktop runtime shell", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("maps canonical connection state plus discovery/switch state", () => {
    const connected = snapshot("connected")

    expect(resolveDesktopShellPhase(null, true, false)).toBe("discovering")
    expect(resolveDesktopShellPhase(connected, true, true)).toBe("connected")
    expect(resolveDesktopShellPhase(connected, false, true)).toBe("connected")
    expect(resolveDesktopShellPhase(null, false, false)).toBe("disconnected")
    expect(resolveDesktopShellPhase(connected, false, false)).toBe("connected")
    expect(
      resolveDesktopShellPhase(snapshot("reconnecting"), false, false)
    ).toBe("reconnecting")
    expect(resolveDesktopShellPhase(snapshot("degraded"), false, false)).toBe(
      "degraded"
    )
    expect(resolveDesktopShellPhase(snapshot("closed"), false, false)).toBe(
      "disconnected"
    )

    const targetDegraded = snapshot("connected")
    targetDegraded.targets[0].degraded = true
    expect(resolveDesktopShellPhase(targetDegraded, false, false)).toBe(
      "degraded"
    )
  })

  it("does not report Connected while the native connection and target inventory disagree", () => {
    const missingActive = snapshot("connected")
    missingActive.active_target_id = undefined
    missingActive.targets[0].active = false
    expect(runtimeInventoryNeedsSync(missingActive)).toBe(true)
    expect(resolveDesktopShellPhase(missingActive, false, false)).toBe(
      "connecting"
    )

    const staleTarget = snapshot("connected")
    staleTarget.connection.target_id = "target_bbbbbbbbbbbbbbbb"
    expect(runtimeInventoryNeedsSync(staleTarget)).toBe(true)
    expect(resolveDesktopShellPhase(staleTarget, false, false)).toBe(
      "connecting"
    )

    const valid = snapshot("connected")
    expect(runtimeInventoryNeedsSync(valid)).toBe(false)
    expect(resolveDesktopShellPhase(valid, false, false)).toBe("connected")
  })

  it("publishes exactly one complete session for every Desktop route", () => {
    const valid = snapshot("connected")
    expect(resolveDesktopActiveRuntimeSession(valid)).toEqual({
      targetId: "target_aaaaaaaaaaaaaaaa",
      generation: 1,
      runId: "run_target_aaaaaaaaaaaaaaaa",
    })

    const missingRun = structuredClone(valid)
    delete missingRun.connection.run_id
    expect(resolveDesktopActiveRuntimeSession(missingRun)).toBeNull()

    const staleTarget = structuredClone(valid)
    staleTarget.connection.target_id = "target_bbbbbbbbbbbbbbbb"
    expect(resolveDesktopActiveRuntimeSession(staleTarget)).toBeNull()

    const staleInventory = structuredClone(valid)
    staleInventory.targets[0].active = false
    expect(resolveDesktopActiveRuntimeSession(staleInventory)).toBeNull()

    const invalidGeneration = structuredClone(valid)
    invalidGeneration.switch_generation = Number.NaN
    expect(resolveDesktopActiveRuntimeSession(invalidGeneration)).toBeNull()

    const disconnected = snapshot("reconnecting")
    expect(resolveDesktopActiveRuntimeSession(disconnected)).toBeNull()

    const replacement = snapshot("connected", "target_bbbbbbbbbbbbbbbb")
    expect(resolveDesktopActiveRuntimeSession(replacement)).toEqual({
      targetId: "target_bbbbbbbbbbbbbbbb",
      generation: 2,
      runId: "run_target_bbbbbbbbbbbbbbbb",
    })
  })

  it("does not expose a Connected state without a complete runtime session", async () => {
    const fixture = clientFixture("connected")
    const missing = snapshot("connected")
    delete missing.connection.run_id
    fixture.client.targets = async () => structuredClone(missing)
    const { result, unmount } = renderHook(() =>
      useDesktopRuntimeShell(fixture.client)
    )
    try {
      await waitFor(() => expect(result.current.snapshot).not.toBeNull())
      expect(result.current.session).toBeNull()
      expect(result.current.phase).toBe("connecting")
    } finally {
      unmount()
    }
  })

  it("refreshes a stale active target automatically after native startup attachment", async () => {
    const fixture = clientFixture("connected")
    const stale = snapshot("connected")
    stale.active_target_id = undefined
    stale.targets[0].active = false
    let discoveries = 0
    fixture.client.targets = async () => {
      discoveries++
      return structuredClone(discoveries === 1 ? stale : snapshot("connected"))
    }
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connected"))
    expect(result.current.activeTarget?.active).toBe(true)
    expect(result.current.selectedTargetId).toBe("target_aaaaaaaaaaaaaaaa")
    expect(discoveries).toBeGreaterThanOrEqual(2)
    expect(fixture.activateCalls).toEqual([])
  })

  it("reconciles a native target cutover instead of trusting a stale Connected badge", async () => {
    const fixture = clientFixture("connected")
    const stale = snapshot("connected")
    stale.connection.target_id = "target_bbbbbbbbbbbbbbbb"
    let discoveries = 0
    fixture.client.targets = async () => {
      discoveries++
      return structuredClone(
        discoveries === 1
          ? stale
          : snapshot("connected", "target_bbbbbbbbbbbbbbbb")
      )
    }
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() =>
      expect(result.current.selectedTargetId).toBe("target_bbbbbbbbbbbbbbbb")
    )
    expect(result.current.phase).toBe("connected")
    expect(result.current.activeTarget?.target_id).toBe(
      "target_bbbbbbbbbbbbbbbb"
    )
    expect(result.current.snapshot?.switch_generation).toBe(2)
    expect(fixture.activateCalls).toEqual([])
  })

  it("retries inventory-only reconciliation after a stale cached discovery result", async () => {
    const fixture = clientFixture("connected")
    const stale = snapshot("connected")
    stale.targets[0].active = false
    let discoveries = 0
    fixture.client.targets = async () => {
      discoveries++
      return structuredClone(discoveries <= 2 ? stale : snapshot("connected"))
    }

    vi.useFakeTimers()
    const { result, unmount } = renderHook(() =>
      useDesktopRuntimeShell(fixture.client)
    )
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(result.current.phase).toBe("connecting")
      expect(discoveries).toBe(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(result.current.phase).toBe("connected")
      expect(fixture.activateCalls).toEqual([])
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it("switches target through native authority without browser target persistence", async () => {
    const fixture = clientFixture()
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connected"))
    expect(result.current.selectedTargetId).toBe("target_aaaaaaaaaaaaaaaa")

    await act(async () => {
      await result.current.selectTarget("target_bbbbbbbbbbbbbbbb")
    })

    await waitFor(() =>
      expect(result.current.selectedTargetId).toBe("target_bbbbbbbbbbbbbbbb")
    )
    expect(fixture.activateCalls).toEqual(["target_bbbbbbbbbbbbbbbb"])
    expect(window.localStorage.getItem("codemcp-desktop-layout-v1")).toBeNull()
  })

  it("reattaches a disconnected saved target after a Desktop reload", async () => {
    const fixture = clientFixture("disconnected")
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connected"))
    expect(fixture.activateCalls).toEqual(["target_aaaaaaaaaaaaaaaa"])
  })

  it("leaves discovering once target inventory is available while attachment is pending", async () => {
    const fixture = clientFixture("disconnected")
    let completeAttachment!: (value: RuntimeSwitchResult) => void
    fixture.client.activateTarget = () =>
      new Promise<RuntimeSwitchResult>((resolve) => {
        completeAttachment = resolve
      })
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connecting"))
    expect(result.current.targets).toHaveLength(2)
    expect(result.current.selectedTargetId).toBe("target_aaaaaaaaaaaaaaaa")

    await act(async () => {
      completeAttachment(switchResult(snapshot("connected")))
    })
    await waitFor(() => expect(result.current.phase).toBe("connected"))
  })

  it("rediscovers automatically when initial native target discovery fails", async () => {
    const fixture = clientFixture()
    let attempts = 0
    fixture.client.targets = async () => {
      attempts++
      if (attempts === 1) throw new Error("transient WSL discovery failure")
      return snapshot("connected")
    }

    vi.useFakeTimers()
    const { result, unmount } = renderHook(() =>
      useDesktopRuntimeShell(fixture.client)
    )
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(result.current.phase).toBe("disconnected")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(result.current.phase).toBe("connected")
      expect(attempts).toBe(2)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it("retries attachment instead of only rediscovering a lost connection", async () => {
    const fixture = clientFixture()
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connected"))
    fixture.setCurrent(snapshot("disconnected"))

    await act(async () => {
      await result.current.refresh()
    })

    expect(fixture.activateCalls).toEqual(["target_aaaaaaaaaaaaaaaa"])
    expect(result.current.phase).toBe("connected")
  })

  it("allows reselecting an active target after its connection is lost", async () => {
    const fixture = clientFixture()
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("connected"))
    fixture.setCurrent(snapshot("disconnected"))
    await act(async () => {
      await result.current.refresh(false)
    })
    await act(async () => {
      await result.current.selectTarget("target_aaaaaaaaaaaaaaaa")
    })

    expect(fixture.activateCalls).toEqual(["target_aaaaaaaaaaaaaaaa"])
    expect(result.current.phase).toBe("connected")
  })

  it("does not show the first discovered target as already selected", async () => {
    const fixture = clientFixture("disconnected")
    fixture.client.targets = async () => {
      const discovered = snapshot("disconnected")
      discovered.active_target_id = undefined
      discovered.selected = undefined
      return discovered
    }
    const { result } = renderHook(() => useDesktopRuntimeShell(fixture.client))

    await waitFor(() => expect(result.current.phase).toBe("disconnected"))
    expect(result.current.selectedTargetId).toBe("")
    expect(fixture.activateCalls).toEqual([])
  })
})

function clientFixture(
  initialPhase: RuntimeTargetsSnapshot["connection"]["phase"] = "connected"
) {
  const activateCalls: string[] = []
  let current = snapshot(initialPhase)

  const client: DesktopSetupClient = {
    async targets() {
      return structuredClone(current)
    },
    async activateTarget(targetId) {
      activateCalls.push(targetId)
      current = snapshot("connected", targetId)
      return switchResult(current)
    },
    async inspect() {
      throw new Error("not expected")
    },
    async execute() {
      throw new Error("not expected")
    },
    async verify() {
      throw new Error("not expected")
    },
    async readOnboarding() {
      throw new Error("not expected")
    },
    async saveOnboarding() {
      throw new Error("not expected")
    },
    async settings() {
      return []
    },
    async setSetting() {
      throw new Error("not expected")
    },
  }

  return {
    client,
    activateCalls,
    setCurrent: (next: RuntimeTargetsSnapshot) => {
      current = next
    },
  }
}

function snapshot(
  phase: RuntimeTargetsSnapshot["connection"]["phase"],
  activeTargetId = "target_aaaaaaaaaaaaaaaa"
): RuntimeTargetsSnapshot {
  const first = target("target_aaaaaaaaaaaaaaaa", "Native Windows")
  const second = target("target_bbbbbbbbbbbbbbbb", "WSL Ubuntu")
  for (const item of [first, second]) {
    item.active = item.target_id === activeTargetId
    item.selected = item.active
  }

  return {
    targets: [first, second],
    issues: [],
    selected: {
      kind: activeTargetId === first.target_id ? "native_windows" : "wsl",
      distribution: activeTargetId === first.target_id ? undefined : "Ubuntu",
      target_id: activeTargetId,
    },
    active_target_id: activeTargetId,
    connection: {
      phase,
      target_id: activeTargetId,
      run_id: "run_" + activeTargetId,
      control_connected: phase === "connected" || phase === "degraded",
      stream_connected: phase === "connected",
      reconnect_attempt: phase === "reconnecting" ? 1 : 0,
      runtime_replacements: 0,
    },
    switch_generation: activeTargetId === first.target_id ? 1 : 2,
  }
}

function target(targetId: string, name: string): RuntimeTargetView {
  return {
    target_id: targetId,
    kind: name.startsWith("WSL") ? "wsl" : "native_windows",
    name,
    distribution: name.startsWith("WSL") ? "Ubuntu" : undefined,
    platform: name.startsWith("WSL") ? "linux" : "windows",
    arch: "amd64",
    protocol_version: 1,
    config_root_id: targetId,
    binary_installed: true,
    configured: true,
    running: true,
    managed: true,
    ownership_conflict: false,
    state: "ready",
    recovery: "none",
    degraded: false,
    lifecycle_operations: [],
    readiness: [],
    diagnostics: [],
    selected: false,
    active: false,
  }
}

function switchResult(
  snapshotValue: RuntimeTargetsSnapshot
): RuntimeSwitchResult {
  const targetValue = snapshotValue.targets.find((target) => target.active)
  if (!targetValue) throw new Error("active target fixture missing")
  return {
    target: structuredClone(targetValue),
    connection: structuredClone(snapshotValue.connection),
    workspace_selection_cleared: true,
    surface_rebind_required: false,
    switch_generation: snapshotValue.switch_generation,
  }
}
