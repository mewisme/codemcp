import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useNativeSurfaceResize } from "./use-native-resize"

const baseline = {
  primaryId: "primary_live",
  activeChildId: "child_live",
  connected: true,
  obscured: false,
}

describe("native surface resize settling", () => {
  const frames: FrameRequestCallback[] = []

  beforeEach(() => {
    frames.length = 0
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function completeFrame() {
    const callback = frames.shift()
    expect(callback).toBeDefined()
    act(() => callback?.(0))
  }

  it("waits for both primary and child native acknowledgements", () => {
    const { result, unmount } = renderHook(() =>
      useNativeSurfaceResize(baseline)
    )
    act(() => result.current.beginResize())
    expect(result.current.resizePhase).toBe("dragging")
    act(() => result.current.endResize())
    completeFrame()
    expect(result.current.resizePhase).toBe("settling")

    act(() => result.current.nativeSurfaceReady("primary_live"))
    expect(result.current.resizePhase).toBe("settling")
    act(() => result.current.nativeSurfaceReady("child_live"))
    expect(result.current.resizePhase).toBe("idle")
    unmount()
  })

  it("does not wait for hidden or missing native surfaces", () => {
    const { result, unmount } = renderHook(() =>
      useNativeSurfaceResize({
        ...baseline,
        activeChildId: undefined,
      })
    )
    act(() => result.current.beginResize())
    act(() => result.current.endResize())
    completeFrame()
    act(() => result.current.nativeSurfaceReady("primary_live"))
    expect(result.current.resizePhase).toBe("idle")
    unmount()
  })

  it("finishes immediately if the route is obscured or runtime disconnects", () => {
    const { result, rerender, unmount } = renderHook(
      (props) => useNativeSurfaceResize(props),
      { initialProps: { ...baseline } }
    )
    act(() => result.current.beginResize())
    act(() => result.current.endResize())
    completeFrame()
    rerender({ ...baseline, connected: false })
    expect(result.current.resizePhase).toBe("idle")
    act(() => result.current.nativeSurfaceReady("primary_live"))
    expect(result.current.resizePhase).toBe("idle")
    unmount()
  })

  it("aborts settling if both native acknowledgements do not arrive", () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() =>
      useNativeSurfaceResize(baseline)
    )
    act(() => result.current.beginResize())
    act(() => result.current.endResize())
    completeFrame()
    expect(result.current.resizePhase).toBe("settling")
    act(() => vi.advanceTimersByTime(2000))
    expect(result.current.resizePhase).toBe("idle")
    unmount()
  })
})
