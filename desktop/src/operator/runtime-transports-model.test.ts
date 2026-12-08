import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import { readTransportSnapshot } from "./runtime-transports-model"

vi.mock("@/operator/integrations/model", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/operator/integrations/model")>()
  return { ...actual, callIntegration: vi.fn() }
})

const call = vi.mocked(callIntegration)
const binding = {
  targetId: "runtime",
  generation: 1,
  runId: "run",
  connected: true,
}
const setting = (key: string, secret = false) => ({
  key,
  label: key,
  kind: "bool",
  value: secret ? "<redacted>" : "true",
  secret,
  configured: true,
})

describe("Go-owned MCP transport presentation", () => {
  beforeEach(() => call.mockReset())

  it("separates owned transport config and sanitizes secret projection", async () => {
    call.mockImplementation(async (_binding, operation) => {
      if (operation === "config.snapshot.read")
        return [
          setting("transports.http.mcp.enabled"),
          setting("transports.cloudflare.quick.enabled"),
          setting("transports.cloudflare.auth.token", true),
          setting("transports.openai.enabled"),
          setting("integrations.ponytail.active"),
        ]
      if (operation === "integration.cf.status")
        return {
          source: "linked",
          verified: true,
          cloudflare_quick_url: "https://cf.example/mcp",
          cloudflare_managed_url: "https://managed.example.com/mcp",
          cloudflare_managed_host: "managed.example.com",
          cloudflare_managed_id: "abc",
        }
      return { Enabled: true, Configured: true, Connected: true }
    })
    const result = await readTransportSnapshot(binding)
    expect(result.settings.http?.map((item) => item.key)).toEqual([
      "transports.http.mcp.enabled",
    ])
    expect(result.settings.cloudflare).toHaveLength(2)
    expect(result.settings.openai).toHaveLength(1)
    expect(result.cloudflare?.quickURL).toBe("https://cf.example/mcp")
    expect(result.cloudflare?.managedURL).toBe(
      "https://managed.example.com/mcp"
    )
    expect(result.cloudflare?.linked).toBe(true)
    expect(result.openai).toEqual({
      enabled: true,
      configured: true,
      connected: true,
    })
    expect(JSON.stringify(result)).not.toContain("ponytail")
    expect(call.mock.calls.map((item) => item[1])).toEqual([
      "config.snapshot.read",
      "integration.cf.status",
      "tunnel.status",
    ])
    expect(call.mock.calls.every(([bound]) => bound === binding)).toBe(true)
  })

  it("does not infer readiness or expose unsafe public URLs", async () => {
    call.mockImplementation(async (_binding, operation) => {
      if (operation === "config.snapshot.read") throw new Error("No config")
      if (operation === "integration.cf.status")
        return {
          source: "linked",
          verified: true,
          cloudflare_quick_url: "https://cf.example/mcp?token=secret",
          cloudflare_managed_url: "https://user:secret@managed.example.com/mcp",
          cloudflare_managed_host: "bad.example.com/path",
        }
      return { Enabled: true, Configured: true, Connected: "maybe" }
    })
    const result = await readTransportSnapshot(binding)
    expect(result.settings.http).toBeNull()
    expect(result.cloudflare?.quickURL).toBe("")
    expect(result.cloudflare?.managedURL).toBe("")
    expect(result.cloudflare?.managedHost).toBe("")
    expect(result.openai).toBeNull()
    expect(JSON.stringify(result)).not.toContain("secret")
  })
})
