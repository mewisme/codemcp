import { describe, expect, it, vi } from "vitest"
import { setDesktopSurfaceVisible } from "./native"
import { setNativeSurfaceVisibilityInOrder } from "./native-surface-visibility"

vi.mock("./native", () => ({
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
})
