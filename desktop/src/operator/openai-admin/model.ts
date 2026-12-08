import { invoke } from "@tauri-apps/api/core"

import {
  callIntegration,
  type IntegrationBinding,
} from "@/operator/integrations/model"

export type OpenAIAdminBinding = IntegrationBinding
export type BrowserStatus = {
  enabled: boolean
  state: string
  running: boolean
  graphical: boolean
  family: string
  transport: string
  version: string
}
export type ChatGPTStatus = {
  enabled: boolean
  state: string
  surface: string
  authenticated: boolean
  desktopAvailable: boolean
  desktopReady: boolean
  primaryAttached: boolean
  loginInProgress: boolean
  pending: boolean
  maxAgents: number
}
export type TunnelAdminStatus = {
  enabled: boolean
  configured: boolean
  connected: boolean
  id: string
  controlPlaneBaseURL: string
  organizationID: string
  mcpHTTPEnabled: boolean
  runtimeKeyConfigured: boolean
  adminEnabled: boolean
  adminKeyConfigured: boolean
  adminVerified: boolean
  adminRead: boolean
  adminManage: boolean
  adminScope: {
    organization_id: string
    workspace_id: string
    tenant_id: string
  }
}
export type TunnelResource = {
  id: string
  name: string
  description: string
  tenant_ids: string[]
  workspace_ids: string[]
  organization_ids: string[]
}
export type DoctorCheck = { id: string; ok: boolean }
export type DoctorSummary = {
  checks: DoctorCheck[]
  liveVerified: boolean | null
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Go administration response")
  }
  return value as Record<string, unknown>
}
const str = (item: Record<string, unknown>, key: string, limit = 256) =>
  typeof item[key] === "string" ? (item[key] as string).slice(0, limit) : ""
const bool = (item: Record<string, unknown>, key: string) => item[key] === true
const integer = (item: Record<string, unknown>, key: string) =>
  typeof item[key] === "number" &&
  Number.isSafeInteger(item[key]) &&
  (item[key] as number) >= 0
    ? (item[key] as number)
    : 0
const validID = (value: string) =>
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)

export function validateBrowserStatus(value: unknown): BrowserStatus {
  const raw = object(value)
  if (
    typeof raw.enabled !== "boolean" ||
    typeof raw.running !== "boolean" ||
    !["disabled", "unavailable", "available", "running"].includes(
      str(raw, "state")
    )
  ) {
    throw new Error("Invalid browser status from Go")
  }
  return {
    enabled: raw.enabled,
    state: str(raw, "state"),
    running: bool(raw, "running"),
    graphical: bool(raw, "graphical"),
    family: str(raw, "family"),
    transport: str(raw, "transport"),
    version: str(raw, "version"),
  }
}

export function validateChatGPTStatus(value: unknown): ChatGPTStatus {
  const raw = object(value)
  if (
    typeof raw.enabled !== "boolean" ||
    typeof raw.authenticated !== "boolean" ||
    !str(raw, "state") ||
    typeof raw.desktop_host_available !== "boolean"
  ) {
    throw new Error("Invalid ChatGPT Web status from Go")
  }
  return {
    enabled: raw.enabled,
    state: str(raw, "state"),
    surface: str(raw, "surface_provider"),
    authenticated: bool(raw, "authenticated"),
    desktopAvailable: bool(raw, "desktop_host_available"),
    desktopReady: bool(raw, "desktop_profile_ready"),
    primaryAttached: bool(raw, "desktop_primary_attached"),
    loginInProgress: bool(raw, "desktop_login_in_progress"),
    pending: bool(raw, "runtime_pending"),
    maxAgents: integer(raw, "max_agents"),
  }
}

