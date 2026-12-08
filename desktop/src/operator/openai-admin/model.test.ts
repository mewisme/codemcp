import { invoke } from "@tauri-apps/api/core"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import {
  manageTunnel,
  readBrowser,
  readChatGPT,
  readManagedTunnels,
  readTunnel,
  runChatGPTAction,
  runDoctor,
  runTunnelAction,
  setTunnelCredential,
  validateBrowserStatus,
  validateChatGPTStatus,
  validateDoctor,
  validateTunnelList,
  validateTunnelStatus,
} from "./model"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))

const gateway = vi.mocked(callIntegration)
const native = vi.mocked(invoke)
const binding = {
  targetId: "runtime",
  generation: 3,
  runId: "run_3",
  connected: true,
}
const rawBrowser = {
  enabled: true,
  state: "available",
  graphical: true,
  running: false,
  family: "chromium",
  transport: "local",
  reason: "/home/secrets",
}
const rawWeb = {
  enabled: true,
  state: "ready",
  authenticated: true,
  desktop_host_available: true,
  desktop_profile_ready: true,
  desktop_primary_attached: true,
  surface_provider: "desktop",
  max_agents: 2,
  reason: "private-account",
}
const rawTunnel = {
  Enabled: true,
  Configured: true,
  Connected: false,
  ID: "tun123",
  Admin: {
    Enabled: true,
    KeyConfigured: true,
    Verified: true,
    Scope: { organization_id: "org", workspace_id: "", tenant_id: "" },
    Access: { Read: true, Manage: true },
  },
  RuntimeKeyConfigured: true,
  Status: { LastError: "private" },
}
const resource = {
  id: "tun123",
  name: "Alpha",
  description: "example",
  tenant_ids: [],
  workspace_ids: [],
  organization_ids: ["org"],
}
describe("OpenAI administration contract", () => {
  beforeEach(() => {
    gateway.mockReset()
    native.mockReset()
  })

  it("validates and projects only bounded Go scalar health evidence", () => {
    expect(validateBrowserStatus(rawBrowser)).toMatchObject({
      enabled: true,
      state: "available",
      running: false,
    })
    expect(validateChatGPTStatus(rawWeb)).toMatchObject({
      desktopReady: true,
      authenticated: true,
    })
    expect(validateTunnelStatus(rawTunnel)).toMatchObject({
      enabled: true,
      connected: false,
      adminManage: true,
    })
    expect(JSON.stringify(validateBrowserStatus(rawBrowser))).not.toContain(
      "/home/secrets"
    )
    expect(JSON.stringify(validateChatGPTStatus(rawWeb))).not.toContain(
      "private-account"
    )
    expect(JSON.stringify(validateTunnelStatus(rawTunnel))).not.toContain(
      "private"
    )
    expect(() => validateBrowserStatus({ enabled: true })).toThrow(/browser/)
    expect(() => validateChatGPTStatus({ state: "ready" })).toThrow(/ChatGPT/)
    expect(() => validateTunnelStatus({ Enabled: true })).toThrow(
      /administration/
    )
  })

  it("rejects malformed, path-like and duplicate resources", () => {
    expect(validateTunnelList([resource])).toHaveLength(1)
    expect(() =>
      validateTunnelList([{ ...resource, id: "../private" }])
    ).toThrow(/identity/)
    expect(() => validateTunnelList([resource, resource])).toThrow(/Duplicate/)
    expect(() =>
      validateTunnelList([{ ...resource, organization_ids: ["../wrong"] }])
    ).toThrow(/scope/)
    expect(() => validateTunnelList({ secrets: "bad" })).toThrow(/inventory/)
    expect(
      validateDoctor({
        checks: [{ id: "usable", ok: true, message: "sensitive" }],
      })
    ).toEqual({ checks: [{ id: "usable", ok: true }], liveVerified: null })
  })

  it("does not cause remote effects from status reads or invoke a doctor during page hydration", async () => {
    gateway
      .mockResolvedValueOnce(rawBrowser)
      .mockResolvedValueOnce(rawWeb)
      .mockResolvedValueOnce(rawTunnel)
    await readBrowser(binding)
    await readChatGPT(binding)
    await readTunnel(binding)
    expect(gateway.mock.calls.map((call) => call[1])).toEqual([
      "integration.browser.status",
      "integration.chatgpt-web.status",
      "tunnel.status",
    ])
    expect(gateway.mock.calls.every((call) => call[0] === binding)).toBe(true)
    expect(native).not.toHaveBeenCalled()
  })

  it("keeps browser and ChatGPT doctor explicit and preserves Go authorization/confirmation", async () => {
    gateway.mockResolvedValueOnce({ checks: [{ id: "usable", ok: false }] })
    await runDoctor(binding, "browser")
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "integration.browser.doctor"
    )
    gateway.mockResolvedValueOnce(rawWeb)
    await runChatGPTAction(binding, "logout")
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "integration.chatgpt-web.logout",
      { Force: false },
      true
    )
    gateway.mockResolvedValueOnce(rawTunnel)
    await runTunnelAction(binding, "disable")
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "tunnel.disable",
      {},
      true
    )
  })

  it("invokes privileged one-time key entry only through trusted native command", async () => {
    native.mockResolvedValueOnce({ ok: true })
    await setTunnelCredential(binding, "admin", "example-private-key")
    expect(native).toHaveBeenCalledWith("desktop_tunnel_credential_set", {
      kind: "admin",
      credential: "example-private-key",
      expected_target_id: "runtime",
      expected_generation: 3,
      expected_run_id: "run_3",
    })
    expect(gateway).not.toHaveBeenCalled()
    await expect(
      setTunnelCredential({ ...binding, runId: "" }, "admin", "key")
    ).rejects.toThrow(/unavailable/)
    await expect(setTunnelCredential(binding, "runtime", "")).rejects.toThrow(
      /empty/
    )
    expect(native).toHaveBeenCalledTimes(1)
  })

  it("remote list is explicit and deletion must revalidate the selected remote ID", async () => {
    gateway.mockResolvedValueOnce([resource])
    expect(await readManagedTunnels(binding)).toEqual([resource])
    gateway.mockResolvedValueOnce({ Metadata: resource })
    gateway.mockResolvedValueOnce({ Metadata: resource, Cleared: true })
    await manageTunnel(binding, "delete", { id: "tun123" })
    expect(gateway).toHaveBeenNthCalledWith(2, binding, "tunnel.get", {
      ID: "tun123",
    })
    expect(gateway).toHaveBeenNthCalledWith(
      3,
      binding,
      "tunnel.delete",
      { ID: "tun123", ClearConfig: true },
      true
    )
    gateway.mockReset()
    gateway.mockResolvedValueOnce({ Metadata: { ...resource, id: "swapped" } })
    await expect(
      manageTunnel(binding, "delete", { id: "tun123" })
    ).rejects.toThrow(/selection changed/)
    expect(gateway).toHaveBeenCalledTimes(1)
  })

  it("resource create requires scoped authorization and use delegates key generation to Go", async () => {
    await expect(
      manageTunnel(binding, "create", { name: "New" })
    ).rejects.toThrow(/scope/)
    gateway.mockResolvedValueOnce({ Metadata: resource })
    await manageTunnel(binding, "create", {
      name: "New",
      scope: { organization_id: "org", workspace_id: "", tenant_id: "" },
    })
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "tunnel.create",
      {
        Request: {
          Name: "New",
          Description: "",
          TenantIDs: [],
          WorkspaceIDs: [],
          OrganizationIDs: ["org"],
        },
      },
      true
    )
    gateway.mockResolvedValueOnce({ Metadata: resource })
    gateway.mockResolvedValueOnce({ Metadata: resource })
    await manageTunnel(binding, "use", { id: "tun123" })
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "tunnel.use",
      { ID: "tun123", AutoGenerateRuntimeKey: false },
      true
    )
    gateway.mockResolvedValueOnce({ Metadata: resource })
    gateway.mockResolvedValueOnce({ Metadata: resource })
    await manageTunnel(binding, "use", { id: "tun123", generateRuntimeKey: true })
    expect(gateway).toHaveBeenLastCalledWith(
      binding,
      "tunnel.use",
      { ID: "tun123", AutoGenerateRuntimeKey: true },
      true
    )
  })
})
