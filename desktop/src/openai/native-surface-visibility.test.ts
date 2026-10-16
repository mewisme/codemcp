import { describe, expect, it, vi } from "vitest"

import { setDesktopSurfaceVisible } from "../native"
import { setNativeSurfaceVisibilityInOrder } from "./native-surface-visibility"

vi.mock("../native", () => ({
  setDesktopSurfaceVisible: vi.fn().mockResolvedValue(undefined),
}))

describe("native WebView visibility ordering", () => {
  it("does not let an old hide override a newer show of the same primary surface", async () => {
    const surfaceId = "surface_visibility_race"
    const calls: boolean[] = []
    let releaseHide!: () => void
    vi.mocked(setDesktopSurfaceVisible).mockImplementation(
      async (_id, visible) => {
        calls.push(visible)
        if (!visible) {
          await new Promise<void>((resolve) => {
            releaseHide = resolve
          })
        }
      }
    )

    const oldCleanup = setNativeSurfaceVisibilityInOrder(surfaceId, false)
    await vi.waitFor(() => expect(calls).toEqual([false]))
    const newRegion = setNativeSurfaceVisibilityInOrder(surfaceId, true)
    expect(calls).toEqual([false])
    releaseHide()
    await Promise.all([oldCleanup, newRegion])
    expect(calls).toEqual([false, true])
    expect(setDesktopSurfaceVisible).toHaveBeenNthCalledWith(2, surfaceId, true)
  })

  it("continues processing later visibility requests after one native failure", async () => {
    const surfaceId = "surface_failed_hide"
    vi.mocked(setDesktopSurfaceVisible)
      .mockRejectedValueOnce(new Error("detached"))
      .mockResolvedValue(undefined)
    const oldCleanup = setNativeSurfaceVisibilityInOrder(surfaceId, false)
    const newRegion = setNativeSurfaceVisibilityInOrder(surfaceId, true)
    await expect(oldCleanup).rejects.toThrow("detached")
    await expect(newRegion).resolves.toBeUndefined()
    expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(surfaceId, true)
  })

  it("does not serialize unrelated primary and child surfaces against each other", async () => {
    const primary = "surface_independent_primary"
    const child = "surface_independent_child"
    let resolvePrimary!: () => void
    const calls: string[] = []
    vi.mocked(setDesktopSurfaceVisible).mockImplementation(async (id) => {
      calls.push(id)
      if (id === primary) {
        await new Promise<void>((resolve) => {
          resolvePrimary = resolve
        })
      }
    })

    const pendingPrimary = setNativeSurfaceVisibilityInOrder(primary, true)
    await vi.waitFor(() => expect(calls).toContain(primary))
    const childChange = setNativeSurfaceVisibilityInOrder(child, false)
    await expect(childChange).resolves.toBeUndefined()
    expect(calls).toEqual([primary, child])
    resolvePrimary()
    await pendingPrimary
  })

  it("parks the previous managed agent before showing the selected managed agent", async () => {
    const calls: string[] = []
    let releaseOld!: () => void
    vi.mocked(setDesktopSurfaceVisible).mockImplementation(async (id, visible) => {
      calls.push(`${id}:${visible}`)
      if (id === "old-agent" && !visible) {
        await new Promise<void>((resolve) => {
          releaseOld = resolve
        })
      }
    })

    const oldCleanup = setNativeSurfaceVisibilityInOrder("old-agent", false, "child")
    await vi.waitFor(() => expect(calls).toEqual(["old-agent:false"]))
    const nextShow = setNativeSurfaceVisibilityInOrder("selected-agent", true, "child")
    expect(calls).toEqual(["old-agent:false"])
    releaseOld()
    await Promise.all([oldCleanup, nextShow])
    expect(calls).toEqual(["old-agent:false", "selected-agent:true"])
  })

  it("can show the selected agent after an earlier managed-agent park fails", async () => {
    vi.mocked(setDesktopSurfaceVisible)
      .mockRejectedValueOnce(new Error("native controller lost"))
      .mockResolvedValue(undefined)
    const oldCleanup = setNativeSurfaceVisibilityInOrder("old-agent-failed", false, "child")
    const nextShow = setNativeSurfaceVisibilityInOrder("selected-agent-after-failure", true, "child")
    await expect(oldCleanup).rejects.toThrow("native controller lost")
    await expect(nextShow).resolves.toBeUndefined()
    expect(setDesktopSurfaceVisible).toHaveBeenLastCalledWith("selected-agent-after-failure", true)
  })

  it("preserves the final visibility intent across multiple queued transitions", async () => {
    const id = "surface_rapid_resize"
    const calls: boolean[] = []
    let resolveFirst!: () => void
    vi.mocked(setDesktopSurfaceVisible).mockImplementation(
      async (_surfaceId, visible) => {
        calls.push(visible)
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve
          })
        }
      }
    )
    const operations = [
      setNativeSurfaceVisibilityInOrder(id, false),
      setNativeSurfaceVisibilityInOrder(id, true),
      setNativeSurfaceVisibilityInOrder(id, false),
      setNativeSurfaceVisibilityInOrder(id, true),
    ]
    await vi.waitFor(() => expect(calls).toEqual([false]))
    resolveFirst()
    await Promise.all(operations)
    expect(calls).toEqual([false, true, false, true])
    expect(setDesktopSurfaceVisible).toHaveBeenLastCalledWith(id, true)
  })
  it("never lets an in-flight show override cleanup hiding the same WebView", async () => {
    const surface = "show_then_cleanup"
    const seen: boolean[] = []
    let resolveShow!: () => void
    vi.mocked(setDesktopSurfaceVisible).mockImplementation(
      async (_id, visible) => {
        seen.push(visible)
        if (visible) {
          await new Promise<void>((resolve) => {
            resolveShow = resolve
          })
        }
      }
    )
    const pendingShow = setNativeSurfaceVisibilityInOrder(surface, true)
    await vi.waitFor(() => expect(seen).toEqual([true]))
    const cleanupHide = setNativeSurfaceVisibilityInOrder(surface, false)
    expect(seen).toEqual([true])
    resolveShow()
    await Promise.all([pendingShow, cleanupHide])
    expect(seen).toEqual([true, false])
    expect(setDesktopSurfaceVisible).toHaveBeenLastCalledWith(surface, false)
  })
})
