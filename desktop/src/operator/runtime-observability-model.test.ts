import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import {
  changeTelemetry,
  parseNotifications,
  parseRuntimeOverview,
  parseTelemetry,
  readObservability,
  signal,
} from "./runtime-observability-model"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const invoke = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "target",
  generation: 7,
  runId: "run",
}
const telemetry = {
  persisted_enabled: false,
  effective_enabled: true,
  source: "env",
  environment_override: true,
  endpoint_available: true,
  identity_present: false,
  endpoint_host: "private.example.com",
  product: "secret-domain",
}
const telegramFlags = {
  telegram_enabled: true,
  telegram_configured: true,
  telegram_running: true,
  telegram_healthy: false,
  telegram_topics_enabled: true,
  telegram_topics_supported: false,
  telegram_topics_effective: false,
  telegram_topics_store_healthy: false,
  telegram_topics_repairing: false,
  logs_mini_app_enabled: true,
  logs_mini_app_available: false,
  logs_mini_app_effective: false,
  approval_notifications_ready: true,
  completion_notifications_ready: false,
  telegram_topics_error: "DO_NOT_LEAK",
}
describe("Go observability projection", () => {
  beforeEach(() => invoke.mockReset())
  it("distinguishes effective telemetry override from persisted preference", () => {
    expect(parseTelemetry(telemetry)).toEqual({
      effective: true,
      persisted: false,
      source: "env",
      environmentOverride: true,
      endpointAvailable: true,
      identityPresent: false,
    })
    expect(JSON.stringify(parseTelemetry(telemetry))).not.toContain(
      "private.example"
    )
  })
  it("separates Telegram topic capability from polling and completion status", () => {
    const result = parseRuntimeOverview(telegramFlags)
    expect(result.telegram.running).toBe(true)
    expect(result.telegram.topicsSupported).toBe(false)
    expect(result.telegram.miniAppAvailable).toBe(false)
    expect(result.notifications).toEqual({
      approvalReady: true,
      completionReady: false,
    })
    expect(JSON.stringify(result)).not.toContain("DO_NOT_LEAK")
  })
  it("keeps notification provider read sanitized", () => {
    const output = parseNotifications({
      stopped: false,
      providers: [
        {
          provider: "telegram",
          enabled: true,
          registered: false,
          available: false,
          health: "unavailable",
          last_status: "failed",
          last_error: "PRIVATE_SECRET",
        },
      ],
    })
    expect(output.providers[0]).toEqual({
      name: "telegram",
      enabled: true,
      registered: false,
      available: false,
      health: "unavailable",
      lastStatus: "failed",
    })
    expect(JSON.stringify(output)).not.toContain("PRIVATE_SECRET")
  })
  it("preserves unobserved, disabled, unsupported and not-ready without false green", () => {
    expect(signal(undefined).state).toBe("unobserved")
    const base = {
      id: "service:completion-notifications",
      owner: "notification.CompletionHook",
      kind: "service",
      enabled: null,
      configured: null,
      phase: "unknown",
      health: "unknown",
      ready: false,
      stale: false,
      revision: 1,
      generation: 0,
      observed_at: "2026-10-17",
    }
    expect(signal(base).state).toBe("unobserved")
    expect(signal({ ...base, enabled: false }).state).toBe("disabled")
    expect(signal({ ...base, phase: "unsupported" }).state).toBe("unsupported")
    expect(signal({ ...base, phase: "running" }).state).toBe("pending")
    expect(signal({ ...base, phase: "running", stale: true }).state).toBe(
      "stale"
    )
    expect(signal({ ...base, phase: "failed" }).state).toBe("failed")
    expect(
      signal({ ...base, phase: "ready", health: "healthy", ready: true }).state
    ).toBe("ready")
  })
  it("dispatches all reads against same bound target, tolerating partial domain failure", async () => {
    invoke.mockResolvedValueOnce(telemetry)
    invoke.mockRejectedValueOnce(new Error("unavailable"))
    invoke.mockResolvedValueOnce(telegramFlags)
    const result = await readObservability(binding)
    expect(result.errors).toEqual(["notifications"])
    expect(result.telemetry?.effective).toBe(true)
    expect(result.notifications).toBeNull()
    expect(result.overview?.notifications.completionReady).toBe(false)
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      "telemetry.status",
      "notification.status",
      "status.overview",
    ])
    expect(invoke.mock.calls.every((call) => call[0] === binding)).toBe(true)
  })
  it("requires confirmed telemetry mutation through Go metadata boundary", async () => {
    invoke.mockResolvedValueOnce(telemetry)
    await changeTelemetry(binding, true)
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.enable", {}, true)
  })
  it("rejects invalid or unstructured responses", () => {
    expect(() => parseTelemetry({ persisted_enabled: false })).toThrow(/flag/)
    expect(() =>
      parseNotifications({ stopped: false, providers: [null] })
    ).toThrow()
    expect(() =>
      parseRuntimeOverview({ ...telegramFlags, telegram_healthy: 1 })
    ).toThrow()
  })
})
