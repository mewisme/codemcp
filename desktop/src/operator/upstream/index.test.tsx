import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopUpstreamPage } from "./index"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const operator = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target-1",
  runId: "run-1",
  generation: 1,
  connected: true,
}
const server = {
  id: "search",
  name: "Search MCP",
  transport: "http",
  enabled: true,
  url: "https://some:secret@example.com/mcp?access=SECRET_VALUE",
  headers: { Authorization: "SECRET_VALUE" },
  auth: { type: "oauth", scope: "" },
  expose: "all",
}
const health = {
  id: "search",
  name: "Search MCP",
  enabled: true,
  transport: "http",
  auth: "oauth",
  health: "connected",
  connected: true,
  tool_count: 1,
  expose: "all",
  proxied_tools: ["search_do_search"],
}
const oauth = {
  server_id: "search",
  configured: false,
  expired: false,
  has_refresh_token: false,
}

function mockOperations() {
  operator.mockImplementation(async (op) => {
    switch (op) {
      case "upstream.server.list":
        return [server]
      case "upstream.server.show":
        return { ...server, expected_fingerprint: "e".repeat(64) }
      case "upstream.server.status":
        return health
      case "upstream.server.auth.status":
        return oauth
      case "upstream.server.tools":
        return {
          server,
          tools: [
            { name: "do_search", description: "Search indexed documents" },
          ],
          proxied_tools: ["search_do_search"],
        }
      case "upstream.server.remove":
        return { removed: true }
      case "upstream.server.auth.login":
        return {
          session_id: "session-valid",
          authorization_url: "https://auth.example/authorize?state=state_1",
          expires_at: "2031-01-01T00:00:00Z",
        }
      case "upstream.server.auth.complete":
        return {
          ...oauth,
          configured: true,
        }
      default:
        return {}
    }
  })
}

