import type { Tool } from "@/lib/runtime-domain"

export type { StatusOverview, Tool, Workspace } from "@/lib/runtime-domain"
export type WorkspaceContainer = {
  id: string
  name: string
  workspace_ids?: string[]
}
export type ActivityEvent = {
  sequence?: number
  call_id?: string
  kind: string
  phase?: string
  method?: string
  source?: string
  tool?: string
  workspace_id?: string
  status?: string
  duration_ms?: number
  message?: string
  timestamp: string
}
export type DiagnosticMeta = {
  redacted?: boolean
  truncated?: boolean
}
export type ToolCallDetail = ActivityEvent & {
  request?: unknown
  response?: unknown
  error?: unknown
  diagnostic?: DiagnosticMeta
}
export type ExecutionStatus =
  "running" | "success" | "failed" | "cancelled" | "timed_out" | string
export type ExecutionInfo = {
  id: string
  workspace_id: string
  tool: string
  command: string
  requested_command?: string
  effective_command?: string
  cwd: string
  source?: string
  started_at: string
  finished_at?: string
  status: ExecutionStatus
  exit_code?: number
  timed_out?: boolean
}
export type ExecutionSnapshot = {
  execution: ExecutionInfo
  stdout: string
  stderr: string
  latest_sequence: number
}
export type ExecutionEvent = {
  sequence: number
  type: "output" | "completed" | string
  execution_id: string
  stream?: "stdout" | "stderr" | string
  data?: string
  status?: ExecutionStatus
  exit_code?: number
  timed_out?: boolean
  timestamp: string
}
export type ExecutionFeedEvent = {
  sequence: number
  type: "started" | "output" | "completed" | string
  execution_id: string
  workspace_id: string
  execution?: ExecutionInfo
  stream?: "stdout" | "stderr" | string
  data?: string
  status?: ExecutionStatus
  exit_code?: number
  timed_out?: boolean
  timestamp: string
}
export type ExecutionFeedSnapshot = {
  events: ExecutionFeedEvent[]
  executions: ExecutionInfo[]
  latest_sequence: number
}
export type InstructionSource = {
  provider: string
  kind: "context" | "rules" | "skills" | string
  paths: string[]
  count: number
  enabled: boolean
  loaded: boolean
}
export type PromptDefinition = {
  version: number
  name: string
  description?: string
  arguments?: { name: string; description?: string; required?: boolean }[]
  messages: {
    role: "user" | "assistant"
    content: { type: "text"; text: string }
  }[]
}
export type ScopedPrompt = {
  scope: "global" | "workspace"
  definition: PromptDefinition
}
export type InstructionRule = {
  path: string
  source: string
  patterns?: string[]
  content: string
  always_apply?: boolean
}
export type InstructionSkill = {
  name: string
  description?: string
  path?: string
  source?: string
}
export type InstructionSection = {
  path: string
  kind: string
  source?: string
  content: string
  truncated: boolean
  original_bytes?: number
  loaded_bytes: number
}
export type ProjectContextResult = {
  root: string
  workspace_id: string
  summary: {
    memory_files: {
      path: string
      kind: string
      source?: string
      truncated: boolean
    }[]
    memory_bytes: number
    instruction_bytes: number
    git: {
      skipped?: boolean
      is_repo: boolean
      branch?: string
      commits: number
    }
    rules: number
    skills: number
  }
  instruction_context: {
    root: string
    workspace_id: string
    instructions_text: string
    instruction_bytes: number
    instruction_truncated?: boolean
    rules: InstructionRule[]
    skills: InstructionSkill[]
    sources: InstructionSource[]
    project_memory: {
      sections: InstructionSection[]
      imports?: InstructionSection[]
      total_bytes: number
      budget_bytes: number
      budget_truncated: boolean
    }
    auto_memory: { loaded: boolean; content?: string; bytes: number }
    git: {
      skipped?: boolean
      is_repo: boolean
      root?: string
      branch?: string
      status_short?: string
      recent_commits?: string[]
      error?: string
    }
    environment: Record<string, unknown>
    [key: string]: unknown
  }
}
export type ProjectContextOptions = {
  path?: string
  include_git?: boolean
  include_memory?: boolean
  include_skills?: boolean
}
export type UpstreamAuth = {
  type?: "auto" | "oauth" | "none" | string
  scope?: string
}
export type UpstreamServer = {
  id: string
  name: string
  transport: "http" | "stdio" | string
  enabled: boolean
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  bearer_token_env_var?: string
  auth?: UpstreamAuth
  tool_prefix?: string
  expose?: "all" | "allowlist" | "meta_only" | "none" | string
  tools?: string[]
  disabled_tools?: string[]
  idle_timeout_sec?: number
}
export type UpstreamServerStatus = {
  id: string
  name: string
  enabled: boolean
  transport: string
  auth: string
  health: "unknown" | "connected" | "unreachable" | "disabled" | string
  connected: boolean
  tool_count: number
  expose: string
  proxied_tools: string[]
  last_error?: string
  pid?: number
}
export type UpstreamServerTools = {
  server_id: string
  tools: Tool[]
  proxied_tools: string[]
}
export type UpstreamOAuthStatus = {
  server_id: string
  configured: boolean
  issuer?: string
  resource?: string
  registration?: string
  client_id?: string
  scopes?: string[]
  has_refresh_token: boolean
  expires_at?: string
  expired: boolean
}
export type UpstreamOAuthLogin = {
  redirect_origin: string
  issuer?: string
  client_id?: string
  client_secret_env_var?: string
  client_metadata_url?: string
  scope?: string
}
export type UpstreamOAuthSession = {
  session_id: string
  authorization_url: string
  expires_at: string
}
export type PublicConfig = {
  http: {
    exposure: {
      mode: "none" | "all" | "0.0.0.0" | "interfaces"
      interfaces: string[]
    }
    security: {
      allow_insecure: boolean
      allow_unauthenticated_loopback: boolean
    }
    mcp: {
      enabled: boolean
      port: number
      auth: {
        enabled: boolean
        legacy_bearer: boolean
        token_configured: boolean
      }
    }
    admin: {
      enabled: boolean
      port: number
      auth: {
        enabled: boolean
        token_configured: boolean
      }
    }
  }
  permissions: { allow_dirs: string[] }
  shell: { path: string[] }
  integrations: {
    ponytail: { active: boolean; mode: "lite" | "full" | "ultra" }
    caveman: {
      active: boolean
      mode:
        | "lite"
        | "full"
        | "ultra"
        | "wenyan-lite"
        | "wenyan-full"
        | "wenyan-ultra"
    }
    rtk: { enabled: boolean; path: string }
    codegraph: { enabled: boolean; path: string }
    typesafe: { enabled: boolean; model: string; timeout_ms: number }
  }
}
export type NetworkAddress = {
  address: string
  interface?: string
  scope: "local" | "lan" | "network" | string
}
export type NetworkInterface = { name: string; addresses: NetworkAddress[] }
export type TunnelAdminScope = {
  organization_id?: string
  workspace_id?: string
  tenant_id?: string
}
export type TunnelConfig = {
  enabled: boolean
  id?: string
  api_key?: string
  runtime_key_configured?: boolean
  runtime_key_preview?: string
  admin_key_configured?: boolean
  admin_key_preview?: string
  admin_organization_id?: string
  admin_workspace_id?: string
  admin_tenant_id?: string
  control_plane_base_url?: string
  organization_id?: string
}
export type TunnelAdminKeyRequest = {
  admin_key?: string
  organization_id?: string
  workspace_id?: string
  tenant_id?: string
}
export type TunnelAdminAccess = { read: boolean; manage: boolean }
export type TunnelAdminKeyStatus = {
  enabled?: boolean
  key_configured?: boolean
  key_preview?: string
  configured: boolean
  verified?: boolean
  scope: TunnelAdminScope
  access: TunnelAdminAccess
  tunnels?: number
}
export type TunnelMetadata = {
  id: string
  name: string
  description: string
  creator?: string
  tenant_ids?: string[]
  workspace_ids?: string[]
  organization_ids?: string[]
  request_id?: string
  fetched_at: string
}
export type ManagedTunnelCreateRequest = {
  name: string
  description: string
  tenant_ids?: string[]
  workspace_ids?: string[]
  organization_ids?: string[]
}
export type ManagedTunnelUpdateRequest = {
  name?: string
  description?: string
  tenant_ids?: string[]
  workspace_ids?: string[]
  organization_ids?: string[]
}
export type ManagedTunnelUseRequest = {
  id: string
  runtime_api_key?: string
  auto_generate_runtime_key?: boolean
  project_id?: string
}
export type ManagedTunnelUseResult = {
  metadata: TunnelMetadata
  status: TunnelStatus
}
export type TunnelStatus = {
  provider: "openai" | string
  enabled: boolean
  running: boolean
  ready: boolean
  restarting: boolean
  id?: string
  control_plane_base_url?: string
  organization_id?: string
  started_at?: string
  last_error?: string
  metadata?: TunnelMetadata
  metadata_error?: string
  admin_key_configured?: boolean
  admin_scope?: TunnelAdminScope
}

