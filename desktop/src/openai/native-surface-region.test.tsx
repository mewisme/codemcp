import { act, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  reconcileDesktopSurfaceBounds,
  setDesktopSurfaceBounds,
} from "../native"
import { NativeSurfaceRegion } from "./native-surface-region"
import { setNativeSurfaceVisibilityInOrder } from "./native-surface-visibility"

vi.mock("../native", () => ({
  setDesktopSurfaceBounds: vi.fn().mockResolvedValue(undefined),
  reconcileDesktopSurfaceBounds: vi.fn().mockResolvedValue(false),
  readDesktopSurfaceGeometry: vi.fn().mockResolvedValue(null),
}))
vi.mock("./native-surface-visibility", () => ({
  setNativeSurfaceVisibilityInOrder: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./surface-diagnostics", () => ({
  recordSurfaceGeometry: vi.fn(),
}))

describe("native surface bounds and visibility queue", () => {
  let x = 120
  let width = 600

  beforeEach(() => {
    x = 120
    width = 600
    vi.mocked(setDesktopSurfaceBounds).mockReset().mockResolvedValue(undefined)
    vi.mocked(reconcileDesktopSurfaceBounds)
      .mockReset()
      .mockResolvedValue(false)
    vi.mocked(setNativeSurfaceVisibilityInOrder)
      .mockReset()
      .mockResolvedValue(undefined)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x,
          y: 180,
          top: 180,
          left: x,
          bottom: 660,
          right: x + width,
          width,
          height: 480,
        }) as DOMRect
    )
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("reconciles a visible managed agent's native bounds after layout changes", async () => {
    const { unmount } = render(
      <NativeSurfaceRegion
        surfaceId="managed_resized"
        active
        obscured={false}
        label="Managed agent surface"
      />
    )
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "managed_resized",
        true,
        "child"
      )
    )
    width = 500
    await waitFor(
      () =>
        expect(reconcileDesktopSurfaceBounds).toHaveBeenCalledWith(
          "managed_resized",
          { x: 120, y: 180, width: 500, height: 480 }
        ),
      { timeout: 3600 }
    )
    unmount()
  })

  it("coalesces in-flight bounds updates before showing the native WebView", async () => {
    let releaseFirst!: () => void
    vi.mocked(setDesktopSurfaceBounds).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
    )
    const ready = vi.fn()
    const { unmount } = render(
      <NativeSurfaceRegion
        surfaceId="primary_live"
        active
        obscured={false}
        label="Primary ChatGPT surface"
        keepVisible
        onNativeReady={ready}
      />
    )
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(1)
    )
    act(() => {
      x = 145
      width = 580
      window.dispatchEvent(new Event("resize"))
      x = 165
      width = 550
      window.dispatchEvent(new Event("resize"))
    })
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(1)
    act(() => releaseFirst())
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenNthCalledWith(
        2,
        "primary_live",
        {
          x: 165,
          y: 180,
          width: 550,
          height: 480,
        }
      )
    )
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "primary_live",
        true,
        "primary"
      )
    )
    expect(ready).toHaveBeenCalledWith("primary_live")
    unmount()
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "primary_live",
        false,
        "primary"
      )
    )
  })

  it("parks a region when obscured without destroying the native session", async () => {
    const props = {
      surfaceId: "child_live",
      active: true,
      obscured: false,
      label: "Managed agent surface",
    }
    const { rerender, unmount } = render(<NativeSurfaceRegion {...props} />)
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "child_live",
        true,
        "child"
      )
    )
    rerender(<NativeSurfaceRegion {...props} obscured />)
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "child_live",
        false,
        "child"
      )
    )
    expect(setDesktopSurfaceBounds).toHaveBeenCalled()
    unmount()
  })
  it("retries a failed bounds IPC after its cooldown without reloading the surface", async () => {
    let time = 10_000
    vi.spyOn(Date, "now").mockImplementation(() => time)
    vi.mocked(setDesktopSurfaceBounds)
      .mockRejectedValueOnce(new Error("WebView host temporarily unavailable"))
      .mockResolvedValue(undefined)
    const { unmount } = render(
      <NativeSurfaceRegion
        surfaceId="recovering_primary"
        active
        obscured={false}
        label="Recovering primary"
        keepVisible
      />
    )
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(1)
    )
    act(() => window.dispatchEvent(new Event("resize")))
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(1)
    time += 1_010
    act(() => window.dispatchEvent(new Event("resize")))
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(2)
    )
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "recovering_primary",
        true,
        "primary"
      )
    )
    unmount()
  })

  it("cannot show a stale surface after an in-flight bounds IPC finishes on unmount", async () => {
    let releaseBounds!: () => void
    vi.mocked(setDesktopSurfaceBounds).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseBounds = resolve
        })
    )
    const { unmount } = render(
      <NativeSurfaceRegion
        surfaceId="stale_child"
        active
        obscured={false}
        label="Stale child"
      />
    )
    await waitFor(() => expect(setDesktopSurfaceBounds).toHaveBeenCalledOnce())
    unmount()
    await act(async () => releaseBounds())
    expect(setNativeSurfaceVisibilityInOrder).not.toHaveBeenCalledWith(
      "stale_child",
      true,
      "child"
    )
    expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
      "stale_child",
      false,
      "child"
    )
  })
  it("parks immediately if the region leaves the viewport during a pending show ACK", async () => {
    let acknowledgeShow!: () => void
    vi.mocked(setNativeSurfaceVisibilityInOrder).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          acknowledgeShow = resolve
        })
    )
    const ready = vi.fn()
    const { unmount } = render(
      <NativeSurfaceRegion
        surfaceId="visibility_race_child"
        active
        obscured={false}
        label="Live child"
        onNativeReady={ready}
      />
    )
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "visibility_race_child",
        true,
        "child"
      )
    )
    act(() => {
      x = -1_000
      window.dispatchEvent(new Event("resize"))
    })
    await act(async () => acknowledgeShow())
    await waitFor(() =>
      expect(setNativeSurfaceVisibilityInOrder).toHaveBeenCalledWith(
        "visibility_race_child",
        false,
        "child"
      )
    )
    expect(ready).not.toHaveBeenCalled()
    unmount()
  })
})
