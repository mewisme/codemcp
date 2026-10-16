import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview } from "@/lib/runtime-domain"
import type { invokeDesktopRuntimeOperation } from "@/native/operator"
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

function setup(
  responses: StatusOverview[] = [ready],
  restart: () => Promise<unknown> = async () => ({
    ok: true,
    name: "tunnel",
    pid: 42,
  })
) {
  const status = vi.fn()
  for (const response of responses) status.mockResolvedValueOnce(response)
  status.mockResolvedValue(responses.at(-1) ?? ready)
  const client = { status } as unknown as RuntimeClient
  const invoke = vi.fn(
    restart
  ) as unknown as typeof invokeDesktopRuntimeOperation
  return { client, status, invoke }
}

describe("useDesktopTunnelReconnect", () => {
  it("uses canonical Go revisions for reconnect verification without a parallel status.overview poll", async () => {
    const run = binding.runId!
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
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      name: "tunnel",
      pid: 42,
    }) as unknown as typeof invokeDesktopRuntimeOperation
    const service: StatusSyncTarget = {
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
    }
    const envelope = (
      revision: number,
      cursor: string,
      mode: "full" | "delta",
      item: StatusSyncTarget
    ): StatusSyncResponse => ({
      schema_version: 1,
      run_id: run,
      revision,
      cursor,
      mode,
      changed: true,
      resync_required: false,
      targets: [item],
      removed: [],
      errors: [],
    })
    const { result, unmount } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke, store)
    )
    await act(async () => {
      pending[0](envelope(1, "cursor1", "full", service))
    })
    await waitFor(() => expect(result.current.status?.tunnel_ready).toBe(true))
    await act(async () => {
      await result.current.reconnect()
    })
    expect(result.current.stage).toBe("verifying")
    expect(legacyStatus).not.toHaveBeenCalled()
    await act(async () => {
      pending[1](
        envelope(2, "cursor2", "delta", {
          ...service,
          revision: 2,
          generation: 2,
        })
      )
    })
    await waitFor(() => expect(result.current.stage).toBe("connected"))
    expect(syncStatus).toHaveBeenCalledTimes(3)
    expect(legacyStatus).not.toHaveBeenCalled()
    unmount()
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
        await result.current.reconnect()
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
        reconnectPromise = result.current.reconnect()
      })
      await act(async () => {
        await Promise.resolve()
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
      await result.current.reconnect()
    })
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "runtime.service.restart",
      { Name: "tunnel" },
      false,
      "target_one",
      7,
      "run_one"
    )
    expect(result.current.stage).toBe("verifying")
    expect(result.current.busy).toBe(true)
    expect(result.current.events.map((event) => event.stage)).toEqual([
      "requesting",
      "started",
      "verifying",
    ])
  })

  it("reports connected only when the fresh post-restart status is ready", async () => {
    const { client, invoke } = setup([ready, freshReady])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect()
    })
    expect(result.current.stage).toBe("connected")
    expect(result.current.busy).toBe(false)
    expect(result.current.events.at(-1)?.message).toContain("polling is ready")
  })

  it("reports a failed request without claiming tunnel recovery", async () => {
    const { client, invoke } = setup([ready], async () => {
      throw new Error("restart rejected")
    })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect()
    })
    expect(result.current.stage).toBe("failed")
    expect(result.current.error).toBe("restart rejected")
    expect(result.current.events.map((event) => event.stage)).toEqual([
      "requesting",
      "failed",
    ])
  })

  it("does not mistake unchanged prior-generation readiness for a fresh poll", async () => {
    const { client, invoke } = setup([ready, ready])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect()
    })
    expect(result.current.stage).toBe("verifying")
  })

  it("treats a transport timeout as unknown instead of a definite restart failure", async () => {
    const { client, invoke } = setup([ready], async () => {
      throw new Error("Desktop protocol request timed out")
    })
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect()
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
      await result.current.reconnect()
    })
    expect(result.current.stage).toBe("failed")
    expect(result.current.error).toContain("control plane denied")
  })

  it("fences a late restart acknowledgement when the runtime target changes", async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const { client, invoke } = setup([ready], () => pending)
    const { result, rerender } = renderHook(
      ({ selected }) => useDesktopTunnelReconnect(client, selected, invoke),
      { initialProps: { selected: binding } }
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    let oldAttempt!: Promise<void>
    act(() => {
      oldAttempt = result.current.reconnect()
    })
    rerender({
      selected: { targetId: "target_two", generation: 8, runId: "run_two" },
    })
    await act(async () => {
      finish({ ok: true, name: "tunnel", pid: 42 })
      await oldAttempt
    })
    expect(result.current.stage).toBeNull()
    expect(result.current.events).toEqual([])
  })

  it("does not restart when the tunnel is disabled or the binding is missing", async () => {
    const { client, invoke } = setup([{ ...ready, tunnel_enabled: false }])
    const { result } = renderHook(() =>
      useDesktopTunnelReconnect(client, binding, invoke)
    )
    await waitFor(() => expect(result.current.status).not.toBeNull())
    await act(async () => {
      await result.current.reconnect()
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
        await result.current.reconnect()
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
