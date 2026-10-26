import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import {
  changeMCPAuth,
  migrateSecrets,
  readNotifications,
  readSecurity,
  validateAuthStatus,
  validateNotificationStatus,
  verifyConfiguration,
} from "./runtime-security-model"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const dispatch = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "go",
  generation: 2,
  runId: "run2",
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
  token_hash: "PRIVATE_TOKEN_HASH",
}
describe("Runtime security operations", () => {
  beforeEach(() => dispatch.mockReset())
  it("projects only boolean Go security evidence", () => {
    expect(validateAuthStatus(auth)).toEqual({
      enabled: true,
      configured: true,
      legacyBearer: false,
      cloudflareEnabled: true,
      cloudflareConfigured: true,
      cloudflareLegacyBearer: false,
      unauthenticatedLoopback: false,
      cleartextHTTP: false,
    })
    expect(JSON.stringify(validateAuthStatus(auth))).not.toContain("PRIVATE")
    expect(() => validateAuthStatus({ mcp_enabled: true })).toThrow(/flag/)
  })
  it("keeps provider errors and raw diagnostics out of presentation", () => {
    expect(
      validateNotificationStatus({
        stopped: false,
        providers: [
          {
            provider: "shell",
            enabled: true,
            health: "healthy",
            last_error: "PRIVATE_KEY",
          },
        ],
      })
    ).toEqual({
      stopped: false,
      providers: [{ id: "shell", enabled: true, health: "healthy" }],
    })
    expect(() =>
      validateNotificationStatus({ stopped: false, providers: "wrong" })
    ).toThrow(/providers/)
  })
  it("status hydration does not mutate or rotate tokens", async () => {
    dispatch.mockResolvedValueOnce(auth)
    dispatch.mockResolvedValueOnce({ stopped: false, providers: [] })
    expect((await readSecurity(binding)).enabled).toBe(true)
    expect((await readNotifications(binding)).providers).toHaveLength(0)
    expect(dispatch.mock.calls.map((call) => call[1])).toEqual([
      "auth.status",
      "notification.status",
    ])
  })
  it("enforces confirmation on authentication policy and migrations", async () => {
    dispatch.mockResolvedValueOnce(auth)
    await changeMCPAuth(binding, true)
    expect(dispatch).toHaveBeenLastCalledWith(
      binding,
      "auth.mcp.enable",
      {},
      true
    )
    dispatch.mockResolvedValueOnce({ migrated_files: 2 })
    expect(await migrateSecrets(binding, "envelopes")).toBe(
      "Migrated 2 secret envelopes"
    )
    expect(dispatch).toHaveBeenLastCalledWith(
      binding,
      "config.migrate.secrets",
      {},
      true
    )
  })
  it("verifies via Go without guessing readiness from a config flag", async () => {
    dispatch.mockResolvedValueOnce({ Format: "json", Files: 3 })
    expect(await verifyConfiguration(binding)).toEqual({
      format: "json",
      files: 3,
    })
    expect(dispatch).toHaveBeenCalledWith(binding, "config.verify")
  })
})
