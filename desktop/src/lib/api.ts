import { browserOperationHeaders } from "@/lib/operations"
import type { StatusOverview, Tool, Workspace } from "@/lib/runtime-domain"
import type {
  WorkspaceContainer,
  ToolCallDetail,
  ExecutionInfo,
  ExecutionSnapshot,
  PromptDefinition,
  ScopedPrompt,
  ProjectContextResult,
  ProjectContextOptions,
  UpstreamServer,
  UpstreamServerStatus,
  UpstreamServerTools,
  UpstreamOAuthStatus,
  UpstreamOAuthLogin,
  UpstreamOAuthSession,
  PublicConfig,
  NetworkInterface,
  TunnelConfig,
  TunnelAdminKeyRequest,
  TunnelAdminKeyStatus,
  TunnelMetadata,
  ManagedTunnelCreateRequest,
  ManagedTunnelUpdateRequest,
  ManagedTunnelUseRequest,
  ManagedTunnelUseResult,
  TunnelStatus,
  CFTunnelStatus,
  CFTunnelProbeResult,
  CFTunnelInstallResult,
  CFTunnelRemoveResult,
  GlobalExecutableResolution,
  ApprovalRequest,
  ApprovalExplainStatus,
  ApprovalExplanationResult,
  LLMCredentialState,
  LLMProvider,
  LLMStatus,
  LLMModelCatalog,
  LLMModelQueryParams,
  LLMProviderConfig,
  LLMProbeResult,
  CompletionRecord,
  AuthStatus,
  AuthRotationResult,
  SettingResult,
  ConfigExportDocument,
  TelegramSetupResult,
  TelemetryStatus,
  LogsSnapshot,
  LogsInfo,
  ProcessInfo,
  TypeSafeStatus,
  IntegrationStatus,
  CodeGraphWorkspaceStatus,
} from "@/lib/api-types"

export type * from "@/lib/api-types"

const adminTokenKey = "cm-admin-token"
try {
  localStorage.removeItem(adminTokenKey)
} catch {
  /* storage may be unavailable */
}
export const adminToken = {
  get: () => sessionStorage.getItem(adminTokenKey) ?? "",
  set: (token: string) => sessionStorage.setItem(adminTokenKey, token),
  clear: () => sessionStorage.removeItem(adminTokenKey),
}
export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

export function adminRequestHeaders(
  path: string,
  method = "GET",
  initial?: HeadersInit
) {
  const headers = browserOperationHeaders(path, method, initial)
  const token = adminToken.get()
  if (token) headers.set("Authorization", `Bearer ${token}`)
  return headers
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = adminRequestHeaders(
    path,
    init?.method ?? "GET",
    init?.headers
  )
  if (init?.body !== undefined && init.body !== null)
    headers.set("Content-Type", "application/json")
  const response = await fetch(path, { ...init, headers })
  const text = response.status === 204 ? "" : await response.text()
  if (!response.ok)
    throw new ApiError(text.trim() || `API ${response.status}`, response.status)
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`Invalid JSON response from ${path}`)
  }
}

