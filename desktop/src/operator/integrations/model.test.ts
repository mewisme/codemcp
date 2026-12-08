import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  assertIntegrationBinding,
  callIntegration,
  integrationDefinitions,
  integrationSummary,
  integrationTargetID,
  readIntegration,
  runIntegrationAction,
  validateIntegrationDetail,
} from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const mocked = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "runtime-a",
  generation: 8,
  runId: "run-8",
  connected: true,
}
const rtkStatus = {
  enabled: true,
  source: "system",
  version: "1.0.0",
  verified: true,
  managed_installed: false,
  managed_supported: true,
  path: "/private/path/do-not-display",
}
const codegraphStatus = {
  enabled: true,
  resolution: { source: "system", verified: true, path: "/private" },
  managed_installed: false,
  managed_supported: true,
  pinned_version: "1.0.0",
}
const typesafeStatus = {
  enabled: true,
  api_key_configured: false,
  model: "model",
  timeout_ms: 12000,
  state: "misconfigured",
}
const cfStatus = {
  platform: "linux",
  source: "linked",
  version: "v0.1.1",
  verified: true,
  managed_installed: false,
  managed_supported: false,
  path: "/private",
}

describe("Go-owned integrations", () => {
  beforeEach(() => {
    mocked.mockReset()
  })

  it("refuses unbound or stale operator sessions and preserves full binding", async () => {
    for (const invalid of [
      { ...binding, connected: false },
      { ...binding, targetId: "" },
      { ...binding, generation: undefined },
      { ...binding, runId: "" },
    ])
      expect(() => assertIntegrationBinding(invalid)).toThrow(/binding/)
    mocked.mockResolvedValueOnce(rtkStatus)
    await readIntegration(binding, "rtk")
    expect(mocked).toHaveBeenCalledWith(
      "integration.rtk.status",
      {},
      false,
      "runtime-a",
      8,
      "run-8"
    )
  })

  it("makes unsupported and inspect-only integrations unavailable for arbitrary mutations", async () => {
    for (const id of ["ponytail", "caveman", "fanout", "semantic"] as const) {
      await expect(
        runIntegrationAction(binding, id, "install")
      ).rejects.toThrow(/Unsupported/)
    }
    expect(integrationDefinitions).toHaveLength(9)
    expect(mocked).not.toHaveBeenCalled()
  })

  it("reads and toggles global Karpathy rules through Go configuration", async () => {
    mocked.mockResolvedValueOnce({ Value: "true" })
    expect(await readIntegration(binding, "karpathy")).toMatchObject({ enabled: true, state: "enabled" })
    mocked.mockReset()
    mocked
      .mockResolvedValueOnce({ Value: "true" })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Value: "false" })
    expect(await runIntegrationAction(binding, "karpathy", "disable")).toMatchObject({ enabled: false })
    expect(mocked.mock.calls).toEqual([
      ["config.get", { key: "integrations.karpathy.enabled" }, false, "runtime-a", 8, "run-8"],
      ["config.set", { action: "set", key: "integrations.karpathy.enabled", value: "false", expected_value: "true", check_expected: true }, true, "runtime-a", 8, "run-8"],
      ["config.get", { key: "integrations.karpathy.enabled" }, false, "runtime-a", 8, "run-8"],
    ])
  })

  it("reads Ponytail defaults only through bound, read-only Go config.get", async () => {
    mocked
      .mockResolvedValueOnce({ Value: "false" })
      .mockResolvedValueOnce({ Value: "ultra" })
    expect(await readIntegration(binding, "ponytail")).toMatchObject({
      available: null,
      installed: null,
      enabled: null,
      ponytail: { active: false, defaultMode: "ultra" },
    })
    expect(mocked.mock.calls).toEqual([
      [
        "config.get",
        { key: "integrations.ponytail.active" },
        false,
        "runtime-a",
        8,
        "run-8",
      ],
      [
        "config.get",
        { key: "integrations.ponytail.mode" },
        false,
        "runtime-a",
        8,
        "run-8",
      ],
    ])
    mocked.mockClear()
    await expect(
      readIntegration({ ...binding, connected: false }, "ponytail")
    ).rejects.toThrow(/binding/)
    expect(mocked).not.toHaveBeenCalled()
  })

  it("rejects malformed and session-only Ponytail modes as persisted defaults", async () => {
    for (const [active, mode] of [
      ["false", "review"],
      ["true", "off"],
      ["true", "invalid"],
      ["yes", "full"],
      [null, "lite"],
    ]) {
      mocked.mockReset()
      mocked.mockResolvedValueOnce({ Value: active })
      mocked.mockResolvedValueOnce({ Value: mode })
      await expect(readIntegration(binding, "ponytail")).rejects.toThrow(
        /Invalid Go Ponytail default configuration/
      )
      expect(
        mocked.mock.calls.every(([operation]) => operation === "config.get")
      ).toBe(true)
    }
  })

  it("reads all six Caveman defaults using only the bound Go config.get capability", async () => {
    for (const mode of [
      "lite",
      "full",
      "ultra",
      "wenyan-lite",
      "wenyan-full",
      "wenyan-ultra",
    ]) {
      for (const active of ["true", "false"]) {
        mocked.mockReset()
        mocked
          .mockResolvedValueOnce({ Value: active })
          .mockResolvedValueOnce({ Value: mode })
        const detail = await readIntegration(binding, "caveman")
        expect(detail).toMatchObject({
          enabled: null,
          configured: null,
          available: null,
          installed: null,
          caveman: { active: active === "true", defaultMode: mode },
        })
        expect(detail.ponytail).toBeUndefined()
        expect(mocked.mock.calls).toEqual([
          [
            "config.get",
            { key: "integrations.caveman.active" },
            false,
            "runtime-a",
            8,
            "run-8",
          ],
          [
            "config.get",
            { key: "integrations.caveman.mode" },
            false,
            "runtime-a",
            8,
            "run-8",
          ],
        ])
      }
    }
    mocked.mockReset()
    await expect(
      readIntegration({ ...binding, runId: "" }, "caveman")
    ).rejects.toThrow(/binding/)
    expect(mocked).not.toHaveBeenCalled()
  })

  it("rejects malformed and runtime-only Caveman modes as persisted defaults", async () => {
    for (const [active, mode] of [
      ["true", "off"],
      ["true", "wenyan"],
      ["true", "megacave"],
      ["true", "review"],
      ["true", "FULL"],
      ["true", "invalid"],
      ["yes", "full"],
      [null, "lite"],
      ["false", null],
    ]) {
      mocked.mockReset()
      mocked.mockResolvedValueOnce({ Value: active })
      mocked.mockResolvedValueOnce({ Value: mode })
      await expect(readIntegration(binding, "caveman")).rejects.toThrow(
        /Invalid Go Caveman default configuration/
      )
      expect(mocked.mock.calls.map(([operation]) => operation)).toEqual([
        "config.get",
        "config.get",
      ])
    }
  })

  it("does not convert enabled/configured into ready when canonical Go observation is unknown", () => {
    expect(integrationTargetID("semantic")).toBe("service:approval-explain")
    const stale = integrationSummary("rtk", {
      id: "integration:rtk",
      kind: "integration",
      enabled: true,
      configured: true,
      ready: true,
      stale: true,
      phase: "ready",
      health: "healthy",
    } as never)
    expect(stale).toMatchObject({
      ready: false,
      stale: true,
      enabled: null,
      health: "unknown",
    })
    const fresh = integrationSummary("rtk", {
      id: "integration:rtk",
      kind: "integration",
      enabled: true,
      configured: false,
      ready: false,
      stale: false,
      phase: "unknown",
      health: "unknown",
    } as never)
    expect(fresh).toMatchObject({
      ready: false,
      configured: false,
      enabled: true,
    })
  })

  it("projects bounded scalar fields, no paths or credentials", () => {
    const projected = validateIntegrationDetail("rtk", rtkStatus)
    expect(projected).toMatchObject({
      enabled: true,
      available: true,
      installed: false,
    })
    expect(JSON.stringify(projected)).not.toContain("/private")
    expect(
      validateIntegrationDetail("codegraph", codegraphStatus).available
    ).toBe(true)
    expect(validateIntegrationDetail("typesafe", typesafeStatus)).toMatchObject(
      {
        enabled: true,
        configured: false,
        available: false,
      }
    )
    expect(validateIntegrationDetail("cf-tunnel", cfStatus).available).toBe(
      true
    )
    expect(
      validateIntegrationDetail("cf-tunnel", {
        ...cfStatus,
        cloudflare_quick_url: "https://quick.example.com/mcp",
        cloudflare_managed_url: "https://managed.example.com/mcp",
        cloudflare_managed_id: "tunnel-123",
        cloudflare_managed_host: "managed.example.com",
      }).cloudflare
    ).toEqual({
      quickURL: "https://quick.example.com/mcp",
      managedURL: "https://managed.example.com/mcp",
      managedID: "tunnel-123",
      managedHost: "managed.example.com",
    })
    expect(
      validateIntegrationDetail("cf-tunnel", {
        ...cfStatus,
        cloudflare_quick_url: "http://unsafe.example.com",
        cloudflare_managed_url: "https://managed.example.com/mcp?token=secret",
        cloudflare_managed_host: "bad.example.com/path",
      }).cloudflare
    ).toMatchObject({ quickURL: "", managedURL: "", managedHost: "" })
    expect(() =>
      validateIntegrationDetail("typesafe", { enabled: true })
    ).toThrow(/TypeSafe/)
    expect(() =>
      validateIntegrationDetail("cf-tunnel", { platform: "linux" })
    ).toThrow(/Cloudflare/)
    expect(
      validateIntegrationDetail("semantic", {
        semantic_approval_enabled: true,
        semantic_approval_effective: false,
      })
    ).toMatchObject({ enabled: true, available: false })
  })

  it("invokes RTK enable/install and only CF probe through exact authorized capabilities", async () => {
    mocked.mockResolvedValueOnce(rtkStatus)
    await runIntegrationAction(binding, "rtk", "enable")
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.rtk.enable",
      {},
      true,
      "runtime-a",
      8,
      "run-8"
    )
    mocked.mockResolvedValueOnce({
      status: { ...rtkStatus, managed_installed: true },
      installed: true,
    })
    await expect(
      runIntegrationAction(binding, "rtk", "install")
    ).resolves.toMatchObject({
      outcome: "Managed executable installed and verified by Go",
    })
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.rtk.install",
      {},
      true,
      "runtime-a",
      8,
      "run-8"
    )
    mocked.mockResolvedValueOnce({ status: cfStatus, version: "v0.1.1" })
    await runIntegrationAction(binding, "cf-tunnel", "probe")
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.cf.probe",
      {},
      false,
      "runtime-a",
      8,
      "run-8"
    )
    await expect(
      runIntegrationAction(binding, "cf-tunnel", "install")
    ).rejects.toThrow(/Unsupported/)
  })

  it("never reports success for an unverified managed install and describes PATH resolution without installing", async () => {
    mocked.mockResolvedValueOnce({ status: rtkStatus, installed: true })
    await expect(
      runIntegrationAction(binding, "rtk", "install")
    ).rejects.toThrow(/did not verify the managed executable/)
    mocked.mockResolvedValueOnce({
      status: { ...codegraphStatus, managed_installed: true, resolution: { source: "managed", verified: false } },
      installed: true,
    })
    await expect(
      runIntegrationAction(binding, "codegraph", "install")
    ).rejects.toThrow(/did not verify the managed executable/)
    mocked.mockResolvedValueOnce({ status: rtkStatus, available: false })
    await expect(
      runIntegrationAction(binding, "rtk", "install.global")
    ).resolves.toMatchObject({
      outcome: "No PATH executable found; nothing was installed",
    })
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.rtk.install.global",
      {},
      false,
      "runtime-a",
      8,
      "run-8"
    )
    mocked.mockResolvedValueOnce({ status: codegraphStatus, available: true })
    await expect(
      runIntegrationAction(binding, "codegraph", "install.global")
    ).resolves.toMatchObject({
      outcome: "PATH executable found and verified by Go; nothing was installed",
    })
  })

  it("uses Go config compare-and-set to toggle global CodeGraph configuration", async () => {
    mocked
      .mockResolvedValueOnce({ Value: "false" })
      .mockResolvedValueOnce({ applied: true })
      .mockResolvedValueOnce({ ...codegraphStatus, enabled: true })
    await runIntegrationAction(binding, "codegraph", "enable")
    expect(mocked).toHaveBeenNthCalledWith(
      1,
      "config.get",
      { key: "integrations.codegraph.enabled" },
      false,
      "runtime-a",
      8,
      "run-8"
    )
    expect(mocked).toHaveBeenNthCalledWith(
      2,
      "config.set",
      {
        action: "set",
        key: "integrations.codegraph.enabled",
        value: "true",
        expected_value: "false",
        check_expected: true,
      },
      true,
      "runtime-a",
      8,
      "run-8"
    )
    mocked.mockReset()
    mocked.mockResolvedValueOnce({ Value: "invalid" })
    await expect(
      runIntegrationAction(binding, "codegraph", "enable")
    ).rejects.toThrow(/editable CodeGraph/)
    expect(mocked).toHaveBeenCalledTimes(1)
  })

  it("keeps diagnostics local until the user explicitly requests a provider probe", async () => {
    mocked.mockResolvedValueOnce({
      status: typesafeStatus,
      checks: [
        { id: "configuration", ok: true },
        { id: "credential", ok: false },
      ],
    })
    const result = await runIntegrationAction(binding, "typesafe", "doctor")
    expect(result).toMatchObject({ outcome: "Review local diagnostics" })
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.typesafe.doctor",
      { probe: false },
      false,
      "runtime-a",
      8,
      "run-8"
    )
    mocked.mockResolvedValueOnce({ status: typesafeStatus, provider: {} })
    await runIntegrationAction(binding, "typesafe", "probe")
    expect(mocked).toHaveBeenLastCalledWith(
      "integration.typesafe.probe",
      {},
      false,
      "runtime-a",
      8,
      "run-8"
    )
  })

  it("rejects arbitrary capability names outside the fixed Go contract", async () => {
    mocked.mockResolvedValueOnce({})
    await callIntegration(binding, "integration.rtk.status")
    expect(mocked).toHaveBeenCalledWith(
      "integration.rtk.status",
      {},
      false,
      "runtime-a",
      8,
      "run-8"
    )
  })
})
