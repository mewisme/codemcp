import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { DesktopRootErrorBoundary } from "./root-error-boundary"

let shouldThrow = true

function Probe() {
  if (shouldThrow) throw new Error("module export removed")
  return <p>shell content</p>
}

describe("DesktopRootErrorBoundary", () => {
  afterEach(() => {
    shouldThrow = true
    vi.restoreAllMocks()
  })

  it("replaces a crashed shell with a visible message and recovers on retry", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    render(
      <DesktopRootErrorBoundary>
        <Probe />
      </DesktopRootErrorBoundary>
    )

    expect(screen.getByRole("alert")).toHaveTextContent("module export removed")

    shouldThrow = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getByText("shell content")).toBeTruthy()
  })
})