export const adminApi = {
  health: () => api<{ ok: boolean; auth_enabled: boolean }>("/api/health"),
  status: () => api<StatusOverview>("/api/status"),
  doctor: () => api<Record<string, unknown>>("/api/doctor"),
  about: () => api<Record<string, unknown>>("/api/about"),
  runtimeAction: (
    action: "up" | "down" | "restart",
    scope: "user" | "system" = "user"
  ) =>
    api<Record<string, unknown>>(`/api/runtime/${action}`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  logs: (
    options: {
      tail?: number
      all?: boolean
      level?: string
      component?: string
      workspace?: string
      grep?: string
    } = {}
  ) => {
    const query = new URLSearchParams()
    if (options.tail !== undefined) query.set("tail", String(options.tail))
    if (options.all !== undefined) query.set("all", String(options.all))
    if (options.level) query.set("level", options.level)
    if (options.component) query.set("components", options.component)
    if (options.workspace) query.set("workspace", options.workspace)
    if (options.grep) query.set("grep", options.grep)
    const suffix = query.size ? `?${query}` : ""
    return api<LogsSnapshot>(`/api/logs${suffix}`)
  },
  followLogs: (
    options: {
      tail?: number
      all?: boolean
      level?: string
      component?: string
      workspace?: string
      grep?: string
    } = {}
  ) => {
    const query = new URLSearchParams()
    if (options.tail !== undefined) query.set("tail", String(options.tail))
    if (options.all !== undefined) query.set("all", String(options.all))
    if (options.level) query.set("level", options.level)
    if (options.component) query.set("components", options.component)
    if (options.workspace) query.set("workspace", options.workspace)
    if (options.grep) query.set("grep", options.grep)
    const suffix = query.size ? `?${query}` : ""
    return api<LogsSnapshot>(`/api/logs/follow${suffix}`)
  },
  logsInfo: () => api<LogsInfo>("/api/logs/info"),
  clearLogs: () => api<{ cleared: boolean }>("/api/logs", { method: "DELETE" }),
  telemetry: () => api<TelemetryStatus>("/api/telemetry"),
  setTelemetry: (enabled: boolean) =>
    api<TelemetryStatus>(`/api/telemetry/${enabled ? "enable" : "disable"}`, {
      method: "POST",
    }),
  configPath: () => api<Record<string, unknown>>("/api/config/path"),
  verifyConfig: () => api<Record<string, unknown>>("/api/config/verify"),
  authStatus: () => api<AuthStatus>("/api/auth"),
  authAction: (
    scope: "mcp" | "admin",
    action: "rotate" | "enable" | "disable"
  ) =>
    api<AuthStatus | AuthRotationResult>(`/api/auth/${scope}/${action}`, {
      method: "POST",
    }),
  settings: (prefix = "", query = "") => {
    const values = new URLSearchParams()
    if (prefix.trim()) values.set("prefix", prefix.trim())
    if (query.trim()) values.set("query", query.trim())
    return api<SettingResult[]>(
      `/api/settings${values.size ? `?${values}` : ""}`
    )
  },
  setting: (key: string) =>
    api<SettingResult>(`/api/settings/${encodeURIComponent(key)}`),
  setSetting: (key: string, value: string, action = "set") =>
    api<SettingResult>(`/api/settings/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({
        Action: action,
        Value: value,
        SecretSource: "browser-protected-input",
      }),
    }),
  exportSettings: () => api<ConfigExportDocument>("/api/settings/export"),
  notificationStatus: () => api<Record<string, unknown>>("/api/notifications"),
  telegramSetup: (token: string, userID: number) =>
    api<TelegramSetupResult>("/api/telegram/setup", {
      method: "PUT",
      body: JSON.stringify({ token, user_id: userID }),
    }),
  rtkStatus: () => api<IntegrationStatus>("/api/integrations/rtk"),
  rtkAction: (action: "enable" | "disable" | "probe" | "install") =>
    api<IntegrationStatus>(`/api/integrations/rtk/${action}`, {
      method: "POST",
    }),
  rtkGlobal: () =>
    api<GlobalExecutableResolution>("/api/integrations/rtk/global"),
  codeGraphStatus: () => api<IntegrationStatus>("/api/integrations/codegraph"),
  codeGraphAction: (action: "probe" | "install") =>
    api<IntegrationStatus>(`/api/integrations/codegraph/${action}`, {
      method: "POST",
    }),
  codeGraphGlobal: () =>
    api<GlobalExecutableResolution>("/api/integrations/codegraph/global"),
  typeSafeStatus: () => api<TypeSafeStatus>("/api/integrations/typesafe"),
  typeSafeAction: (action: "enable" | "disable" | "probe") =>
    api<TypeSafeStatus | Record<string, unknown>>(
      `/api/integrations/typesafe/${action}`,
      { method: "POST" }
    ),
  activityCall: (callID: string) =>
    api<ToolCallDetail>(`/api/activity/${encodeURIComponent(callID)}`),
  networkInterfaces: () => api<NetworkInterface[]>("/api/network/interfaces"),
  config: () => api<PublicConfig>("/api/config"),
  saveConfig: (config: Partial<PublicConfig>) =>
    api<PublicConfig>("/api/config", {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  workspaces: () => api<Workspace[]>("/api/workspaces"),
  workspace: (id: string) =>
    api<Workspace>(`/api/workspaces/${encodeURIComponent(id)}`),
  registerWorkspace: (path: string) =>
    api<Workspace>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  removeWorkspace: (id: string) =>
    api<void>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  purgeWorkspace: (id: string) =>
    api<Workspace>(`/api/workspaces/${encodeURIComponent(id)}/purge`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    }),
  relocateWorkspace: (id: string, path: string, resolution = "") =>
    api<Workspace>(`/api/workspaces/${encodeURIComponent(id)}/relocate`, {
      method: "POST",
      body: JSON.stringify({ path, resolution }),
    }),
  workspaceAccess: (id: string) =>
    api<string[]>(`/api/workspaces/${encodeURIComponent(id)}/access`),
  addWorkspaceAccess: (id: string, path: string) =>
    api<Workspace>(`/api/workspaces/${encodeURIComponent(id)}/access`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  removeWorkspaceAccess: (id: string, path: string) =>
    api<Workspace>(`/api/workspaces/${encodeURIComponent(id)}/access`, {
      method: "DELETE",
      body: JSON.stringify({ path }),
    }),
  workspaceContainers: () =>
    api<WorkspaceContainer[]>("/api/workspace-containers"),
  workspaceContainer: (id: string) =>
    api<WorkspaceContainer>(
      `/api/workspace-containers/${encodeURIComponent(id)}`
    ),
  createWorkspaceContainer: (name: string) =>
    api<WorkspaceContainer>("/api/workspace-containers", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  renameWorkspaceContainer: (id: string, name: string) =>
    api<WorkspaceContainer>(
      `/api/workspace-containers/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ name }) }
    ),
  removeWorkspaceContainer: (id: string) =>
    api<void>(`/api/workspace-containers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  workspaceContainersForWorkspace: (id: string) =>
    api<WorkspaceContainer[]>(
      `/api/workspaces/${encodeURIComponent(id)}/containers`
    ),
  addWorkspaceContainers: (id: string, containerIDs: string[]) =>
    api<WorkspaceContainer[]>(
      `/api/workspaces/${encodeURIComponent(id)}/containers`,
      { method: "POST", body: JSON.stringify({ container_ids: containerIDs }) }
    ),
  removeWorkspaceContainers: (id: string, containerIDs: string[]) =>
    api<WorkspaceContainer[]>(
      `/api/workspaces/${encodeURIComponent(id)}/containers`,
      {
        method: "DELETE",
        body: JSON.stringify({ container_ids: containerIDs }),
      }
    ),
  prompts: (workspaceID = "") =>
    api<ScopedPrompt[]>(
      `/api/prompts?workspace_id=${encodeURIComponent(workspaceID)}`
    ),
  prompt: (name: string, workspaceID = "") =>
    api<ScopedPrompt>(
      `/api/prompts/${encodeURIComponent(name)}?workspace_id=${encodeURIComponent(workspaceID)}`
    ),
  createPrompt: (
    scope: "global" | "workspace",
    workspaceID: string,
    definition: PromptDefinition
  ) =>
    api<ScopedPrompt>("/api/prompts", {
      method: "POST",
      body: JSON.stringify({ scope, workspace_id: workspaceID, definition }),
    }),
  updatePrompt: (
    name: string,
    workspaceID: string,
    definition: PromptDefinition
  ) =>
    api<ScopedPrompt>(
      `/api/prompts/${encodeURIComponent(name)}?workspace_id=${encodeURIComponent(workspaceID)}`,
      { method: "PUT", body: JSON.stringify(definition) }
    ),
  deletePrompt: (name: string, workspaceID: string) =>
    api<{ deleted: boolean }>(
      `/api/prompts/${encodeURIComponent(name)}?workspace_id=${encodeURIComponent(workspaceID)}`,
      { method: "DELETE" }
    ),
  workspaceContext: (id: string, options: ProjectContextOptions = {}) => {
    const query = new URLSearchParams()
    if (options.path?.trim()) query.set("path", options.path.trim())
    if (options.include_git !== undefined)
      query.set("include_git", String(options.include_git))
    if (options.include_memory !== undefined)
      query.set("include_memory", String(options.include_memory))
    if (options.include_skills !== undefined)
      query.set("include_skills", String(options.include_skills))
    const suffix = query.size ? `?${query}` : ""
    return api<ProjectContextResult>(
      `/api/workspaces/${encodeURIComponent(id)}/context${suffix}`
    )
  },
  workspaceExecutions: (id: string, limit = 50) =>
    api<ExecutionInfo[]>(
      `/api/workspaces/${encodeURIComponent(id)}/executions?limit=${limit}`
    ),
  workspaceExecution: (id: string, executionID: string) =>
    api<ExecutionSnapshot>(
      `/api/workspaces/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionID)}`
    ),
  workspaceProcesses: (id: string) =>
    api<ProcessInfo[]>(`/api/workspaces/${encodeURIComponent(id)}/processes`),
  workspaceProcess: (id: string, processID: string) =>
    api<ProcessInfo>(
      `/api/workspaces/${encodeURIComponent(id)}/processes/${encodeURIComponent(processID)}`
    ),
  clearWorkspaceProcess: (id: string, processID: string) =>
    api<{ deleted: boolean }>(
      `/api/workspaces/${encodeURIComponent(id)}/processes/${encodeURIComponent(processID)}`,
      { method: "DELETE" }
    ),
  codeGraphWorkspace: (id: string, path = "") =>
    api<CodeGraphWorkspaceStatus>(
      `/api/workspaces/${encodeURIComponent(id)}/integrations/codegraph${path ? `?path=${encodeURIComponent(path)}` : ""}`
    ),
  codeGraphWorkspaceAction: (id: string, action: "init" | "sync", path = "") =>
    api<CodeGraphWorkspaceStatus>(
      `/api/workspaces/${encodeURIComponent(id)}/integrations/codegraph/${action}${path ? `?path=${encodeURIComponent(path)}` : ""}`,
      { method: "POST" }
    ),
  tools: () => api<Tool[]>("/api/tools"),
  upstream: () => api<UpstreamServer[]>("/api/upstream"),
  upstreamServer: (id: string) =>
    api<UpstreamServer>(`/api/upstream/${encodeURIComponent(id)}`),
  addUpstream: (server: UpstreamServer) =>
    api<UpstreamServer>("/api/upstream", {
      method: "POST",
      body: JSON.stringify(server),
    }),
  updateUpstream: (id: string, server: UpstreamServer) =>
    api<UpstreamServer>(`/api/upstream/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(server),
    }),
  removeUpstream: (id: string) =>
    api<void>(`/api/upstream/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setUpstreamEnabled: (id: string, enabled: boolean) =>
    api<UpstreamServer>(
      `/api/upstream/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`,
      { method: "POST" }
    ),
  upstreamStatus: (id: string, refresh = true) =>
    api<UpstreamServerStatus>(
      `/api/upstream/${encodeURIComponent(id)}/status?refresh=${refresh}`
    ),
  upstreamTools: (id: string, refresh = false) =>
    api<UpstreamServerTools>(
      `/api/upstream/${encodeURIComponent(id)}/tools?refresh=${refresh}`
    ),
  upstreamOAuthStatus: (id: string) =>
    api<UpstreamOAuthStatus>(
      `/api/upstream/${encodeURIComponent(id)}/auth/status`
    ),
  beginUpstreamOAuth: (id: string, request: UpstreamOAuthLogin) =>
    api<UpstreamOAuthSession>(
      `/api/upstream/${encodeURIComponent(id)}/auth/login`,
      { method: "POST", body: JSON.stringify(request) }
    ),
  logoutUpstreamOAuth: (id: string) =>
    api<void>(`/api/upstream/${encodeURIComponent(id)}/auth/logout`, {
      method: "DELETE",
    }),
  tunnel: () => api<TunnelStatus>("/api/tunnel"),
  syncTunnel: () => api<TunnelStatus>("/api/tunnel/sync", { method: "POST" }),
  cfTunnel: () => api<CFTunnelStatus>("/api/integrations/cf"),
  probeCFTunnel: () =>
    api<CFTunnelProbeResult>("/api/integrations/cf/probe", { method: "POST" }),
  installCFTunnel: () =>
    api<CFTunnelInstallResult>("/api/integrations/cf/install", {
      method: "POST",
    }),
  updateCFTunnel: () =>
    api<CFTunnelInstallResult>("/api/integrations/cf/update", {
      method: "POST",
    }),
  removeCFTunnel: () =>
    api<CFTunnelRemoveResult>("/api/integrations/cf", { method: "DELETE" }),
  tunnelConfig: () => api<TunnelConfig>("/api/tunnel/config"),
  clearTunnelRuntimeKey: () =>
    api<unknown>("/api/tunnel/runtime/key", { method: "DELETE" }),
  configureTunnel: (config: TunnelConfig) =>
    api<TunnelStatus>("/api/tunnel", {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  tunnelAdminKey: () => api<TunnelAdminKeyStatus>("/api/tunnel/admin/key"),
  configureTunnelAdminKey: (request: TunnelAdminKeyRequest) =>
    api<TunnelAdminKeyStatus>("/api/tunnel/admin/key", {
      method: "PUT",
      body: JSON.stringify(request),
    }),
  verifyTunnelAdminKey: () =>
    api<TunnelAdminKeyStatus>("/api/tunnel/admin/key", { method: "POST" }),
  removeTunnelAdminKey: () =>
    api<TunnelAdminKeyStatus>("/api/tunnel/admin/key", { method: "DELETE" }),
  managedTunnels: () => api<TunnelMetadata[]>("/api/tunnel/managed"),
  managedTunnel: (id: string) =>
    api<TunnelMetadata>(`/api/tunnel/managed/${encodeURIComponent(id)}`),
  createManagedTunnel: (request: ManagedTunnelCreateRequest) =>
    api<TunnelMetadata>("/api/tunnel/managed", {
      method: "POST",
      body: JSON.stringify(request),
    }),
  updateManagedTunnel: (id: string, request: ManagedTunnelUpdateRequest) =>
    api<TunnelMetadata>(`/api/tunnel/managed/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(request),
    }),
  deleteManagedTunnel: (id: string) =>
    api<TunnelMetadata>(`/api/tunnel/managed/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  useManagedTunnel: (request: ManagedTunnelUseRequest) =>
    api<ManagedTunnelUseResult>("/api/tunnel/managed/use", {
      method: "POST",
      body: JSON.stringify(request),
    }),
  startTunnel: () => api<TunnelStatus>("/api/tunnel", { method: "POST" }),
  stopTunnel: () => api<TunnelStatus>("/api/tunnel", { method: "DELETE" }),
  approvalRequests: (status = "pending", workspaceID = "") => {
    const query = new URLSearchParams({ status })
    if (workspaceID) query.set("workspace_id", workspaceID)
    return api<ApprovalRequest[]>(`/api/requests?${query}`)
  },
  approvalRequest: (id: string) =>
    api<ApprovalRequest>(`/api/requests/${encodeURIComponent(id)}`),
  approveRequest: (id: string, reason = "") =>
    api<ApprovalRequest>(`/api/requests/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  denyRequest: (id: string, reason = "") =>
    api<ApprovalRequest>(`/api/requests/${encodeURIComponent(id)}/deny`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  approvalExplainStatus: () =>
    api<ApprovalExplainStatus>("/api/requests/explain/status"),
  approvalExplanation: (id: string) =>
    api<ApprovalExplanationResult>(
      `/api/requests/${encodeURIComponent(id)}/explanation`
    ),
  explainApproval: (id: string, retry = false) =>
    api<ApprovalExplanationResult>(
      `/api/requests/${encodeURIComponent(id)}/explain`,
      { method: "POST", body: JSON.stringify({ retry }) }
    ),
  approvalGrants: (workspaceID = "") => {
    const query = new URLSearchParams()
    if (workspaceID) query.set("workspace_id", workspaceID)
    return api<ApprovalRequest[]>(
      `/api/requests/grants${query.size ? `?${query}` : ""}`
    )
  },
  revokeApprovalGrant: (id: string) =>
    api<ApprovalRequest>(
      `/api/requests/grants/${encodeURIComponent(id)}/revoke`,
      { method: "POST" }
    ),
  llmStatus: () => api<LLMStatus>("/api/llm/status"),
  llmProviders: () => api<LLMProvider[]>("/api/llm/providers"),
  llmProvider: (id: string) =>
    api<LLMProvider>(`/api/llm/providers/${encodeURIComponent(id)}`),
  addLLMProvider: (id: string, config: LLMProviderConfig) =>
    api<LLMProvider>("/api/llm/providers", {
      method: "POST",
      body: JSON.stringify({ id, config }),
    }),
  configureLLMProvider: (id: string, config: LLMProviderConfig) =>
    api<LLMProvider>(`/api/llm/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ config }),
    }),
  setLLMProviderModel: (id: string, model: string) =>
    api<LLMProvider>(`/api/llm/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ model }),
    }),
  removeLLMProvider: (id: string) =>
    api<{ provider_id: string; removed: boolean }>(
      `/api/llm/providers/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    ),
  selectLLMProvider: (id: string) =>
    api<LLMProvider>(`/api/llm/providers/${encodeURIComponent(id)}/select`, {
      method: "POST",
    }),
  llmModels: (id: string, query: LLMModelQueryParams = {}) => {
    const values = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === "" || value === false) continue
      if (Array.isArray(value))
        value.forEach((item) => values.append(key, String(item)))
      else values.set(key, String(value))
    }
    const suffix = values.size ? `?${values.toString()}` : ""
    return api<LLMModelCatalog>(
      `/api/llm/providers/${encodeURIComponent(id)}/models${suffix}`
    )
  },
  probeLLMProvider: (id: string) =>
    api<LLMProbeResult>(`/api/llm/providers/${encodeURIComponent(id)}/probe`, {
      method: "POST",
    }),
  setLLMCredential: (id: string, apiKey: string) =>
    api<LLMCredentialState>(
      `/api/llm/providers/${encodeURIComponent(id)}/credential`,
      { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }
    ),
  clearLLMCredential: (id: string) =>
    api<LLMCredentialState>(
      `/api/llm/providers/${encodeURIComponent(id)}/credential`,
      { method: "DELETE" }
    ),
  completions: (workspaceID = "", limit = 50) => {
    const query = new URLSearchParams({ limit: String(limit) })
    if (workspaceID) query.set("workspace_id", workspaceID)
    return api<CompletionRecord[]>(`/api/completions?${query}`)
  },
  currentCompletion: (workspaceID: string) =>
    api<CompletionRecord>(
      `/api/completions/current?workspace_id=${encodeURIComponent(workspaceID)}`
    ),
  completion: (id: string) =>
    api<CompletionRecord>(`/api/completions/view/${encodeURIComponent(id)}`),
  completionDoctor: (workspaceID = "") =>
    api<Record<string, unknown>>(
      `/api/completions/doctor${workspaceID ? `?workspace_id=${encodeURIComponent(workspaceID)}` : ""}`
    ),
}