export type CFTunnelStatus = {
  version?: string
  platform: string
  source: "system" | "managed" | "unavailable" | string
  path?: string
  verified: boolean
  managed_supported: boolean
  managed_installed: boolean
  consumer: string
}
export type CFTunnelProbeResult = { status: CFTunnelStatus; version?: string }
export type CFTunnelInstallResult = {
  status: CFTunnelStatus
  path?: string
  version?: string
  installed: boolean
  already_installed: boolean
}
export type CFTunnelRemoveResult = { status: CFTunnelStatus; removed: boolean }

export type GlobalExecutableResolution = {
  status: IntegrationStatus
  available: boolean
  path?: string
  managed_recommended: boolean
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "consumed"
  | string
export type ApprovalRequest = {
  id: string
  status: ApprovalStatus
  workspace_id: string
  source?: string
  target_tool: string
  arguments?: Record<string, unknown>
  digest?: string
  guard_code?: string
  guard_reason?: string
  title: string
  command?: string
  created_at: string
  expires_at: string
  resolved_at?: string
  resolved_by?: string
  reason?: string
  retry_until?: string
  consumed_at?: string
  runtime_session_grant?: boolean
  grant_expires_at?: string
}

export type ApprovalExplainStatus = {
  mode: "off" | "manual" | "auto" | string
  available: boolean
  active_provider?: string
  model?: string
  configured: boolean
  readiness: string
  reason?: string
}

export type ApprovalExplanation = {
  summary: string
  steps?: string[]
  effects?: string[]
  risk_notes?: string[]
  unknowns?: string[]
  provider_id: string
  model: string
  generated_at: string
}

export type ApprovalExplanationResult = {
  request_id: string
  state: "none" | "pending" | "ready" | "failed" | string
  attempt?: number
  explanation?: ApprovalExplanation
  failure?: string
  updated_at?: string
}

export type LLMCredentialState = {
  provider_id: string
  configured: boolean
  preview: string
}

export type LLMProvider = {
  id: string
  name: string
  protocol: string
  base_url: string
  model?: string
  auth_mode: string
  discovery: string
  core_kind?: string
  core: boolean
  selected: boolean
  configured: boolean
  readiness: string
  reason?: string
  credential: LLMCredentialState
}

export type LLMStatus = {
  active_provider: string
  active: LLMProvider
  providers: LLMProvider[]
}

export type LLMModel = {
  id: string
  name?: string
  canonical_slug?: string
  author?: string
  context_length?: number
  context_length_known?: boolean
  prompt_price?: string
  completion_price?: string
  pricing_known?: boolean
  free?: boolean
  free_known?: boolean
  supported_parameters?: string[]
  input_modalities?: string[]
  output_modalities?: string[]
  capabilities?: string[]
  supports_structured_output?: boolean
  created_at?: string
  modified_at?: string
  max_output_tokens?: number
  ollama?: {
    size_bytes?: number
    digest?: string
    format?: string
    family?: string
    families?: string[]
    parameter_size?: string
    parameter_count?: number
    quantization_level?: string
  }
  rank?: {
    position: number
    kind: string
    source: string
    basis: string
    window?: string
    freshness?: string
    value?: string
  }
  recommendation?: {
    position: number
    task: string
    source: string
    basis: string
    freshness?: string
    share?: number
  }
}

export type LLMModelSort = { field: string; direction: string }
export type LLMModelQueryCapabilities = {
  filters: string[]
  sorts: string[]
  ranks?: string[]
  rank_windows?: string[]
  recommendation: boolean
}

export type LLMModelCatalog = {
  provider_id: string
  total_catalog: number
  matched: number
  offset: number
  limit: number
  returned: number
  has_more: boolean
  models: LLMModel[]
  refreshed: boolean
  sort: LLMModelSort[]
  rank_source?: string
  rank_window?: string
  rank_basis?: string
  rank_freshness?: string
  recommendation_basis?: string
  recommendation_source?: string
  recommendation_freshness?: string
  access_checked?: boolean
  access_checked_at?: string
  access_available?: number
  access_unavailable?: number
  access_unknown?: number
  access_error?: string
  model_access?: Record<
    string,
    {
      state: "available" | "unavailable" | "unknown" | string
      error_category?: string
      reason?: string
      checked_at: string
    }
  >
  query_capabilities: LLMModelQueryCapabilities
}

export type LLMModelQueryParams = {
  search?: string
  id?: string[]
  free?: boolean
  paid?: boolean
  author?: string[]
  min_context?: number
  max_context?: number
  min_prompt_price?: string
  max_prompt_price?: string
  min_completion_price?: string
  max_completion_price?: string
  capability?: string[]
  parameter?: string[]
  input?: string[]
  output?: string[]
  family?: string[]
  format?: string[]
  quantization?: string[]
  min_parameters?: number
  max_parameters?: number
  min_size?: number
  max_size?: number
  created_after?: string
  created_before?: string
  modified_after?: string
  modified_before?: string
  sort?: string[]
  rank?: string
  window?: string
  recommend_for?: string
  offset?: number
  limit?: number
  range?: string
  count?: boolean
  all?: boolean
  refresh?: boolean
  check_access?: boolean
}

export type LLMProviderConfig = {
  name: string
  protocol: "openai" | "anthropic" | string
  base_url: string
  model: string
  auth_mode: "none" | "bearer" | "x-api-key" | string
  discovery: "none" | "openai-models" | "ollama-tags" | string
}

export type LLMProbeResult = {
  provider_id: string
  model?: string
  readiness: string
}
export type ApprovalEvent = {
  sequence?: number
  name: string
  subject: "challenge" | "request" | "grant"
  request_id?: string
  workspace_id: string
  source?: string
  target_tool: string
  status?: ApprovalStatus
  created_at: string
  expires_at: string
  retry_until?: string
  grant_expires_at?: string
  timestamp: string
}

export type CompletionStatus =
  "completed" | "partial" | "blocked" | "cancelled" | string
export type CompletionRecord = {
  id: string
  sequence: number
  agent_id: string
  workspace_id: string
  status: CompletionStatus
  title: string
  summary: string
  source?: string
  supersedes_id?: string
  created_at: string
}
export type CompletionEvent = {
  id: string
  sequence: number
  name: "completion.accepted" | string
  record: CompletionRecord
  timestamp: string
}
export type CompletionSnapshot = {
  latest_sequence: number
  records: CompletionRecord[]
}

export type AuthStatus = {
  mcp_enabled: boolean
  mcp_configured: boolean
  mcp_legacy_bearer: boolean
  admin_enabled: boolean
  admin_configured: boolean
  unauthenticated_loopback: boolean
  cleartext_http: boolean
}

export type AuthRotationResult = {
  token: string
  status: AuthStatus
}

export type SettingFieldSpec = {
  Key: string
  Label: string
  Section?: string
  Description: string
  Details?: string
  Kind: string
  Editable: boolean
  Sensitive: boolean
  Readable?: boolean
  Writable: boolean
  Secret: boolean
  Derived?: boolean
  Clearable: boolean
  DefaultReset?: boolean
  Rotatable?: boolean
  Revealable?: boolean
  Verifiable?: boolean
  Guidance?: string
  ApplicationOwner?: string
  InternalOnly?: boolean
  Virtual?: boolean
  ValueRole?: string
  Presentation?: string
  ConfiguredStateKey?: string
  Selector?: {
    Template?: string
    Resource?: string
    InventoryOwner?: string
    CompletionOwner?: string
    IDValidator?: string
    IDEncoding?: string
  }
  Options?: string[]
  Values?: { value: string; description?: string }[]
  Input?: {
    shape?: string
    item_shape?: string
    min_int?: number
    max_int?: number
    has_min_int?: boolean
    has_max_int?: boolean
  }
}

export type SettingResult = {
  Spec: SettingFieldSpec
  Value: string
  Configured?: boolean
  RuntimeReloaded: boolean
}

export type ConfigExportDocument = {
  FileName: string
  Data: string
}

export type TelegramSetupResult = {
  token: SettingResult
  enabled: boolean
  authorized_users: number[]
}
export type TelemetryStatus = {
  persisted_enabled: boolean
  effective_enabled: boolean
  source: string
  environment_override: boolean
  endpoint_available: boolean
  endpoint_host?: string
  product?: string
  identity_present: boolean
}
export type LogEvent = {
  sequence?: number
  run_id?: string
  timestamp?: string
  level?: string
  component?: string
  name?: string
  message?: string
  workspace_id?: string
  tool?: string
  status?: string
  source?: string
  fields?: { key: string; value: unknown }[]
  [key: string]: unknown
}
export type LogsSnapshot = {
  Events?: LogEvent[]
  events?: LogEvent[]
  Session?: string
  session?: string
  Total?: number
  total?: number
  Truncated?: boolean
  truncated?: boolean
}
export type LogsInfo = {
  Path?: string
  path?: string
  Files?: number
  files?: number
  Bytes?: number
  bytes?: number
}
export type ProcessInfo = {
  id: string
  execution_id?: string
  pid: number
  command: string
  cwd: string
  started_at: string
  running: boolean
  exit_code?: number | null
  signal?: string | null
}
export type TypeSafeStatus = {
  enabled: boolean
  api_key_configured: boolean
  state: string
  model: string
  timeout_ms: number
}
export type IntegrationStatus = Record<string, unknown>
export type CodeGraphWorkspaceStatus = Record<string, unknown>