export function validateTunnelStatus(value: unknown): TunnelAdminStatus {
  const raw = object(value)
  const admin = object(raw.Admin)
  const scope = object(admin.Scope)
  const access = object(admin.Access)
  if (
    typeof raw.Enabled !== "boolean" ||
    typeof raw.Configured !== "boolean" ||
    typeof raw.Connected !== "boolean" ||
    typeof admin.Enabled !== "boolean" ||
    typeof admin.KeyConfigured !== "boolean" ||
    typeof admin.Verified !== "boolean"
  ) {
    throw new Error("Invalid Go tunnel administration status")
  }
  return {
    enabled: raw.Enabled,
    configured: raw.Configured,
    connected: raw.Connected,
    id: str(raw, "ID"),
    controlPlaneBaseURL: str(raw, "ControlPlaneBaseURL", 500),
    organizationID: str(raw, "OrganizationID"),
    mcpHTTPEnabled: bool(raw, "MCPHTTPEnabled"),
    runtimeKeyConfigured: bool(raw, "RuntimeKeyConfigured"),
    adminEnabled: admin.Enabled,
    adminKeyConfigured: admin.KeyConfigured,
    adminVerified: admin.Verified,
    adminRead: bool(access, "Read"),
    adminManage: bool(access, "Manage"),
    adminScope: {
      organization_id: str(scope, "organization_id"),
      workspace_id: str(scope, "workspace_id"),
      tenant_id: str(scope, "tenant_id"),
    },
  }
}

export function validateTunnelResource(value: unknown): TunnelResource {
  const raw = object(value)
  const id = str(raw, "id", 128)
  if (!validID(id) || !str(raw, "name"))
    throw new Error("Invalid managed tunnel identity")
  const ids = (key: string) => {
    const input = raw[key]
    if (!Array.isArray(input)) return []
    if (
      input.length > 100 ||
      input.some((value) => typeof value !== "string" || !validID(value))
    ) {
      throw new Error("Invalid managed tunnel scope")
    }
    return input as string[]
  }
  return {
    id,
    name: str(raw, "name"),
    description: str(raw, "description", 1024),
    tenant_ids: ids("tenant_ids"),
    workspace_ids: ids("workspace_ids"),
    organization_ids: ids("organization_ids"),
  }
}

export function validateTunnelList(value: unknown): TunnelResource[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new Error("Invalid managed tunnel inventory")
  }
  const result = value.map(validateTunnelResource)
  if (new Set(result.map((item) => item.id)).size !== result.length) {
    throw new Error("Duplicate managed tunnel identity")
  }
  return result
}
export function validateDoctor(value: unknown): DoctorSummary {
  const raw = object(value)
  if (
    !Array.isArray(raw.checks) ||
    raw.checks.length > 30 ||
    raw.checks.some(
      (item) =>
        !item ||
        typeof item.id !== "string" ||
        !/^[a-z0-9_-]{1,64}$/.test(item.id) ||
        typeof item.ok !== "boolean"
    )
  ) {
    throw new Error("Invalid Go doctor checks")
  }
  return {
    checks: raw.checks.map((item) => ({ id: item.id, ok: item.ok })),
    liveVerified:
      typeof raw.live_verified === "boolean" ? raw.live_verified : null,
  }
}
export const readBrowser = async (binding: OpenAIAdminBinding) =>
  validateBrowserStatus(
    await callIntegration(binding, "integration.browser.status")
  )
export const readChatGPT = async (binding: OpenAIAdminBinding) =>
  validateChatGPTStatus(
    await callIntegration(binding, "integration.chatgpt-web.status")
  )
export const readTunnel = async (binding: OpenAIAdminBinding) =>
  validateTunnelStatus(await callIntegration(binding, "tunnel.status"))
export const readManagedTunnels = async (binding: OpenAIAdminBinding) =>
  validateTunnelList(await callIntegration(binding, "tunnel.list"))

