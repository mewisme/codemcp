export type DesktopCatalogScope =
  | "Workspaces"
  | "Connections"
  | "Integrations"
  | "Tunnel"
  | "LLM"
  | "Settings"
  | "Prompts"
  | "Upstreams"
  | "Tools"
  | "Completions"
  | "Executions"
  | "Other"

export const SCOPES: readonly DesktopCatalogScope[] = [
  "Workspaces",
  "Connections",
  "Integrations",
  "Tunnel",
  "LLM",
  "Settings",
  "Prompts",
  "Upstreams",
  "Tools",
  "Completions",
  "Executions",
  "Other",
]

export function scopeForOperation(id: string): DesktopCatalogScope {
  if (/^workspace\./.test(id)) return "Workspaces"
  if (/^(network|http|auth|mcp)\./.test(id)) return "Connections"
  if (/^(integration|skill|notification|telegram)\./.test(id))
    return "Integrations"
  if (/^tunnel\./.test(id)) return "Tunnel"
  if (/^llm\./.test(id)) return "LLM"
  if (/^(config|permissions|telemetry)\./.test(id)) return "Settings"
  if (/^prompt\./.test(id)) return "Prompts"
  if (/^upstream\./.test(id)) return "Upstreams"
  if (/^tools\./.test(id)) return "Tools"
  if (/^completion\./.test(id)) return "Completions"
  if (/^(execution|process)\./.test(id)) return "Executions"
  return "Other"
}