describe("Desktop MCP server management", () => {
  beforeEach(() => {
    operator.mockReset()
    mockOperations()
  })

  it("does not call any Go operation without a current session", () => {
    render(<DesktopUpstreamPage binding={{ ...binding, connected: false }} />)
    expect(screen.getByText(/Connect to a Go runtime/)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Add MCP server" })
    ).toBeDisabled()
    expect(operator).not.toHaveBeenCalled()
  })

  it("shows sanitized servers with independent panes and discovers canonical tools on demand", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    expect((await screen.findAllByText("Search MCP")).length).toBeGreaterThan(0)
    expect(
      await screen.findByText("https://example.com/mcp", { exact: false })
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("SECRET_VALUE")
    expect(document.body.textContent).not.toContain("some:secret")
    expect(
      document.querySelectorAll('[data-slot="scroll-area"]').length
    ).toBeGreaterThanOrEqual(2)
    expect(operator).not.toHaveBeenCalledWith(
      "upstream.server.tools",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(screen.getByRole("tab", { name: "Tools" }))
    await user.click(screen.getByRole("button", { name: "Discover tools" }))
    expect(
      await screen.findByText("Search indexed documents")
    ).toBeInTheDocument()
    expect(screen.getByText("search_do_search")).toBeInTheDocument()
    expect(operator).toHaveBeenCalledWith(
      "upstream.server.tools",
      { id: "search", refresh: true },
      false,
      "target-1",
      1,
      "run-1"
    )
  })

  it("confirms deletion and binds it to the selected Go server", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Search MCP")
    await user.click(screen.getByRole("button", { name: /Remove/ }))
    const dialog = screen.getByRole("alertdialog")
    expect(
      within(dialog).getByText(/Remove this upstream server/)
    ).toBeInTheDocument()
    expect(operator).not.toHaveBeenCalledWith(
      "upstream.server.remove",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(within(dialog).getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "upstream.server.remove",
        { id: "search", ExpectedFingerprint: "e".repeat(64) },
        true,
        "target-1",
        1,
        "run-1"
      )
    )
  })

  it("keeps OAuth completion manual, clears the callback, and requires Go confirmation", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Search MCP")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    await user.click(screen.getByRole("button", { name: /Begin OAuth/ }))
    const authURL = await screen.findByLabelText(/Authorization URL/)
    expect(authURL).toHaveValue("https://auth.example/authorize?state=state_1")
    const callback = screen.getByLabelText("Full callback URL")
    await user.type(callback, "http://127.0.0.1/callback?code=PRIVATE_CODE")
    expect(document.body.textContent).not.toContain("PRIVATE_CODE")
    await user.click(
      screen.getByRole("button", { name: /Complete OAuth with Go/ })
    )
    expect(callback).toHaveValue("")
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "upstream.server.auth.complete",
        {
          id: "search",
          session_id: "session-valid",
          callback_url: "http://127.0.0.1/callback?code=PRIVATE_CODE",
        },
        true,
        "target-1",
        1,
        "run-1"
      )
    )
    expect(screen.queryByLabelText("Full callback URL")).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain("PRIVATE_CODE")
  })

  it("never carries an authorization session or pasted callback to another selected server", async () => {
    const user = userEvent.setup()
    const docs = { ...server, id: "docs", name: "Docs MCP" }
    operator.mockImplementation(async (op, input) => {
      const id = (input as { id?: string } | undefined)?.id ?? "search"
      const row = id === "docs" ? docs : server
      switch (op) {
        case "upstream.server.list":
          return [server, docs]
        case "upstream.server.show":
          return { ...row, expected_fingerprint: "e".repeat(64) }
        case "upstream.server.status":
          return { ...health, id: row.id, name: row.name }
        case "upstream.server.auth.status":
          return { ...oauth, server_id: row.id }
        case "upstream.server.auth.login":
          return {
            session_id: "session-valid",
            authorization_url: "https://auth.example/authorize?state=state_1",
            expires_at: "2031-01-01T00:00:00Z",
          }
        case "upstream.server.auth.complete":
          throw new Error("callback contains PRIVATE_CODE")
        default:
          return {}
      }
    })
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Search MCP")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    await user.click(screen.getByRole("button", { name: /Begin OAuth/ }))
    await user.type(
      await screen.findByLabelText("Full callback URL"),
      "http://127.0.0.1/callback?code=PRIVATE_CODE"
    )
    await user.click(screen.getByRole("button", { name: /Docs MCP/ }))
    await screen.findAllByText("Docs MCP")
    expect(screen.queryByLabelText("Full callback URL")).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/Authorization URL/)).not.toBeInTheDocument()
    expect(
      operator.mock.calls.some((call) => call[0] === "upstream.server.auth.complete")
    ).toBe(false)
    expect(document.body.textContent).not.toContain("PRIVATE_CODE")
  })

  it("shows only a generic message when Go rejects a callback and keeps credentials out of the DOM", async () => {
    const user = userEvent.setup()
    operator.mockImplementation(async (op) => {
      switch (op) {
        case "upstream.server.list":
          return [server]
        case "upstream.server.show":
          return { ...server, expected_fingerprint: "e".repeat(64) }
        case "upstream.server.status":
          return health
        case "upstream.server.auth.status":
          return oauth
        case "upstream.server.auth.login":
          return {
            session_id: "session-valid",
            authorization_url: "https://auth.example/authorize?state=state_1",
            expires_at: "2031-01-01T00:00:00Z",
          }
        case "upstream.server.auth.complete":
          throw new Error("replayed callback http://127.0.0.1/callback?code=PRIVATE_CODE")
        default:
          return {}
      }
    })
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Search MCP")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    await user.click(screen.getByRole("button", { name: /Begin OAuth/ }))
    await user.type(
      await screen.findByLabelText("Full callback URL"),
      "http://127.0.0.1/callback?code=PRIVATE_CODE"
    )
    await user.click(screen.getByRole("button", { name: /Complete OAuth with Go/ }))
    expect(await screen.findByText(/callback was rejected by Go/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("PRIVATE_CODE")
    expect(screen.queryByLabelText("Full callback URL")).toHaveValue("")
  })
})
