import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Toaster } from "@/components/ui/sonner"

import {
  type DesktopNotificationPreferences,
  readDesktopNotificationPreferences,
  setDesktopNotificationPreferences,
} from "../native"
import { DesktopNotificationSettings } from "./notification-settings"

vi.mock("../native", () => ({
  readDesktopNotificationPreferences: vi.fn(),
  setDesktopNotificationPreferences: vi.fn(),
}))

const defaults: DesktopNotificationPreferences = {
  enabled: true,
  approval: true,
  completion: true,
  background: false,
  suppress_when_focused: true,
}

describe("Desktop-native notification preferences", () => {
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
    vi.mocked(readDesktopNotificationPreferences).mockResolvedValue({
      ...defaults,
    })
    vi.mocked(setDesktopNotificationPreferences).mockImplementation(
      async (next) => next
    )
  })

  afterEach(() => vi.unstubAllGlobals())

  it("loads launcher-local defaults and keeps runtime channels separate", async () => {
    render(<DesktopNotificationSettings />)
    expect(
      await screen.findByRole("switch", {
        name: "Enable Desktop system notifications",
      })
    ).toBeChecked()
    expect(
      screen.getByRole("switch", { name: "Approval requests" })
    ).toBeChecked()
    expect(
      screen.getByRole("switch", { name: "Agent completions" })
    ).toBeChecked()
    expect(
      screen.getByRole("switch", { name: "Background jobs" })
    ).not.toBeChecked()
    expect(
      screen.getByRole("switch", {
        name: "Suppress OS notifications while Desktop is focused",
      })
    ).toBeChecked()
    expect(
      screen.getByText(/Shell and Telegram channels are managed separately/)
    ).toBeInTheDocument()
  })

  it("persists individual categories without modifying other client settings", async () => {
    const user = userEvent.setup()
    render(<DesktopNotificationSettings />)
    const completion = await screen.findByRole("switch", {
      name: "Agent completions",
    })
    await waitFor(() => expect(completion).not.toBeDisabled())
    await user.click(completion)
    await waitFor(() =>
      expect(setDesktopNotificationPreferences).toHaveBeenCalledWith({
        ...defaults,
        completion: false,
      })
    )
    expect(completion).not.toBeChecked()
  })

  it("disables event controls while the master toggle is off without erasing their values", async () => {
    const user = userEvent.setup()
    render(<DesktopNotificationSettings />)
    const master = await screen.findByRole("switch", {
      name: "Enable Desktop system notifications",
    })
    await waitFor(() => expect(master).not.toBeDisabled())
    await user.click(master)
    await waitFor(() =>
      expect(setDesktopNotificationPreferences).toHaveBeenCalledWith({
        ...defaults,
        enabled: false,
      })
    )
    expect(
      screen.getByRole("switch", { name: "Agent completions" })
    ).toBeChecked()
    expect(
      screen.getByRole("switch", { name: "Agent completions" })
    ).toBeDisabled()
    expect(
      screen.getByRole("switch", {
        name: "Suppress OS notifications while Desktop is focused",
      })
    ).toBeDisabled()
  })

  it("retains the previously confirmed state if saving fails", async () => {
    const user = userEvent.setup()
    vi.mocked(setDesktopNotificationPreferences).mockRejectedValue(
      new Error("Native preference storage failed")
    )
    render(
      <>
        <DesktopNotificationSettings />
        <Toaster />
      </>
    )
    const completion = await screen.findByRole("switch", {
      name: "Agent completions",
    })
    await waitFor(() => expect(completion).not.toBeDisabled())
    await user.click(completion)
    expect(
      await screen.findByText("Native preference storage failed")
    ).toBeInTheDocument()
    expect(completion).toBeChecked()
  })

  it("shows retry for unavailable native launcher settings instead of using localStorage", async () => {
    const user = userEvent.setup()
    vi.mocked(readDesktopNotificationPreferences)
      .mockRejectedValueOnce(new Error("native bridge unavailable"))
      .mockResolvedValueOnce({ ...defaults })
    render(<DesktopNotificationSettings />)
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "native bridge unavailable"
    )
    expect(
      screen.getByRole("switch", {
        name: "Enable Desktop system notifications",
      })
    ).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(
        screen.getByRole("switch", {
          name: "Enable Desktop system notifications",
        })
      ).not.toBeDisabled()
    )
    expect(readDesktopNotificationPreferences).toHaveBeenCalledTimes(2)
  })
})
