import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  emptyUpstreamForm,
  formForServer,
  formServer,
  importUpstreamJSON,
  loadUpstreamList,
  mutateUpstream,
  oauthBegin,
  oauthComplete,
  safeEndpoint,
  sanitizedServer,
  saveUpstream,
  upstreamInvoke,
  upstreamTools,
  validateOAuthSession,
  validateUpstreamList,
  validateUpstreamStatus,
} from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const operator = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target-1",
  generation: 4,
  runId: "run-4",
  connected: true,
}
const server = {
  id: "docs",
  name: "Documents",
  transport: "http",
  enabled: true,
  url: "https://person:token@example.com/mcp?token=PRIVATE",
  auth: { type: "oauth", scope: "read" },
  headers: { Authorization: "PRIVATE" },
  env: { MY_SECRET: "PRIVATE" },
  expose: "all",
}
const fingerprint = "a".repeat(64)
const ownerView = { ...server, expected_fingerprint: fingerprint }

describe("Go-bound upstream operator", () => {
  beforeEach(() => {
    operator.mockReset()
  })

  it("fails closed on missing run/generation/connected and preserves exact bound invocation", async () => {
    expect(() =>
      upstreamInvoke({ ...binding, connected: false }, "upstream.server.list")
    ).toThrow(/bound Go/)
    expect(() =>
      upstreamInvoke({ ...binding, runId: "" }, "upstream.server.list")
    ).toThrow(/bound Go/)
    expect(() =>
      upstreamInvoke(
        { ...binding, generation: undefined },
        "upstream.server.list"
      )
    ).toThrow(/bound Go/)
    operator.mockResolvedValueOnce([])
    await loadUpstreamList(binding)
    expect(operator).toHaveBeenCalledWith(
      "upstream.server.list",
      {},
      false,
      "target-1",
      4,
      "run-4"
    )
  })

  it("bounds inventories and rejects identities or malformed status", () => {
    expect(() => validateUpstreamList([server, server])).toThrow(/Duplicate/)
    expect(() => validateUpstreamList(new Array(513).fill(server))).toThrow(
      /inventory/
    )
    expect(() =>
      validateUpstreamStatus(
        {
          id: "another",
          health: "connected",
          connected: true,
          tool_count: 0,
          proxied_tools: [],
        },
        "docs"
      )
    ).toThrow(/health/)
    expect(() =>
      validateUpstreamStatus(
        {
          id: "docs",
          health: "unreachable",
          connected: false,
          tool_count: -1,
          proxied_tools: [],
        },
        "docs"
      )
    ).toThrow(/health/)
  })

  it("never projects secret values into UI inventory or endpoint previews", () => {
    const view = sanitizedServer(server)
    const text = JSON.stringify(view)
    expect(text).not.toContain("PRIVATE")
    expect(text).not.toContain("person")
    expect(text).not.toContain("token")
    expect(view.env).toBeUndefined()
    expect(view.headers).toBeUndefined()
    expect(view.url).toBe("https://example.com/mcp")
    expect(safeEndpoint("not-a-url")).toBe("Configured URL")
  })

  it("uses canonical add/configure operation envelopes and Go confirmation", async () => {
    operator.mockResolvedValueOnce(server)
    await saveUpstream(binding, {
      ...emptyUpstreamForm,
      id: "docs",
      name: "Documents",
      url: "https://example.com/mcp",
    })
    expect(operator).toHaveBeenCalledWith(
      "upstream.server.add",
      expect.objectContaining({
        server: expect.objectContaining({
          id: "docs",
          transport: "http",
          url: "https://example.com/mcp",
        }),
      }),
      true,
      "target-1",
      4,
      "run-4"
    )

    const snapshot = sanitizedServer(server)
    operator.mockResolvedValueOnce(ownerView).mockResolvedValueOnce(server)
    await saveUpstream(
      binding,
      { ...formForServer(snapshot), name: "New Documents" },
      snapshot
    )
    expect(operator).toHaveBeenLastCalledWith(
      "upstream.server.configure",
      expect.objectContaining({
        id: "docs",
        ExpectedFingerprint: fingerprint,
        server: expect.objectContaining({
          name: "New Documents",
          headers: { Authorization: "PRIVATE" },
          env: { MY_SECRET: "PRIVATE" },
          url: server.url,
        }),
      }),
      true,
      "target-1",
      4,
      "run-4"
    )
  })

  it("refuses stale changes and preserves the same selected server", async () => {
    const view = sanitizedServer(server)
    operator.mockResolvedValueOnce({ ...server, name: "Changed elsewhere" })
    await expect(mutateUpstream(binding, view, "remove")).rejects.toThrow(
      /changed/
    )
    expect(operator).toHaveBeenCalledTimes(1)
    operator
      .mockResolvedValueOnce(ownerView)
      .mockResolvedValueOnce({ removed: true })
    await mutateUpstream(binding, view, "remove")
    expect(operator).toHaveBeenLastCalledWith(
      "upstream.server.remove",
      { id: "docs", ExpectedFingerprint: fingerprint },
      true,
      "target-1",
      4,
      "run-4"
    )
  })

  it("requires Go's opaque precondition for every existing-server mutation", async () => {
    const snapshot = sanitizedServer(server)
    for (const operation of ["enable", "disable", "remove"] as const) {
      operator.mockReset()
      operator.mockResolvedValueOnce(ownerView).mockResolvedValueOnce(server)
      await mutateUpstream(binding, snapshot, operation)
      expect(operator).toHaveBeenLastCalledWith(
        `upstream.server.${operation}`,
        { id: "docs", ExpectedFingerprint: fingerprint },
        true,
        "target-1",
        4,
        "run-4"
      )
    }
    operator.mockReset()
    operator.mockResolvedValueOnce(server)
    await expect(mutateUpstream(binding, snapshot, "remove")).rejects.toThrow(
      /precondition/
    )
    expect(operator).toHaveBeenCalledTimes(1)
    operator.mockReset()
    operator.mockResolvedValueOnce({
      ...ownerView,
      expected_fingerprint: "invalid",
    })
    await expect(
      saveUpstream(binding, formForServer(snapshot), snapshot)
    ).rejects.toThrow(/precondition/)
    expect(operator).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(sanitizedServer(ownerView))).not.toContain(
      "expected_fingerprint"
    )
  })

  it("validates transport-specific configuration and import via the shared JSON parser", async () => {
    expect(() =>
      formServer({ ...emptyUpstreamForm, id: "docs", name: "Docs" })
    ).toThrow(/URL/)
    expect(() =>
      formServer({
        ...emptyUpstreamForm,
        id: "docs",
        name: "Docs",
        transport: "stdio",
        authType: "none",
      })
    ).toThrow(/command/)
    expect(() =>
      formServer({
        ...emptyUpstreamForm,
        id: "bad id",
        name: "Docs",
        url: "https://example.com",
      })
    ).toThrow(/ID/)
    await expect(
      importUpstreamJSON(
        binding,
        JSON.stringify({
          mcpServers: { a: { command: "npx" }, b: { command: "node" } },
        })
      )
    ).rejects.toThrow(/single/)
    operator.mockResolvedValueOnce(server)
    await importUpstreamJSON(
      binding,
      JSON.stringify({
        mcpServers: { docs: { url: "https://example.com/mcp", type: "http" } },
      })
    )
    expect(operator).toHaveBeenLastCalledWith(
      "upstream.server.add",
      expect.objectContaining({
        server: expect.objectContaining({ id: "docs", transport: "http" }),
      }),
      true,
      "target-1",
      4,
      "run-4"
    )
  })

  it("rejects malformed tools and prevents mismatched owner selection", async () => {
    operator.mockResolvedValueOnce({
      server: { ...server, id: "wrong" },
      tools: [],
      proxied_tools: [],
    })
    await expect(upstreamTools(binding, "docs")).rejects.toThrow(/tool catalog/)
  })

  it("keeps OAuth manual, validates URL and passes callback only to Go", async () => {
    const flow = {
      session_id: "session-abc",
      authorization_url: "https://issuer.example/authorize?state=opaque",
      expires_at: "2030-01-01T00:00:00Z",
    }
    operator.mockResolvedValueOnce(flow)
    await oauthBegin(binding, "docs")
    expect(operator).toHaveBeenLastCalledWith(
      "upstream.server.auth.login",
      { id: "docs" },
      true,
      "target-1",
      4,
      "run-4"
    )
    expect(() =>
      validateOAuthSession({
        ...flow,
        authorization_url: "javascript:alert(1)",
      })
    ).toThrow(/HTTPS/)
    expect(() =>
      validateOAuthSession({
        ...flow,
        authorization_url: "http://evil.example/auth",
      })
    ).toThrow(/HTTPS/)
    operator.mockResolvedValueOnce({
      server_id: "docs",
      configured: true,
      expired: false,
    })
    await oauthComplete(
      binding,
      "docs",
      "session-abc",
      "http://127.0.0.1:12345/cb?code=SENSITIVE"
    )
    expect(operator).toHaveBeenLastCalledWith(
      "upstream.server.auth.complete",
      {
        id: "docs",
        session_id: "session-abc",
        callback_url: "http://127.0.0.1:12345/cb?code=SENSITIVE",
      },
      true,
      "target-1",
      4,
      "run-4"
    )
    expect(() => oauthComplete(binding, "docs", "session-abc", "")).toThrow(
      /complete callback/
    )
  })
})
