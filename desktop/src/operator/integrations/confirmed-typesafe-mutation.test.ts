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
  targetId: "offline-runtime",
  runId: "offline-run",
  generation: 12,
  connected: true,
}
const disabled = {
  enabled: false,
  api_key_configured: false,
  state: "disabled",
  model: "offline-model",
  timeout_ms: 15000,
}
const misconfigured = { ...disabled, enabled: true, state: "misconfigured" }

describe("TypeSafe confirmed Desktop mutations", () => {
  beforeEach(() => invoke.mockReset())

  it("requests both mutations with confirmation and preserves the Go status distinction", async () => {
    invoke.mockResolvedValueOnce(misconfigured)
    const enabled = await runIntegrationAction(binding, "typesafe", "enable")
    expect(enabled).toMatchObject({
      detail: {
        enabled: true,
        configured: false,
        available: false,
        state: "misconfigured",
      },
    })
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      "integration.typesafe.enable",
      {},
      true,
      "offline-runtime",
      12,
      "offline-run"
    )

    invoke.mockResolvedValueOnce(misconfigured)
    expect(await readIntegration(binding, "typesafe")).toMatchObject({
      enabled: true,
      configured: false,
      available: false,
    })
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      "integration.typesafe.status",
      {},
      false,
      "offline-runtime",
      12,
      "offline-run"
    )

    invoke.mockResolvedValueOnce(disabled)
    const result = await runIntegrationAction(binding, "typesafe", "disable")
    expect(result).toMatchObject({
      detail: { enabled: false, available: false, state: "disabled" },
    })
    expect(invoke).toHaveBeenNthCalledWith(
      3,
      "integration.typesafe.disable",
      {},
      true,
      "offline-runtime",
      12,
      "offline-run"
    )
    expect(
      invoke.mock.calls.every(([name]) => name !== "integration.typesafe.probe")
    ).toBe(true)
  })

  it("rejects invalid Go status and propagates denied mutations instead of implying success", async () => {
    invoke.mockRejectedValueOnce(new Error("confirmation denied"))
    await expect(
      runIntegrationAction(binding, "typesafe", "enable")
    ).rejects.toThrow("confirmation denied")
    expect(invoke).toHaveBeenCalledTimes(1)

    invoke.mockResolvedValueOnce({
      ...misconfigured,
      api_key_configured: "false",
    })
    await expect(
      runIntegrationAction(binding, "typesafe", "enable")
    ).rejects.toThrow("Invalid Go TypeSafe status")
    expect(invoke).toHaveBeenCalledTimes(2)

    expect(() =>
      validateIntegrationDetail("typesafe", {
        enabled: true,
        api_key_configured: false,
      })
    ).toThrow("Invalid Go TypeSafe status")
    expect(invoke).not.toHaveBeenCalledWith(
      "integration.typesafe.probe",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("refuses disconnected or stale sessions before transport invocation", async () => {
    for (const invalid of [
      { ...binding, connected: false },
      { ...binding, runId: "" },
      { ...binding, generation: undefined },
    ]) {
      await expect(
        runIntegrationAction(invalid, "typesafe", "disable")
      ).rejects.toThrow(/binding/)
    }
    expect(invoke).not.toHaveBeenCalled()
  })
})
