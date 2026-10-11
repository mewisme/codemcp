import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  desktopTrayAvailable,
  hideDesktop,
  launcherStartupEnabled,
  quitDesktop,
  setLauncherStartup,
} from "../native"
import { DesktopLauncherSettings } from "./settings"
import { Toaster } from "@/components/ui/sonner"

// DesktopNativeConfirmation is native-first in the shell. These settings
// tests exercise the ordinary shadcn fallback when no native host is present.
vi.mock("../native-overlay-provider", () => ({
  useNativeOverlaySurface: () => false,
  useNativeOverlayFallback: () => true,
}))

vi.mock("../native", () => ({
  desktopTrayAvailable: vi.fn(),
  launcherStartupEnabled: vi.fn(),
  setLauncherStartup: vi.fn(),
  hideDesktop: vi.fn(),
  quitDesktop: vi.fn(),
}))

describe("Desktop launcher preferences and lifecycle", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    )
    vi.resetAllMocks()
    vi.mocked(launcherStartupEnabled).mockResolvedValue(false)
    vi.mocked(desktopTrayAvailable).mockResolvedValue(true)
    vi.mocked(hideDesktop).mockResolvedValue(undefined)
    vi.mocked(setLauncherStartup).mockResolvedValue(true)
  })
  afterEach(() => vi.unstubAllGlobals())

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

  it("disables OS startup through the reversible launcher-only preference", async () => {
    vi.mocked(launcherStartupEnabled).mockResolvedValue(true)
    vi.mocked(setLauncherStartup).mockResolvedValue(false)
    const user = userEvent.setup()
    render(<DesktopLauncherSettings />)
    const toggle = await screen.findByRole("switch", {
      name: "Launch Desktop at sign-in",
    })
    await waitFor(() => expect(toggle).toBeChecked())
    await user.click(toggle)
    await waitFor(() =>
      expect(setLauncherStartup).toHaveBeenCalledExactlyOnceWith(false)
    )
    expect(toggle).not.toBeChecked()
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
    render(
      <>
        <DesktopLauncherSettings />
        <Toaster />
      </>
    )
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

  it("prevents hiding the only window when the host has no tray", async () => {
    vi.mocked(desktopTrayAvailable).mockResolvedValue(false)
    render(<DesktopLauncherSettings />)
    expect(
      await screen.findByText(/System tray is unavailable/)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Hide to tray" })).toBeDisabled()
    expect(hideDesktop).not.toHaveBeenCalled()
  })
})
