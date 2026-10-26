import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import { RuntimeSecurityPanel } from "./runtime-security"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const gateway = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "target",
  generation: 4,
  runId: "run",
}
const auth = {
  mcp_enabled: true,
  mcp_configured: true,
  mcp_legacy_bearer: false,
  cloudflare_enabled: true,
  cloudflare_configured: true,
  cloudflare_legacy_bearer: false,
  unauthenticated_loopback: false,
  cleartext_http: false,
}
describe("Runtime security panel", () => {
  beforeEach(() => {
    gateway.mockReset()
    gateway.mockImplementation(async (_binding, op) => {
      if (op === "auth.status") return auth
      if (op === "notification.status") return { stopped: false, providers: [] }
      if (op === "auth.mcp.disable") return { ...auth, mcp_enabled: false }
      throw new Error("Unexpected operation")
    })
  })
  it("does not call Go operations offline", () => {
    render(<RuntimeSecurityPanel binding={{ ...binding, connected: false }} />)
    expect(
      screen.getByText(/Connect the current Go runtime/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Disable HTTP MCP authentication" })
    ).toBeDisabled()
    expect(gateway).not.toHaveBeenCalled()
  })
  it("reads only safe status on mount and confirms mutation with current binding", async () => {
    const user = userEvent.setup()
    render(<RuntimeSecurityPanel binding={binding} />)
    expect(await screen.findAllByText("Configured")).toHaveLength(2)
    expect(gateway.mock.calls.map((call) => call[1])).toEqual([
      "auth.status",
      "notification.status",
    ])
    await user.click(
      screen.getByRole("button", { name: "Disable HTTP MCP authentication" })
    )
    const dialog = screen.getByRole("alertdialog")
    expect(
      within(dialog).getByText(/may modify MCP access/)
    ).toBeInTheDocument()
    expect(
      gateway.mock.calls.some((call) => call[1] === "auth.mcp.disable")
    ).toBe(false)
    await user.click(within(dialog).getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(gateway).toHaveBeenCalledWith(
        binding,
        "auth.mcp.disable",
        {},
        true
      )
    )
    expect(
      gateway.mock.calls.some((call) => call[1] === "auth.mcp.rotate")
    ).toBe(false)
    expect(screen.getByText("Cloudflare MCP authentication")).toBeInTheDocument()
    expect(screen.getByText(/transports.cloudflare.auth/)).toBeInTheDocument()
  })
})
