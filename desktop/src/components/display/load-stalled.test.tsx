import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { DataHealthProvider } from "@/shell/data-health"
import { DesktopRuntimeStatusBarItem } from "@/shell/statusbar"

import { LOAD_STALL_MS, StallGuard } from "./load-stalled"

afterEach(() => vi.useRealTimers())

describe("StallGuard", () => {
  it("swaps a stuck placeholder for retry and flags the status bar as delayed", async () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    render(
      <DataHealthProvider>
        <DesktopRuntimeStatusBarItem phase="connected" />
        <StallGuard onRetry={onRetry}>
          <p>placeholder</p>
        </StallGuard>
      </DataHealthProvider>
    )
    expect(screen.getByText("Runtime Connected")).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(LOAD_STALL_MS)
    })
    expect(screen.queryByText("placeholder")).toBeNull()
    expect(
      screen.getByText(/Runtime Connected · data delayed/)
    ).toBeInTheDocument()
    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click()
    })
    expect(onRetry).toHaveBeenCalledOnce()
    expect(screen.getByText("placeholder")).toBeInTheDocument()
    expect(screen.getByText("Runtime Connected")).toBeInTheDocument()
  })
})
