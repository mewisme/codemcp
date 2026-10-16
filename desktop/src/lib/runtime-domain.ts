export type Tool = {
  name: string
  title?: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  annotations?: Record<string, unknown>
}

export type Workspace = {
  id: string
  path: string
  allow_dirs?: string[]
  legacy_ids?: string[]
  available?: boolean
  error?: string
}

export type StatusOverview = {
  runtime_running: boolean
  mcp_http_enabled: boolean
  tunnel_enabled: boolean
  tunnel_configured: boolean
  tunnel_running: boolean
  tunnel_ready: boolean
  tunnel_restarting?: boolean
  tunnel_last_error?: string
  tunnel_poll_failures?: number
  tunnel_poll_error_code?: string
  tunnel_poll_http_status?: number
  tunnel_poll_request_id?: string
  tunnel_poll_last_success?: string
  telegram_enabled: boolean
  telegram_configured: boolean
  telegram_running: boolean
  telegram_healthy: boolean
  telegram_topics_enabled: boolean
  telegram_topics_supported: boolean
  telegram_topics_effective: boolean
  telegram_topics_store_healthy: boolean
  telegram_topics_repairing: boolean
  telegram_topics_error?: string
  logs_mini_app_enabled: boolean
  logs_mini_app_available: boolean
  logs_mini_app_effective: boolean
  typesafe_enabled: boolean
  typesafe_configured: boolean
  typesafe_available: boolean
  semantic_approval_enabled: boolean
  semantic_approval_effective: boolean
}
