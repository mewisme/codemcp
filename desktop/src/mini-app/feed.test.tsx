import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useMiniAppFeed } from "./feed"

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  closed = 0
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  url: string
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>)
  }
  close() {
    this.closed++
  }
}

const options = {
  initData: "signed",
  authenticated: true,
  authError: "",
  telegramActive: true,
  activeFeed: "runtime" as const,
  setTelegramActive: vi.fn(),
}

describe("Mini App live feed lifecycle", () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    vi.stubGlobal("WebSocket", FakeWebSocket)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("applies snapshots, advances heartbeat cursor, ignores old events and resyncs", async () => {
    const { result, unmount } = renderHook(() => useMiniAppFeed(options))
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const socket = FakeWebSocket.instances[0]
    act(() =>
      socket.emit({
        type: "snapshot",
        feed: "runtime",
        latest_sequence: 5,
        payload: { events: [{ sequence: 5, message: "snapshot" }] },
      })
    )
    expect(result.current.runtimeEvents).toHaveLength(1)
    expect(result.current.connection).toBe("live")
    act(() =>
      socket.emit({ type: "heartbeat", feed: "runtime", latest_sequence: 10 })
    )
    expect(result.current.cursorRef.current.runtime).toBe(10)
    act(() =>
      socket.emit({
        type: "event",
        feed: "runtime",
        sequence: 9,
        payload: { sequence: 9, message: "old" },
      })
    )
    expect(result.current.runtimeEvents.map((event) => event.message)).toEqual([
      "snapshot",
    ])
    act(() =>
      socket.emit({
        type: "event",
        feed: "runtime",
        sequence: 11,
        payload: { sequence: 11, message: "new" },
      })
    )
    expect(result.current.runtimeEvents.map((event) => event.message)).toEqual([
      "snapshot",
      "new",
    ])
    act(() => socket.emit({ type: "resync", feed: "runtime" }))
    expect(result.current.connection).toBe("reconnecting")
    expect(result.current.streamError).toMatch(/resyncing/)
    expect(socket.closed).toBeGreaterThan(0)
    unmount()
  })

  it("disposes the previous feed and ignores its delayed messages", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ activeFeed }: { activeFeed: "runtime" | "tools" }) =>
        useMiniAppFeed({ ...options, activeFeed }),
      { initialProps: { activeFeed: "runtime" as "runtime" | "tools" } }
    )
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const previous = FakeWebSocket.instances[0]
    rerender({ activeFeed: "tools" })
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2))
    expect(previous.closed).toBeGreaterThan(0)
    act(() =>
      previous.emit({
        type: "event",
        feed: "runtime",
        sequence: 1,
        payload: { sequence: 1, message: "old" },
      })
    )
    expect(result.current.runtimeEvents).toEqual([])
    unmount()
    expect(FakeWebSocket.instances[1].closed).toBeGreaterThan(0)
  })
})
