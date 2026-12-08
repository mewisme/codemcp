import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopIntegrationsPage } from "./index"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const mocked = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "t-a",
  runId: "r-a",
  generation: 1,
  connected: true,
}
const status = {
  enabled: true,
  source: "system",
  version: "1.0",
  verified: true,
  managed_installed: false,
  managed_supported: true,
}
function renderPage(active = true) {
  return render(
    <MemoryRouter>
      <DesktopIntegrationsPage binding={{ ...binding, connected: active }} />
    </MemoryRouter>
  )
}

describe("Desktop integrations", () => {
  beforeEach(() => {
    mocked.mockReset()
    mocked.mockImplementation(async (operation) => {
      switch (operation) {
        case "integration.rtk.status":
          return status
        case "integration.codegraph.status":
          return {
            enabled: true,
            resolution: { source: "system", verified: true },
            managed_installed: false,
            managed_supported: true,
          }
        case "integration.typesafe.status":
          return {
            enabled: true,
            api_key_configured: false,
            state: "misconfigured",
            model: "safe-model",
            timeout_ms: 1000,
          }
        case "integration.cf.status":
          return {
            platform: "linux",
            source: "unavailable",
            verified: false,
            managed_installed: false,
            managed_supported: true,
          }
        case "integration.rtk.install":
          return { status, installed: true }
        case "status.overview":
          return {
            semantic_approval_enabled: true,
            semantic_approval_effective: false,
          }
        default:
          return {}
      }
    })
  })

  it("fails closed offline and never launches probes/installations", () => {
    renderPage(false)
    expect(screen.queryByText("Cloudflare Tunnel")).not.toBeInTheDocument()
    expect(screen.getByText(/Connect to a Go runtime/)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Refresh integration" })
    ).toBeDisabled()
    expect(mocked).not.toHaveBeenCalled()
  })

  it("shows separate list/inspector panes, does not imply readiness from enabled config", async () => {
    const user = userEvent.setup()
    renderPage()
    expect((await screen.findAllByText("RTK")).length).toBeGreaterThan(0)
    expect(
      document.querySelectorAll('[data-slot="scroll-area"]').length
    ).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0)
    expect(mocked).not.toHaveBeenCalledWith(
      "integration.rtk.probe",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(screen.getByRole("tab", { name: "Management" }))
    await user.click(screen.getByRole("button", { name: "Run probe" }))
    await waitFor(() =>
      expect(mocked).toHaveBeenCalledWith(
        "integration.rtk.probe",
        {},
        false,
        "t-a",
        1,
        "r-a"
      )
    )
  })

  it("requires confirmation before managed binary installation", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findAllByText("RTK")
    await user.click(screen.getByRole("tab", { name: "Management" }))
    await user.click(screen.getByRole("button", { name: "Install" }))
    const dialog = screen.getByRole("alertdialog")
    expect(within(dialog).getByText(/Go will authorize/)).toBeInTheDocument()
    expect(mocked).not.toHaveBeenCalledWith(
      "integration.rtk.install",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(within(dialog).getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(mocked).toHaveBeenCalledWith(
        "integration.rtk.install",
        {},
        true,
        "t-a",
        1,
        "r-a"
      )
    )
    expect(
      await screen.findByText(/did not verify the managed executable/)
    ).toBeInTheDocument()
  })

  it("labels global resolution as a PATH inspection and never installs", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findAllByText("RTK")
    await user.click(screen.getByRole("tab", { name: "Management" }))
    expect(
      screen.queryByRole("button", { name: /install globally|Resolve global/i })
    ).not.toBeInTheDocument()
    mocked.mockClear()
    await user.click(
      screen.getByRole("button", { name: "Use/inspect PATH executable" })
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() =>
      expect(mocked).toHaveBeenCalledWith(
        "integration.rtk.install.global",
        {},
        false,
        "t-a",
        1,
        "r-a"
      )
    )
    expect(mocked).not.toHaveBeenCalledWith(
      "integration.rtk.install",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("keeps other passive integrations inspect-only", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findAllByText("RTK")
    await user.click(screen.getByRole("button", { name: /Caveman/ }))
    await user.click(screen.getByRole("tab", { name: "Management" }))
    expect(screen.getByText(/no dedicated mutation/i)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Install" })
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: /Semantic diagnostics/ })
    )
    await user.click(screen.getByRole("tab", { name: "Overview" }))
    expect(
      await screen.findByText(/No supported executable management operation/)
    ).toBeInTheDocument()
  })
})
