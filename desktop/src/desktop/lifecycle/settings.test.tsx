import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  hideDesktop,
  launcherStartupEnabled,
  quitDesktop,
  setLauncherStartup,
} from "../native"
import { DesktopLauncherSettings } from "./settings"

vi.mock("../native", () => ({
  launcherStartupEnabled: vi.fn(),
  setLauncherStartup: vi.fn(),
  hideDesktop: vi.fn(),
  quitDesktop: vi.fn(),
}))

describe("Desktop launcher preferences and lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(launcherStartupEnabled).mockResolvedValue(false)
    vi.mocked(setLauncherStartup).mockResolvedValue(true)
  })

  it("enables OS startup without calling Go runtime operations", async () => {
    const user = userEvent.setup()
    render(<DesktopLauncherSettings />)
    const toggle = await screen.findByRole("switch", {
      name: "Launch Desktop at sign-in",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    await user.click(toggle)
    await waitFor(() => expect(setLauncherStartup).toHaveBeenCalledWith(true))
    expect(toggle).toBeChecked()
  })

  it("separates hide, explicit quit, and Go runtime shutdown", async () => {
    const user = userEvent.setup()
    render(<DesktopLauncherSettings />)
    await user.click(screen.getByRole("button", { name: "Hide to tray" }))
    expect(hideDesktop).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole("button", { name: "Quit Desktop" }))
    expect(quitDesktop).not.toHaveBeenCalled()
    expect(
      screen.getByText(/managed Go runtime and agents will continue running/)
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Quit Desktop only" }))
    expect(quitDesktop).toHaveBeenCalledTimes(1)
  })

  it("keeps persisted startup preference unchanged after OS registration error", async () => {
    vi.mocked(setLauncherStartup).mockRejectedValue(
      new Error("Startup registration failed")
    )
    const user = userEvent.setup()
    render(<DesktopLauncherSettings />)
    const toggle = await screen.findByRole("switch", {
      name: "Launch Desktop at sign-in",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    await user.click(toggle)
    expect(
      await screen.findByText("Startup registration failed")
    ).toBeInTheDocument()
    expect(toggle).not.toBeChecked()
  })
})
