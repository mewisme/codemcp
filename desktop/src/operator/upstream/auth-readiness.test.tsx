import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopUpstreamPage } from "./index"
import { oauthComplete, oauthLogout, validateOAuthStatus } from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target-local",
  runId: "run-local",
  generation: 3,
  connected: true,
}
const server = {
  id: "offline",
  name: "Offline OAuth",
  transport: "http",
  url: "https://example.invalid/mcp",
  enabled: false,
  auth: { type: "oauth" },
  expose: "none",
}
const status = {
  server_id: server.id,
  configured: false,
  expired: false,
  has_refresh_token: false,
}
const health = {
  id: server.id,
  name: server.name,
  transport: "http",
  enabled: false,
  auth: "oauth",
  health: "disabled",
  connected: false,
  tool_count: 0,
  proxied_tools: [],
  expose: "none",
}

describe("upstream OAuth offline readiness and callback safety", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockImplementation(async (operation) => {
      switch (operation) {
        case "upstream.server.list":
          return [server]
        case "upstream.server.status":
          return health
        case "upstream.server.auth.status":
          return status
        case "upstream.server.auth.logout":
          return status
        case "upstream.server.auth.login":
          throw new Error("offline OAuth flow unavailable")
        case "upstream.server.auth.complete":
          throw new Error("callback includes SENSITIVE_CALLBACK")
        default:
          throw new Error("unexpected operation: " + operation)
      }
    })
  })

  it("keeps offline OAuth unconfigured and requires explicit confirmation for logout", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline OAuth")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    expect(await screen.findByText("Not authorized")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("Live")
    expect(
      screen.queryByRole("button", { name: /Revoke OAuth/ })
    ).not.toBeInTheDocument()
    await oauthLogout(binding, server.id)
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "upstream.server.auth.logout",
        { id: server.id },
        true,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    )
    expect(await screen.findByText("Not authorized")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("Live")
  })

  it("rejects callback completion without owner invocation or leaked credentials", async () => {
    expect(() =>
      oauthComplete(
        { ...binding, connected: false },
        server.id,
        "session-opaque",
        "http://127.0.0.1/cb?code=SENSITIVE_CALLBACK"
      )
    ).toThrow(/bound Go/)
    expect(() =>
      oauthComplete(binding, server.id, "session-opaque", " ")
    ).toThrow(/complete callback/)
    expect(invoke).not.toHaveBeenCalled()
    await expect(
      oauthComplete(
        binding,
        server.id,
        "session-opaque",
        "http://127.0.0.1/cb?code=SENSITIVE_CALLBACK"
      )
    ).rejects.toThrow(/SENSITIVE_CALLBACK/)
    expect(invoke).toHaveBeenCalledWith(
      "upstream.server.auth.complete",
      {
        id: server.id,
        session_id: "session-opaque",
        callback_url: "http://127.0.0.1/cb?code=SENSITIVE_CALLBACK",
      },
      true,
      binding.targetId,
      binding.generation,
      binding.runId
    )
    expect(() =>
      validateOAuthStatus(
        { ...status, server_id: "foreign", configured: true },
        server.id
      )
    ).toThrow(/OAuth status/)
  })

  it("does not fabricate authorization when begin is unavailable", async () => {
    const user = userEvent.setup()
    render(<DesktopUpstreamPage binding={binding} />)
    await screen.findAllByText("Offline OAuth")
    await user.click(screen.getByRole("tab", { name: "OAuth" }))
    await user.click(screen.getByRole("button", { name: /Begin OAuth/ }))
    expect(
      await screen.findByText(/offline OAuth flow unavailable/)
    ).toBeInTheDocument()
    expect(screen.queryByLabelText("Full callback URL")).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain("SENSITIVE_CALLBACK")
    expect(invoke).not.toHaveBeenCalledWith(
      "upstream.server.auth.complete",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })
})
