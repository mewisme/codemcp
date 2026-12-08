import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { rotateMcpToken } from "@/native/protected"
import { callIntegration } from "@/operator/integrations/model"

import { RuntimeSecurityPanel } from "./runtime-security"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
vi.mock("@/native/protected", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/native/protected")>()),
  rotateMcpToken: vi.fn(),
}))
const rotate = vi.mocked(rotateMcpToken)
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

describe("Runtime security token rotation", () => {
  beforeEach(() => {
    rotate.mockReset()
    gateway.mockReset()
    gateway.mockImplementation(async (_binding, op) => {
      if (op === "auth.status") return auth
      if (op === "notification.status") return { stopped: false, providers: [] }
      throw new Error("Unexpected operation")
    })
  })
  it("rotates only after confirmation through the protected native entry and never shows a token", async () => {
    rotate.mockResolvedValue({
      rotated: true,
      token_delivered: true,
      status: { mcp_enabled: true },
    })
    const user = userEvent.setup()
    render(<RuntimeSecurityPanel binding={binding} />)
    await screen.findAllByText("Configured")
    await user.click(
      screen.getByRole("button", { name: "Rotate and copy new MCP token" })
    )
    expect(rotate).not.toHaveBeenCalled()
    const dialog = screen.getByRole("alertdialog")
    expect(within(dialog).getByText(/system clipboard/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(rotate).toHaveBeenCalledWith(
        { targetId: "target", generation: 4, runId: "run" },
        true
      )
    )
    expect(await screen.findByText(/copied to the system clipboard/)).toBeInTheDocument()
    expect(gateway.mock.calls.some((call) => call[1] === "auth.mcp.rotate")).toBe(false)
  })
  it("reports a failed clipboard once and points at the reveal command without rotating again", async () => {
    rotate.mockResolvedValue({
      rotated: true,
      token_delivered: false,
      status: null,
      delivery_error: "clipboard_unavailable",
    })
    const user = userEvent.setup()
    render(<RuntimeSecurityPanel binding={binding} />)
    await screen.findAllByText("Configured")
    await user.click(
      screen.getByRole("button", { name: "Rotate and copy new MCP token" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm" })
    )
    expect(
      await screen.findByText(/MCP token rotated, but it was not copied.*Desktop did not rotate it again/)
    ).toBeInTheDocument()
    expect(rotate).toHaveBeenCalledTimes(1)
  })
  it("keeps rotation disabled offline", () => {
    render(<RuntimeSecurityPanel binding={{ ...binding, connected: false }} />)
    expect(
      screen.getByRole("button", { name: "Rotate and copy new MCP token" })
    ).toBeDisabled()
  })
})
