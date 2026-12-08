import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  DELETE_CONFIGURATION_CONFIRMATION,
  initializeRuntimeConfig,
  mutateRuntimeConfig,
  REINITIALIZE_CONFIRMATION,
  resetRuntimeConfig,
  rotateMcpToken,
  validateConfigMutationReceipt,
  validateMcpRotationReceipt,
} from "./protected"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

const binding = { targetId: "target_a", generation: 4, runId: "run_a" }

describe("protected native commands", () => {
  beforeEach(() => invoke.mockReset())

  it("rotates only with confirmation and a complete binding", async () => {
    await expect(rotateMcpToken(binding, false)).rejects.toThrow("confirmation")
    await expect(
      rotateMcpToken({ ...binding, runId: "" }, true)
    ).rejects.toThrow("not bound")
    expect(invoke).not.toHaveBeenCalled()
    invoke.mockResolvedValue({
      rotated: true,
      token_delivered: true,
      status: { mcp_enabled: true },
    })
    await expect(rotateMcpToken(binding, true)).resolves.toEqual({
      rotated: true,
      token_delivered: true,
      status: { mcp_enabled: true },
    })
    expect(invoke).toHaveBeenCalledWith("desktop_auth_mcp_rotate", {
      confirmed: true,
      expected_target_id: "target_a",
      expected_generation: 4,
      expected_run_id: "run_a",
    })
  })

  it("rejects any native reply that carries credential material", () => {
    expect(() =>
      validateMcpRotationReceipt({
        rotated: true,
        token_delivered: true,
        status: null,
        token: "mcp_secret",
      })
    ).toThrow("credential")
    expect(() =>
      validateConfigMutationReceipt({
        operation: "config.set",
        action: "rotate",
        settings: [],
        runtime_reloaded: false,
        runtime_sync_pending: false,
        secret_delivered: true,
        generated_secret: "secret",
      })
    ).toThrow("credential")
    expect(() =>
      validateMcpRotationReceipt({
        rotated: true,
        token_delivered: true,
        status: null,
        delivery_error: "clipboard_unavailable",
      })
    ).toThrow("Invalid")
    expect(
      validateMcpRotationReceipt({
        rotated: true,
        token_delivered: false,
        status: null,
        delivery_error: "stale_session",
      }).delivery_error
    ).toBe("stale_session")
  })

  it("accepts only redacted secret settings in mutation receipts", () => {
    const receipt = (value: string) => ({
      operation: "config.set",
      action: "set",
      revision: 3,
      settings: [
        {
          key: "transports.openai.api_key",
          label: "key",
          kind: "secret",
          value,
          secret: true,
          configured: true,
        },
      ],
      runtime_reloaded: false,
      runtime_sync_pending: false,
      secret_delivered: false,
    })
    expect(validateConfigMutationReceipt(receipt("<redacted>")).revision).toBe(3)
    expect(() => validateConfigMutationReceipt(receipt("sk-live"))).toThrow(
      "Unsafe"
    )
  })

  it("sends typed mutations with the full session binding", async () => {
    invoke.mockResolvedValue({
      operation: "config.set",
      action: "set",
      settings: [],
      runtime_reloaded: false,
      runtime_sync_pending: false,
      secret_delivered: false,
    })
    await expect(
      mutateRuntimeConfig(binding, { operation: "config.set", key: " " })
    ).rejects.toThrow("key")
    await expect(
      mutateRuntimeConfig(binding, { operation: "config.patch", changes: [] })
    ).rejects.toThrow("change")
    expect(invoke).not.toHaveBeenCalled()
    await mutateRuntimeConfig(binding, {
      operation: "config.set",
      key: "transports.http.mcp.port",
      value: "1",
      expected_revision: 2,
    })
    expect(invoke).toHaveBeenCalledWith("desktop_config_mutate", {
      input: {
        operation: "config.set",
        key: "transports.http.mcp.port",
        value: "1",
        expected_revision: 2,
      },
      confirmed: true,
      expected_target_id: "target_a",
      expected_generation: 4,
      expected_run_id: "run_a",
    })
  })

  it("requires the exact destructive literals and verifies the target in receipts", async () => {
    const native = { targetId: "target_a", generation: 4, state: "stopped" as const }
    await expect(
      initializeRuntimeConfig(native, { force: true, confirmation: "reinit" })
    ).rejects.toThrow(REINITIALIZE_CONFIRMATION)
    await expect(resetRuntimeConfig(native, "delete")).rejects.toThrow(
      DELETE_CONFIGURATION_CONFIRMATION
    )
    expect(invoke).not.toHaveBeenCalled()
    invoke.mockResolvedValueOnce({
      target_id: "target_a",
      configured: true,
      state: "stopped",
      runtime_sync_pending: false,
      token_delivered: true,
    })
    await expect(
      initializeRuntimeConfig(native, {
        force: true,
        confirmation: REINITIALIZE_CONFIRMATION,
      })
    ).resolves.toMatchObject({ token_delivered: true })
    invoke.mockResolvedValueOnce({
      target_id: "target_other",
      configured: false,
      state: "missing",
    })
    await expect(
      resetRuntimeConfig(native, DELETE_CONFIGURATION_CONFIRMATION)
    ).rejects.toThrow("not verified")
    invoke.mockResolvedValueOnce({
      target_id: "target_a",
      configured: false,
      state: "missing",
    })
    await expect(
      resetRuntimeConfig(native, DELETE_CONFIGURATION_CONFIRMATION)
    ).resolves.toEqual({ target_id: "target_a", configured: false, state: "missing" })
  })

  it("rejects an initialization receipt that includes the token", async () => {
    invoke.mockResolvedValue({
      target_id: "target_a",
      configured: true,
      state: "stopped",
      runtime_sync_pending: false,
      token_delivered: true,
      mcp_token: "mcp_leak",
    })
    await expect(
      initializeRuntimeConfig(
        { targetId: "target_a", generation: 1, state: "stopped" },
        { force: false }
      )
    ).rejects.toThrow("credential")
  })
})
