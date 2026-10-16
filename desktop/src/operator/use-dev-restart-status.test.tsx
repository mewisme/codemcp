import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { useDesktopDevRestartStatus } from "./use-dev-restart-status"

describe("Developer Mode native lifecycle status authority", () => {
  it("does not fetch development logs while disabled and discards in-flight reads after disable", async () => {
    let complete!: (status: { phase: "building_runtime"; logs: string[] }) => void
    const read = vi.fn(() => new Promise<{ phase: "building_runtime"; logs: string[] }>((resolve) => {
      complete = resolve
    }))
    const { result, rerender } = renderHook(
      ({ enabled }) => useDesktopDevRestartStatus(read, enabled),
      { initialProps: { enabled: false } }
    )
    await act(async () => { await Promise.resolve() })
    expect(read).not.toHaveBeenCalled()
    expect(result.current.status.phase).toBe("idle")
    rerender({ enabled: true })
    await waitFor(() => expect(read).toHaveBeenCalledOnce())
    rerender({ enabled: false })
    await act(async () => {
      complete({ phase: "building_runtime", logs: ["private source path"] })
      await Promise.resolve()
    })
    expect(result.current.status.phase).toBe("idle")
    expect(JSON.stringify(result.current.status)).not.toContain("private")
  })
})
