import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopUpstreamPage } from "./index"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const invoke = vi.mocked(invokeDesktopRuntimeOperation)

const binding = {
  targetId: "target-local",
  runId: "run-local",
  generation: 7,
  connected: true,
}

const server = {
  id: "offline-mcp",
  name: "Offline MCP",
  transport: "http",
  enabled: false,
  url: "https://person:SECRET@example.invalid/mcp?token=SECRET",
  auth: { type: "oauth" },
  expose: "none",
}

const health = {
  id: server.id,
  name: server.name,
  transport: server.transport,
  enabled: false,
  auth: "oauth",
  health: "disabled",
  connected: false,
  tool_count: 0,
  expose: "none",
  proxied_tools: [],
}

const unconfigured = {
  server_id: server.id,
  configured: false,
  expired: false,
  has_refresh_token: false,
}

describe("offline Go-owned MCP inspection panes", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockImplementation(async (operation) => {
      switch (operation) {
        case "upstream.server.list":
          return [server]
        case "upstream.server.status":
          return health
        case "upstream.server.auth.status":
          return unconfigured
        case "upstream.server.tools":
          throw new Error("upstream server disabled")
        case "upstream.server.auth.login":
          throw new Error("upstream OAuth flow is unavailable")
        default:
          throw new Error("unexpected Desktop operation " + operation)
      }
    })
  })

  it("presents disabled status without implying Live and never discovers tools automatically", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    expect((await screen.findAllByText("Offline MCP")).length).toBeGreaterThan(
      0
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "upstream.server.status",
        { id: server.id, refresh: false },
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    )
    expect(screen.getAllByText("disabled").length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain("SECRET")
    expect(document.body.textContent).not.toContain("connected")
    expect(invoke).not.toHaveBeenCalledWith(
      "upstream.server.tools",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(screen.getByRole("tab", { name: "Tools" }))
    expect(screen.getByText(/Select Discover tools/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Discover tools" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "upstream.server.tools",
        { id: server.id, refresh: true },
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    )
    expect(
      await screen.findByText(/upstream server disabled/)
    ).toBeInTheDocument()
    expect(screen.queryByText(/Go returned no tools/)).not.toBeInTheDocument()
  })

  it("exposes a first-class OAuth state without starting a browser or fabricating an authorization", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline MCP")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    expect(await screen.findByText("Not authorized")).toBeInTheDocument()
    expect(screen.queryByLabelText(/Authorization URL/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Begin OAuth/ }))
    expect(
      await screen.findByText(/upstream OAuth flow is unavailable/)
    ).toBeInTheDocument()
    expect(screen.queryByLabelText("Full callback URL")).not.toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith(
      "upstream.server.auth.login",
      { id: server.id },
      true,
      binding.targetId,
      binding.generation,
      binding.runId
    )
    expect(invoke).not.toHaveBeenCalledWith(
      "upstream.server.auth.complete",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("does not issue owner requests after the Go run is lost", async () => {
    const { rerender } = render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline MCP")
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "upstream.server.auth.status",
        { id: server.id },
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    )
    invoke.mockClear()
    rerender(<DesktopUpstreamPage binding={{ ...binding, connected: false }} />)
    expect(screen.getByText(/Connect to a Go runtime/)).toBeInTheDocument()
    expect(
      within(document.body).getByRole("button", { name: "Add MCP server" })
    ).toBeDisabled()
    expect(invoke).not.toHaveBeenCalled()
  })
})
