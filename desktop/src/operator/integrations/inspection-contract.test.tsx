import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  readIntegration,
  runIntegrationAction,
  validateIntegrationDetail,
} from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "runtime-offline",
  generation: 3,
  runId: "offline-run",
  connected: true,
}

const noExecutable = {
  rtk: {
    enabled: true,
    source: "unavailable",
    verified: false,
    managed_installed: false,
    managed_supported: true,
    version: "v0.49.0",
  },
  codegraph: {
    enabled: true,
    resolution: { source: "unavailable", verified: false },
    managed_installed: false,
    managed_supported: true,
    pinned_version: "1.6.0",
  },
}

describe("Offline integration inspection contract", () => {
  beforeEach(() => invoke.mockReset())

  it.each(["rtk", "codegraph"] as const)(
    "%s unavailable executable is not treated as verified",
    async (id) => {
      invoke.mockResolvedValueOnce(noExecutable[id])
      const detail = await readIntegration(binding, id)
      expect(detail).toMatchObject({
        enabled: true,
        available: false,
        installed: false,
        source: "unavailable",
      })
      expect(invoke).toHaveBeenCalledWith(
        `integration.${id}.status`,
        {},
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
      expect(invoke.mock.calls.every(([operation]) => !String(operation).includes("install"))).toBe(true)
    }
  )

  it.each(["rtk", "codegraph"] as const)(
    "%s probe consumes only the typed Go status receipt",
    async (id) => {
      invoke.mockResolvedValueOnce({ status: noExecutable[id], path: "", version_output: "" })
      const response = await runIntegrationAction(binding, id, "probe")
      expect(response).toMatchObject({
        outcome: "probe returned by Go",
        detail: { available: false, installed: false, source: "unavailable" },
      })
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        `integration.${id}.probe`,
        {},
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
    }
  )

  it("TypeSafe misconfiguration is not verified provider availability", async () => {
    const status = {
      enabled: true,
      api_key_configured: false,
      state: "misconfigured",
      model: "jev-latest",
      timeout_ms: 15000,
    }
    invoke.mockResolvedValueOnce(status)
    expect(await readIntegration(binding, "typesafe")).toMatchObject({
      configured: false,
      available: false,
      state: "misconfigured",
    })
    invoke.mockResolvedValueOnce({
      status,
      checks: [
        { id: "configuration", ok: true },
        { id: "credential", ok: false },
      ],
    })
    expect(await runIntegrationAction(binding, "typesafe", "doctor")).toMatchObject({
      outcome: "Review local diagnostics",
      detail: { available: false, configured: false },
    })
    expect(invoke.mock.calls.map(([operation]) => operation)).toEqual([
      "integration.typesafe.status",
      "integration.typesafe.doctor",
    ])
    expect(invoke.mock.calls[1][1]).toEqual({ probe: false })
  })

  it("rejects unverified and malformed status instead of inferring availability", () => {
    expect(
      validateIntegrationDetail("rtk", {
        ...noExecutable.rtk,
        verified: false,
        source: "system",
      }).available
    ).toBe(false)
    expect(
      validateIntegrationDetail("codegraph", {
        ...noExecutable.codegraph,
        resolution: { source: "system", verified: false },
      }).available
    ).toBe(false)
    expect(() => validateIntegrationDetail("rtk", {
      enabled: true,
      source: "system",
    })).toThrow(/executable status/)
    expect(() => validateIntegrationDetail("typesafe", {
      enabled: true,
      api_key_configured: false,
    })).toThrow(/TypeSafe/)
  })
})
