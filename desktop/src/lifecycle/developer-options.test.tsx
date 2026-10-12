import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { downloadDiagnostics } from "../diagnostics/export"
import { DesktopDeveloperSettings } from "./developer-options"

vi.mock("../diagnostics/export", () => ({
  downloadDiagnostics: vi.fn(),
}))

describe("Desktop shared diagnostics export", () => {
  it("exposes a real export action only within Developer options", async () => {
    const disable = vi.fn()
    render(<DesktopDeveloperSettings onDisable={disable} />)
    expect(
      screen.getByText(/two-minute in-memory history/i)
    ).toBeInTheDocument()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Export Diagnostics/i }))
    expect(downloadDiagnostics).toHaveBeenCalledTimes(1)
    expect(disable).not.toHaveBeenCalled()
  })
})