export async function runDoctor(
  binding: OpenAIAdminBinding,
  target: "browser" | "chatgpt-web"
) {
  return validateDoctor(
    await callIntegration(
      binding,
      target === "browser"
        ? "integration.browser.doctor"
        : "integration.chatgpt-web.doctor"
    )
  )
}
export async function runChatGPTAction(
  binding: OpenAIAdminBinding,
  action: "login" | "logout",
  force = false
) {
  return validateChatGPTStatus(
    await callIntegration(
      binding,
      "integration.chatgpt-web." + action,
      action === "logout" ? { Force: force } : {},
      true
    )
  )
}
export async function runTunnelAction(
  binding: OpenAIAdminBinding,
  action:
    | "enable"
    | "disable"
    | "sync"
    | "admin.verify"
    | "admin.remove"
    | "configure",
  input: unknown = {}
) {
  const operations = {
    enable: "tunnel.enable",
    disable: "tunnel.disable",
    sync: "tunnel.sync",
    "admin.verify": "tunnel.admin.key.verify",
    "admin.remove": "tunnel.admin.key.remove",
    configure: "tunnel.configure",
  } as const
  return callIntegration(binding, operations[action], input, true)
}
export async function setTunnelCredential(
  binding: OpenAIAdminBinding,
  kind: "admin" | "runtime",
  credential: string
) {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    !Number.isSafeInteger(binding.generation) ||
    (binding.generation ?? -1) < 0
  )
    throw new Error("Current Go runtime is unavailable")
  if (!credential.trim() || credential.length > 8192) {
    throw new Error("Tunnel credential is empty or too long")
  }
  return invoke("desktop_tunnel_credential_set", {
    kind,
    credential,
    expected_target_id: binding.targetId,
    expected_generation: binding.generation,
    expected_run_id: binding.runId,
  })
}

async function ensureResource(binding: OpenAIAdminBinding, id: string) {
  if (!validID(id)) throw new Error("Invalid tunnel ID")
  const fresh = object(await callIntegration(binding, "tunnel.get", { ID: id }))
  const resource = validateTunnelResource(fresh.Metadata)
  if (resource.id !== id) throw new Error("Managed tunnel selection changed")
  return resource
}
export async function manageTunnel(
  binding: OpenAIAdminBinding,
  action: "create" | "update" | "use" | "delete",
  input: {
    id?: string
    name?: string
    description?: string
    scope?: TunnelAdminStatus["adminScope"]
    /** Explicit acknowledgement that Go may generate and store a runtime key. */
    generateRuntimeKey?: boolean
  }
) {
  if (action === "create") {
    const name = input.name?.trim() ?? ""
    if (!name || name.length > 120) throw new Error("Tunnel name is required")
    const scope = input.scope
    if (!scope || !Object.values(scope).some(Boolean))
      throw new Error("Admin scope is required")
    return callIntegration(
      binding,
      "tunnel.create",
      {
        Request: {
          Name: name,
          Description: input.description ?? "",
          TenantIDs: scope.tenant_id ? [scope.tenant_id] : [],
          WorkspaceIDs: scope.workspace_id ? [scope.workspace_id] : [],
          OrganizationIDs: scope.organization_id ? [scope.organization_id] : [],
        },
      },
      true
    )
  }
  const id = input.id ?? ""
  const existing = await ensureResource(binding, id)
  if (action === "use") {
    return callIntegration(
      binding,
      "tunnel.use",
      {
        ID: existing.id,
        AutoGenerateRuntimeKey: input.generateRuntimeKey === true,
      },
      true
    )
  }
  if (action === "delete") {
    return callIntegration(
      binding,
      "tunnel.delete",
      {
        ID: existing.id,
        ClearConfig: true,
      },
      true
    )
  }
  const name = input.name?.trim() ?? ""
  if (!name || name.length > 120) throw new Error("Tunnel name is required")
  return callIntegration(
    binding,
    "tunnel.update",
    {
      ID: existing.id,
      Request: { Name: name, Description: input.description ?? "" },
    },
    true
  )
}
