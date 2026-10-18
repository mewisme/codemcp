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
  it("binds one initial read per operation to the selected target, run and generation", async () => {
    const current = {
      ...binding,
      targetId: "go-secondary",
      runId: "run-24",
      generation: 24,
    }
    invoke.mockResolvedValueOnce(telemetry)
    invoke.mockResolvedValueOnce({ stopped: false, providers: [] })
    invoke.mockResolvedValueOnce(telegramFlags)
    const result = await readObservability(current)
    expect(result.errors).toEqual([])
    expect(result.telemetry?.source).toBe("env")
    expect(result.notifications).toEqual({ stopped: false, providers: [] })
    expect(invoke.mock.calls).toEqual([
      [current, "telemetry.status"],
      [current, "notification.status"],
      [current, "status.overview"],
    ])
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(
      invoke.mock.calls.every(
        ([, id]) => id.endsWith(".status") || id === "status.overview"
      )
    ).toBe(true)
  })
  it("does not leak sensitive telemetry or notification owner fields", async () => {
    invoke.mockResolvedValueOnce({
      ...telemetry,
      source: "secret/unsafe",
      endpoint_host: "PRIVATE_ENDPOINT",
      identity_id: "PRIVATE_ID",
    })
    invoke.mockResolvedValueOnce({
      stopped: false,
      providers: [
        {
          provider: "telegram",
          enabled: true,
          registered: true,
          available: false,
          health: "degraded",
          last_status: "failed",
          last_error: "PRIVATE_TOKEN",
          last_event: "PRIVATE_EVENT",
        },
      ],
      secret: "PRIVATE_METADATA",
    })
    invoke.mockResolvedValueOnce(telegramFlags)
    const output = await readObservability(binding)
    expect(output.errors).toEqual([])
    expect(output.telemetry?.source).toBe("unknown")
    expect(output.notifications?.providers[0]?.lastStatus).toBe("failed")
    expect(JSON.stringify(output)).not.toMatch(
      /PRIVATE_|secret\/unsafe|DO_NOT_LEAK/
    )
  })
  it("keeps successful reads when another owner fails validation or rejects", async () => {
    invoke.mockResolvedValueOnce({ ...telemetry, persisted_enabled: "false" })
    invoke.mockResolvedValueOnce({ stopped: false, providers: [] })
    invoke.mockRejectedValueOnce(new Error("PRIVATE_OVERVIEW_FAILURE"))
    const output = await readObservability(binding)
    expect(output).toEqual({
      telemetry: null,
      notifications: { stopped: false, providers: [] },
      overview: null,
      errors: ["telemetry", "telegram"],
    })
    expect(JSON.stringify(output)).not.toContain("PRIVATE_OVERVIEW_FAILURE")
    expect(invoke).toHaveBeenCalledTimes(3)
  })
  it("preserves the original run binding across an in-flight read", async () => {
    let release!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      release = resolve
    })
    const captured = {
      ...binding,
      targetId: "old-target",
      runId: "old-run",
      generation: 2,
    }
    invoke.mockImplementation((_binding, operation) =>
      operation === "telemetry.status"
        ? pending
        : Promise.resolve(
            operation === "notification.status"
              ? { stopped: false, providers: [] }
              : telegramFlags
          )
    )
    const result = readObservability(captured)
    const current = {
      ...binding,
      targetId: "new-target",
      runId: "new-run",
      generation: 3,
    }
    release(telemetry)
    const response = await result
    expect(response.telemetry?.effective).toBe(true)
    expect(invoke.mock.calls.map((call) => call[0])).toEqual([
      captured,
      captured,
      captured,
    ])
    expect(invoke.mock.calls.some(([sent]) => sent === current)).toBe(false)
    expect(invoke).toHaveBeenCalledTimes(3)
  })
  it("requires confirmed telemetry mutation through Go metadata boundary", async () => {
    const enabled = { ...telemetry, persisted_enabled: true }
    invoke.mockResolvedValueOnce(enabled)
    invoke.mockResolvedValueOnce(enabled)
    expect(await changeTelemetry(binding, true)).toEqual(
      parseTelemetry(enabled)
    )
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.enable", {}, true)
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.status")
  })
  it("requires persisted Go readback and respects an effective environment override", async () => {
    const disabled = {
      ...telemetry,
      persisted_enabled: false,
      effective_enabled: true,
      environment_override: true,
      source: "env",
    }
    invoke.mockResolvedValueOnce(disabled).mockResolvedValueOnce(disabled)
    const result = await changeTelemetry(binding, false)
    expect(result.persisted).toBe(false)
    expect(result.effective).toBe(true)
    expect(result.environmentOverride).toBe(true)
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.disable", {}, true)
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.status")
  })
  it("rejects unverified telemetry acknowledgements and readbacks", async () => {
    invoke.mockResolvedValueOnce({ ...telemetry, persisted_enabled: true })
    await expect(changeTelemetry(binding, false)).rejects.toThrow(/persist/)
    expect(invoke).toHaveBeenCalledTimes(1)

    invoke.mockReset()
    invoke
      .mockResolvedValueOnce({ ...telemetry, persisted_enabled: true })
      .mockResolvedValueOnce({
        ...telemetry,
        persisted_enabled: false,
      })
    await expect(changeTelemetry(binding, true)).rejects.toThrow(/readback/)

    invoke.mockReset()
    invoke
      .mockResolvedValueOnce({ ...telemetry, persisted_enabled: true })
      .mockRejectedValueOnce(new Error("offline"))
    await expect(changeTelemetry(binding, true)).rejects.toThrow(/offline/)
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
