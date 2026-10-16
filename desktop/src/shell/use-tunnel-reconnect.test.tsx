import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview } from "@/lib/runtime-domain"
import type { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import { useDesktopTunnelReconnect } from "./use-tunnel-reconnect"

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
