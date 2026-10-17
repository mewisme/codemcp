import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import { DesktopOpenAIAdminPage } from "./index"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
const gateway = vi.mocked(callIntegration)
const binding = {
  targetId: "target",
  generation: 8,
  runId: "run",
  connected: true,
}
const tunnel = {
  Enabled: true,
  Configured: true,
  Connected: false,
  ID: "tun123",
  RuntimeKeyConfigured: true,
  MCPHTTPEnabled: true,
  Admin: {
    Enabled: true,
    KeyConfigured: true,
    Verified: true,
    Scope: { organization_id: "org", workspace_id: "", tenant_id: "" },
    Access: { Read: true, Manage: true },
  },
}
const browser = {
  enabled: true,
  state: "available",
  running: false,
  graphical: true,
}
const chatgpt = {
  enabled: true,
  state: "ready",
  authenticated: true,
  desktop_host_available: true,
  desktop_profile_ready: true,
  desktop_primary_attached: true,
}
function renderPage(connected = true) {
  return render(
    <MemoryRouter>
      <DesktopOpenAIAdminPage binding={{ ...binding, connected }} />
    </MemoryRouter>
  )
}
describe("Desktop OpenAI administration", () => {
  beforeEach(() => {
    gateway.mockReset()
    gateway.mockImplementation(async (_, operation) => {
      if (operation === "integration.browser.status") return browser
      if (operation === "integration.chatgpt-web.status") return chatgpt
      if (operation === "tunnel.status") return tunnel
      if (operation === "tunnel.list") return []
      if (operation === "integration.browser.doctor") {
        return { checks: [{ id: "usable", ok: true }] }
      }
      return {}
    })
  })

  it("does not make Go calls offline, and never treats native WebView as ready", () => {
    renderPage(false)
    expect(
      screen.getByText(/Connect to the current Go runtime/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Refresh OpenAI administration" })
    ).toBeDisabled()
    expect(gateway).not.toHaveBeenCalled()
    expect(screen.getAllByText(/Unknown/).length).toBeGreaterThan(0)
  })

  it("hydration reads Go statuses only; remote list and live doctor require explicit actions", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText("available")
    await waitFor(() => expect(gateway).toHaveBeenCalledTimes(3))
    expect(gateway.mock.calls.map((call) => call[1])).toEqual([
      "integration.browser.status",
      "integration.chatgpt-web.status",
      "tunnel.status",
    ])
    expect(screen.getAllByText(/Unknown/).length).toBeGreaterThan(0)
    await user.click(
      screen.getByRole("button", { name: /Run explicit browser doctor/ })
    )
    await waitFor(() =>
      expect(gateway).toHaveBeenCalledWith(
        binding,
        "integration.browser.doctor"
      )
    )
    expect(screen.getByText(/usable: Passed/)).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Managed tunnels" }))
    expect(gateway.mock.calls.some((call) => call[1] === "tunnel.list")).toBe(
      false
    )
    await user.click(screen.getByRole("button", { name: "Load remote" }))
    await waitFor(() =>
      expect(gateway).toHaveBeenCalledWith(binding, "tunnel.list")
    )
  })

  it("confirms security-sensitive login/logout and tunnel changes before Go dispatch", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText("available")
    await user.click(screen.getByRole("tab", { name: "ChatGPT Web" }))
    await user.click(screen.getByRole("button", { name: "Logout" }))
    const dialog = screen.getByRole("alertdialog")
    expect(within(dialog).getByText(/Go will authorize/)).toBeInTheDocument()
    expect(gateway).not.toHaveBeenCalledWith(
      binding,
      "integration.chatgpt-web.logout",
      expect.anything(),
      true
    )
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(
      gateway.mock.calls.some(
        (call) => call[1] === "integration.chatgpt-web.logout"
      )
    ).toBe(false)
    await user.click(screen.getByRole("tab", { name: "Local tunnel" }))
    await user.click(screen.getByRole("button", { name: "Disable tunnel" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm",
      })
    )
    await waitFor(() =>
      expect(gateway).toHaveBeenCalledWith(binding, "tunnel.disable", {}, true)
    )
  })

  it("shows list and inspector with independent scroll areas", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText("available")
    await user.click(screen.getByRole("tab", { name: "Managed tunnels" }))
    expect(
      document.querySelectorAll('[data-slot="scroll-area"]').length
    ).toBeGreaterThanOrEqual(2)
  })

  it("does not offer remote list or management with only read access", async () => {
    const user = userEvent.setup()
    gateway.mockImplementation(async (_, operation) => {
      if (operation === "integration.browser.status") return browser
      if (operation === "integration.chatgpt-web.status") return chatgpt
      if (operation === "tunnel.status")
        return {
          ...tunnel,
          Admin: { ...tunnel.Admin, Access: { Read: true, Manage: false } },
        }
      throw new Error("No remote operation should run")
    })
    renderPage()
    await screen.findByText("available")
    await user.click(screen.getByRole("tab", { name: "Managed tunnels" }))
    expect(screen.getByRole("button", { name: "Load remote" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
    expect(gateway.mock.calls.every((call) => call[1] !== "tunnel.list")).toBe(
      true
    )
  })
})
