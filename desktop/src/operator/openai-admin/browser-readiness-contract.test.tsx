import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import { DesktopOpenAIAdminPage } from "./index"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

const gateway = vi.mocked(callIntegration)
const binding = {
  targetId: "target-browser",
  generation: 4,
  runId: "run-browser",
  connected: true,
}
const browserStatus = {
  enabled: true,
  state: "unavailable",
  running: false,
  graphical: false,
  family: "",
  transport: "",
  reason: "/private/browser/profile",
}

function renderPage(connected: boolean) {
  return render(
    <MemoryRouter>
      <DesktopOpenAIAdminPage binding={{ ...binding, connected }} />
    </MemoryRouter>
  )
}

describe("OpenAI Admin browser readiness", () => {
  beforeEach(() => {
    gateway.mockReset()
    gateway.mockImplementation(async (_, operation) => {
      if (operation === "integration.browser.status") return browserStatus
      if (operation === "integration.chatgpt-web.status") {
        return {
          enabled: true,
          state: "browser_unavailable",
          authenticated: false,
          desktop_host_available: false,
        }
      }
      if (operation === "tunnel.status") {
        return {
          Enabled: false,
          Configured: false,
          Connected: false,
          Admin: {
            Enabled: false,
            KeyConfigured: false,
            Verified: false,
            Scope: {},
            Access: {},
          },
        }
      }
      if (operation === "integration.browser.doctor") {
        return {
          status: browserStatus,
          checks: [
            { id: "enabled", ok: true, message: "configured" },
            { id: "usable", ok: false, message: "/private/browser/profile" },
            { id: "graphical", ok: false, message: "not graphical" },
          ],
        }
      }
      throw new Error(`unexpected operation ${operation}`)
    })
  })

  it("does not query offline runtime or imply browser readiness", () => {
    renderPage(false)
    expect(gateway).not.toHaveBeenCalled()
    expect(
      screen.getByRole("button", { name: "Run explicit browser doctor" })
    ).toBeDisabled()
    expect(screen.getAllByText(/Unknown/).length).toBeGreaterThan(0)
  })

  it("reads passive Go browser state and triggers doctor only on an explicit click", async () => {
    const user = userEvent.setup()
    renderPage(true)
    await screen.findByText("unavailable")
    await waitFor(() => expect(gateway).toHaveBeenCalledTimes(3))
    expect(gateway.mock.calls.map((call) => call[1])).toEqual([
      "integration.browser.status",
      "integration.chatgpt-web.status",
      "tunnel.status",
    ])
    expect(screen.getAllByText("No").length).toBeGreaterThan(0)
    expect(screen.queryByText(/private\/browser\/profile/)).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Run explicit browser doctor" })
    )
    await waitFor(() =>
      expect(gateway).toHaveBeenCalledWith(binding, "integration.browser.doctor")
    )
    await waitFor(() =>
      expect(screen.getByText(/usable: Needs attention/)).toBeInTheDocument()
    )
    expect(screen.queryByText(/private\/browser\/profile/)).not.toBeInTheDocument()
  })
})
