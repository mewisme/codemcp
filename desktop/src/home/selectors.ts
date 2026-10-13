import type { StatusOverview, Workspace } from "@/lib/runtime-domain"

import type { HomeInsights } from "./insights"

const activeAgentStates = new Set([
  "running",
  "working",
  "active",
  "starting",
  "resuming",
])
const pendingStatuses = new Set(["pending"])

export function selectHomeDashboard(
  workspaces: Workspace[],
  status: StatusOverview | null,
  insights: HomeInsights,
  connected: boolean,
  overviewError: string
) {
  const available = workspaces.filter((item) => item.available !== false)
  const unavailable = workspaces.filter((item) => item.available === false)
  const activeAgents =
    insights.agents?.filter((agent) =>
      activeAgentStates.has(agent.state.toLowerCase())
    ) ?? []
  const pendingRequests =
    insights.requests?.filter((request) =>
      pendingStatuses.has(request.status.toLowerCase())
    ) ?? []
  const serviceIssues = status
    ? [
        status.tunnel_enabled && !status.tunnel_ready ? "Tunnel" : "",
        status.telegram_enabled && !status.telegram_healthy ? "Telegram" : "",
      ].filter(Boolean)
    : []
  const hasIssues =
    unavailable.length > 0 ||
    serviceIssues.length > 0 ||
    pendingRequests.length > 0
  const importantWorkspaces = [...unavailable, ...available].slice(0, 4)
  const loadError = overviewError || insights.error
  const runtimeStopped = connected && status !== null && !status.runtime_running

  return {
    available,
    unavailable,
    activeAgents,
    pendingRequests,
    serviceIssues,
    hasIssues,
    importantWorkspaces,
    loadError,
    runtimeStopped,
  }
}
