import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview } from "@/lib/runtime-domain"
import type { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { ComponentActionRequest } from "@/operator/runtime-components-model"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"
import type { DesktopRuntimeClient } from "@/runtime/runtime-client"
import { RuntimeStatusStore } from "@/runtime/status-store"
import type {
  StatusSyncResponse,
  StatusSyncTarget,
} from "@/runtime/status-sync"

import {
  tunnelStatusPollDelay,
  useDesktopTunnelReconnect,
} from "./use-tunnel-reconnect"

const binding: DesktopRuntimeBinding = {
  targetId: "target_one",
  generation: 7,
  runId: "run_one",
}
const operationId = `op_${"a".repeat(24)}`
const ready = {
  runtime_running: true,
  tunnel_enabled: true,
  tunnel_configured: true,
  tunnel_running: true,
  tunnel_ready: true,
  tunnel_restarting: false,
  tunnel_poll_last_success: "2026-10-16T00:00:00Z",
} as StatusOverview
const freshReady = {
  ...ready,
  tunnel_poll_last_success: "2026-10-16T00:00:31Z",
}

const runtimeTarget = (
  overrides: Partial<StatusSyncTarget> = {}
): StatusSyncTarget => ({
  id: "runtime",
  kind: "runtime",
  owner: "app.App",
  phase: "ready",
  health: "healthy",
  ready: true,
  enabled: null,
  configured: null,
  // Go run generation: deliberately different from the native switch (7).
  generation: 3,
  revision: 1,
  observed_at: "2026-10-16T00:00:00Z",
  stale: false,
  ...overrides,
})
const tunnelTarget = (
  overrides: Partial<StatusSyncTarget> = {}
): StatusSyncTarget => ({
  id: "service:tunnel",
  kind: "service",
  owner: "tunnel.Client",
  phase: "ready",
  health: "healthy",
  ready: true,
  enabled: true,
  configured: true,
  generation: 1,
  revision: 1,
  observed_at: "2026-10-16T00:00:00Z",
  stale: false,
  actions: [{ action: "restart", supported: true, allowed: true }],
  ...overrides,
})
const envelope = (
  revision: number,
  cursor: string,
  mode: "full" | "delta",
  targets: StatusSyncTarget[],
  run = binding.runId!
): StatusSyncResponse => ({
  schema_version: 1,
  run_id: run,
  revision,
  cursor,
  mode,
  changed: true,
  resync_required: false,
  targets,
  removed: [],
  errors: [],
})

function receiptFor(input: ComponentActionRequest, step = "ready") {
  return {
    id: operationId,
    run_id: binding.runId,
    target: input.target,
    action: input.action,
    run_generation: input.expected_run_generation,
    target_generation: input.expected_target_generation,
    step,
  }
}

function setup(
  responses: StatusOverview[] = [ready],
  options: {
    restart?: (input: ComponentActionRequest) => Promise<unknown>
    step?: string
    preflight?: StatusSyncTarget[]
  } = {}
) {
  const status = vi.fn()
  for (const response of responses) status.mockResolvedValueOnce(response)
  status.mockResolvedValue(responses.at(-1) ?? ready)
  const client = { status } as unknown as RuntimeClient
  const invoke = vi.fn(async (operation: string, input: unknown) => {
    if (operation === "runtime.status.sync")
      return envelope(
        5,
        "cursor_preflight",
        "full",
        options.preflight ?? [runtimeTarget(), tunnelTarget()]
      )
    if (operation !== "runtime.service.restart")
      throw new Error(`unexpected operation ${operation}`)
    const request = input as ComponentActionRequest
    return options.restart
      ? options.restart(request)
      : receiptFor(request, options.step)
  }) as unknown as typeof invokeDesktopRuntimeOperation
  return { client, status, invoke }
}

const restartCalls = (invoke: typeof invokeDesktopRuntimeOperation) =>
  (invoke as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
    ([operation]) => operation === "runtime.service.restart"
  )

describe("useDesktopTunnelReconnect", () => {
  it("verifies reconnect only from the same operation's terminal ready on canonical Go revisions", async () => {
    const pending: Array<(value: StatusSyncResponse) => void> = []
    const syncStatus = vi.fn(
      () => new Promise<StatusSyncResponse>((resolve) => pending.push(resolve))
    )
    const legacyStatus = vi.fn()
    const client = {
      syncStatus,
      status: legacyStatus,
    } as unknown as DesktopRuntimeClient
    const store = new RuntimeStatusStore(client, binding)
    const invoke = vi.fn(async (_operation: string, input: unknown) =>
      receiptFor(input as ComponentActionRequest, "degraded")
    ) as unknown as typeof invokeDesktopRuntimeOperation
    const { result, unmount } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke, store)
    )
    await act(async () => {
      pending[0](
        envelope(1, "cursor1", "full", [runtimeTarget(), tunnelTarget()])
      )
    })
    await waitFor(() => expect(result.current.status?.tunnel_ready).toBe(true))
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("verifying")
    expect(legacyStatus).not.toHaveBeenCalled()
    // The full, fenced DTO: Go run generation 3 (not native switch 7).
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "runtime.service.restart",
      {
        target: "service:tunnel",
        action: "restart",
        expected_run_generation: 3,
        expected_target_generation: 1,
        idempotency_key: expect.stringMatching(/^restart_[a-f0-9]{24}$/),
        confirm_disruption: true,
      },
      true,
      "target_one",
      7,
      "run_one"
    )
    // A newer healthy revision of the owner is NOT success without the
    // matching operation ID and terminal ready.
    await act(async () => {
      pending[1](
        envelope(2, "cursor2", "delta", [tunnelTarget({ revision: 2, generation: 2 })])
      )
    })
    expect(result.current.stage).toBe("verifying")
    await act(async () => {
      pending[2](
        envelope(3, "cursor3", "delta", [
          tunnelTarget({
            revision: 3,
            generation: 2,
            operation_id: operationId,
            operation_step: "ready",
          }),
        ])
      )
    })
    await waitFor(() => expect(result.current.stage).toBe("connected"))
    expect(legacyStatus).not.toHaveBeenCalled()
    unmount()
  })

  it("rejects an unconfirmed reconnect before any gateway call", async () => {
    const { client, invoke } = setup([ready])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await expect(result.current.reconnect(false)).rejects.toThrow(
      /explicit confirmation/
    )
    expect(invoke).not.toHaveBeenCalled()
    expect(result.current.stage).toBeNull()
  })

  it("preflights canonical runtime and tunnel with one bound status read and never polls", async () => {
    const { client, invoke } = setup([ready, freshReady])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    const syncs = (
      invoke as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.filter(([operation]) => operation === "runtime.status.sync")
    expect(syncs).toEqual([
      [
        "runtime.status.sync",
        { targets: ["runtime", "service:tunnel"] },
        false,
        "target_one",
        7,
        "run_one",
      ],
    ])
    expect(restartCalls(invoke)).toHaveLength(1)
    for (const [, input] of restartCalls(invoke))
      expect(input).not.toHaveProperty("Name")
  })

  it("does not restart when Go has not allowed the action or the run generation is invalid", async () => {
    for (const preflight of [
      [
        runtimeTarget(),
        tunnelTarget({
          actions: [{ action: "restart", supported: true, allowed: false }],
        }),
      ],
      [runtimeTarget({ generation: 0 }), tunnelTarget()],
      [runtimeTarget({ stale: true }), tunnelTarget()],
      [runtimeTarget(), tunnelTarget({ stale: true })],
    ]) {
      const { client, invoke } = setup([ready], { preflight })
      const { result, unmount } = renderHook(() =>
        useDesktopTunnelReconnect(client, binding, invoke)
      )
      await waitFor(() => expect(result.current.status).not.toBeNull())
      await act(async () => {
        await result.current.reconnect(true)
      })
      expect(result.current.stage).toBe("failed")
      expect(restartCalls(invoke)).toHaveLength(0)
      unmount()
    }
  })

  it("rejects a PID-only acknowledgement and never reports connection", async () => {
    const { client, invoke } = setup([ready, freshReady], {
      restart: async () => ({ ok: true, name: "tunnel", pid: 42 }),
    })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("timed_out")
    expect(result.current.error).toMatch(/receipt does not match/)
    expect(result.current.stage).not.toBe("connected")
  })

  it("rejects a receipt for a different generation or action", async () => {
    for (const mutate of [
      (receipt: ReturnType<typeof receiptFor>) => ({
        ...receipt,
        run_generation: 7,
      }),
      (receipt: ReturnType<typeof receiptFor>) => ({
        ...receipt,
        target_generation: 9,
      }),
      (receipt: ReturnType<typeof receiptFor>) => ({
        ...receipt,
        action: "reconnect",
      }),
    ]) {
      const { client, invoke } = setup([ready, freshReady], {
        restart: async (input) => mutate(receiptFor(input)),
      })
      const { result, unmount } = renderHook(() =>
        useDesktopTunnelReconnect(client, binding, invoke)
      )
      await waitFor(() => expect(result.current.status).not.toBeNull())
      await act(async () => {
        await result.current.reconnect(true)
      })
      expect(result.current.stage).toBe("timed_out")
      unmount()
    }
  })

  it("uses a bounded 500ms → 1.5s reconnect cadence and an idle 2.5s cadence", () => {
    expect(tunnelStatusPollDelay(null, 500, 1_000)).toBe(2_500)
    expect(tunnelStatusPollDelay("requesting", 500, 1_000)).toBe(500)
    expect(tunnelStatusPollDelay("restarting", 500, 10_499)).toBe(500)
    expect(tunnelStatusPollDelay("verifying", 500, 10_500)).toBe(1_500)
    expect(tunnelStatusPollDelay("connected", 500, 1_000)).toBe(2_500)
    expect(tunnelStatusPollDelay("timed_out", 500, 1_000)).toBe(2_500)
  })

  it("polls promptly during reconnect but never overlaps slow status requests", async () => {
    vi.useFakeTimers()
    try {
      let complete!: (result: StatusOverview) => void
      const pending = new Promise<StatusOverview>((resolve) => {
        complete = resolve
      })
      const { client, status, invoke } = setup([ready])
      status.mockResolvedValueOnce({ ...ready, tunnel_ready: false })
      status.mockImplementationOnce(() => pending)
      const { result, unmount } = renderHook(() =>
        useDesktopTunnelReconnect(client, binding, invoke)
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(status).toHaveBeenCalledTimes(1)
      await act(async () => {
        await result.current.reconnect(true)
      })
      expect(result.current.stage).toBe("verifying")
      expect(status).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(status).toHaveBeenCalledTimes(3)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000)
      })
      expect(status).toHaveBeenCalledTimes(3)
      await act(async () => {
        complete(freshReady)
        await Promise.resolve()
      })
      expect(result.current.stage).toBe("connected")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500)
      })
      expect(status).toHaveBeenCalledTimes(4)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("times out verification even when an in-flight status request never returns", async () => {
    vi.useFakeTimers()
    try {
      let finish!: (value: StatusOverview) => void
      const stalled = new Promise<StatusOverview>((resolve) => {
        finish = resolve
      })
      const { client, status, invoke } = setup([ready])
      status.mockImplementationOnce(() => stalled)
      const { result, unmount } = renderHook(() =>
        useDesktopTunnelReconnect(client, binding, invoke)
      )
      await act(async () => {
        await Promise.resolve()
      })
      let reconnectPromise!: Promise<void>
      act(() => {
        reconnectPromise = result.current.reconnect(true)
      })
      await act(async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve()
      })
      expect(result.current.stage).toBe("verifying")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(91_000)
      })
      expect(result.current.stage).toBe("timed_out")
      expect(status).toHaveBeenCalledTimes(2)
      await act(async () => {
        finish({ ...ready, tunnel_ready: false })
        await reconnectPromise
      })
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("restarts only the tunnel and waits for an observed ready poll", async () => {
    const checking = { ...ready, tunnel_ready: false }
    const { client, invoke } = setup([ready, checking, ready])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status?.tunnel_ready).toBe(true))
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(restartCalls(invoke)).toHaveLength(1)
    expect(result.current.stage).toBe("verifying")
    expect(result.current.busy).toBe(true)
    expect(result.current.events.map((event) => event.stage)).toEqual([
      "requesting",
      "started",
      "verifying",
    ])
  })

  it("reports connected only for a ready receipt and a fresh ready post-restart status", async () => {
    const { client, invoke } = setup([ready, freshReady])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("connected")
    expect(result.current.busy).toBe(false)
    expect(result.current.events.at(-1)?.message).toContain("polling is ready")
  })

  it("does not report connected for a degraded receipt even with a fresh ready poll", async () => {
    const { client, invoke } = setup([ready, freshReady], { step: "degraded" })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("verifying")
  })

  it("reports a failed operation receipt without claiming tunnel recovery", async () => {
    const { client, invoke } = setup([ready, freshReady], { step: "failed" })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("failed")
    expect(result.current.error).toMatch(/failed/)
  })

  it("reports a rejected request after preflight as unverified, not a clean failure", async () => {
    const { client, invoke } = setup([ready], {
      restart: async () => {
        throw new Error("restart rejected")
      },
    })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("timed_out")
    expect(result.current.error).toBe("restart rejected")
    expect(result.current.events.map((event) => event.stage)).toEqual([
      "requesting",
      "timed_out",
    ])
  })

  it("does not mistake unchanged prior-generation readiness for a fresh poll", async () => {
    const { client, invoke } = setup([ready, ready])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("verifying")
  })

  it("treats a transport timeout as unknown instead of a definite restart failure", async () => {
    const { client, invoke } = setup([ready], {
      restart: async () => {
        throw new Error("Desktop protocol request timed out")
      },
    })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("timed_out")
    expect(result.current.events.at(-1)?.message).toContain("may still")
  })

  it("surfaces a tunnel failure reported after restart acknowledgement", async () => {
    const failed = {
      ...ready,
      tunnel_running: false,
      tunnel_ready: false,
      tunnel_last_error: "control plane denied connection",
    }
    const { client, invoke } = setup([ready, failed])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(result.current.stage).toBe("failed")
    expect(result.current.error).toContain("control plane denied")
  })

  it("fences a late restart receipt when the runtime target changes", async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const { client, invoke } = setup([ready], { restart: () => pending })
    const { result, rerender } = renderHook(
      ({ selected }) => useDesktopTunnelReconnect(client, selected, invoke),
      { initialProps: { selected: binding } }
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    let oldAttempt!: Promise<void>
    act(() => {
      oldAttempt = result.current.reconnect(true)
    })
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    })
    rerender({
      selected: { targetId: "target_two", generation: 8, runId: "run_two" },
    })
    await act(async () => {
      finish(
        receiptFor({
          target: "service:tunnel",
          action: "restart",
          expected_run_generation: 3,
          expected_target_generation: 1,
          idempotency_key: "restart_x",
          confirm_disruption: true,
        })
      )
      await oldAttempt
    })
    expect(result.current.stage).toBeNull()
    expect(result.current.events).toEqual([])
  })

  it("does not send a second restart while one is in flight", async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const { client, invoke } = setup([ready], { restart: () => pending })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    let first!: Promise<void>
    act(() => {
      first = result.current.reconnect(true)
    })
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    })
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(restartCalls(invoke)).toHaveLength(1)
    await act(async () => {
      finish({ ok: true })
      await first
    })
  })

  it("does not restart when the tunnel is disabled or the binding is missing", async () => {
    const { client, invoke } = setup([{ ...ready, tunnel_enabled: false }])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect(true)
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it("keeps verification pending after its deadline and later recognizes SDK recovery", async () => {
    vi.useFakeTimers()
    try {
      const { client, status, invoke } = setup([
        ready,
        { ...ready, tunnel_ready: false },
      ])
      const { result, unmount } = renderHook(() =>
        useDesktopTunnelReconnect(client, binding, invoke)
      )
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        await result.current.reconnect(true)
      })
      expect(result.current.stage).toBe("verifying")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(93_000)
      })
      expect(result.current.stage).toBe("timed_out")
      status.mockResolvedValue(freshReady)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500)
      })
      expect(result.current.stage).toBe("connected")
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
