import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopUpstreamPage } from "./index"
import { upstreamTools, validateUpstreamTools } from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target-fixture",
  runId: "run-fixture",
  generation: 5,
  connected: true,
}
const server = {
  id: "offline",
  name: "Offline MCP",
  transport: "stdio",
  command: "unused",
  enabled: false,
  auth: { type: "none" },
  expose: "all",
}
const status = {
  id: "offline",
  name: "Offline MCP",
  transport: "stdio",
  enabled: false,
  auth: "none",
  health: "disabled",
  connected: false,
  tool_count: 0,
  proxied_tools: [],
  expose: "all",
}
const catalog = {
  server: { ...server, enabled: true },
  tools: [{ name: "lookup", description: "Synthetic lookup" }],
  proxied_tools: ["offline_lookup"],
}

describe("authenticated Go upstream tools read", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockImplementation(async (operation) => {
      switch (operation) {
        case "upstream.server.list":
          return [server]
        case "upstream.server.status":
          return status
        case "upstream.server.auth.status":
          return { server_id: "offline", configured: false, expired: false }
        case "upstream.server.tools":
          throw new Error("Go refused tool discovery for disabled server")
        default:
          throw new Error("Unexpected operation " + operation)
      }
    })
  })

  it("refuses an unbound or stale session before any IPC", async () => {
    expect(() =>
      upstreamTools({ ...binding, runId: "" }, "offline", true)
    ).toThrow(/bound Go runtime/)
    expect(() =>
      upstreamTools({ ...binding, connected: false }, "offline", true)
    ).toThrow(/bound Go runtime/)
    expect(() =>
      upstreamTools({ ...binding, generation: Number.NaN }, "offline", true)
    ).toThrow(/bound Go runtime/)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("rejects a wrong server ID in a Go tools payload", () => {
    expect(() => validateUpstreamTools(catalog, "different")).toThrow(
      /Invalid Go upstream tool catalog/
    )
    expect(() =>
      validateUpstreamTools(
        { ...catalog, proxied_tools: Array(501).fill("x") },
        "offline"
      )
    ).toThrow(/Invalid Go upstream tool catalog/)
  })

  it("distinguishes configured from tools-ready and sends authenticated refresh only on request", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline MCP")
    await user.click(screen.getByRole("tab", { name: "Tools" }))
    expect(screen.getByText("Tools not discovered")).toBeInTheDocument()
    expect(screen.getByText(/Configured but disabled/)).toBeInTheDocument()
    expect(screen.getByText("Unknown tools")).toBeInTheDocument()
    expect(
      invoke.mock.calls.some(
        ([operation]) => operation === "upstream.server.tools"
      )
    ).toBe(false)
    await user.click(screen.getByRole("button", { name: "Discover tools" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "upstream.server.tools",
        { id: "offline", refresh: true },
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    )
    expect(
      await screen.findByText(/Go refused tool discovery/)
    ).toBeInTheDocument()
    expect(screen.getByText("Tools not discovered")).toBeInTheDocument()
    expect(screen.queryByText("Tools ready")).not.toBeInTheDocument()
  })

  it("displays a verified synthetic catalog only for the selected ID", async () => {
    invoke.mockImplementation(async (operation) => {
      if (operation === "upstream.server.list") return [server]
      if (operation === "upstream.server.status") return status
      if (operation === "upstream.server.auth.status")
        return { server_id: "offline", configured: false, expired: false }
      if (operation === "upstream.server.tools") return { ...catalog, server }
      throw new Error("Unexpected operation " + operation)
    })
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline MCP")
    await user.click(screen.getByRole("tab", { name: "Tools" }))
    await user.click(screen.getByRole("button", { name: "Discover tools" }))
    expect(await screen.findByText("Synthetic lookup")).toBeInTheDocument()
    expect(screen.getByText("Tools ready")).toBeInTheDocument()
    expect(screen.getByText("offline_lookup")).toBeInTheDocument()
  })
})
