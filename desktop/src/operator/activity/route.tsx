import { useLocation, useNavigate } from "react-router-dom"

import type { ActivityTab, DesktopActivityPageProps } from "./index"
import { DesktopActivityPage } from "./index"
/** Routes detail selections without restarting the journal polling lifecycle. */
export function DesktopActivityRoute(props: DesktopActivityPageProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const params = new URLSearchParams(location.search)
  const requestedTab = params.get("tab")
  const activeTab: ActivityTab =
    requestedTab === "activity" ||
    requestedTab === "tools" ||
    requestedTab === "executions" ||
    requestedTab === "processes" ||
    requestedTab === "completions"
      ? requestedTab
      : "runtime"
  const match = /^\/activity\/events\/([^/]+)$/.exec(location.pathname)
  let selectedKey: string | null = null
  if (match) {
    try {
      selectedKey = decodeURIComponent(match[1])
    } catch {
      selectedKey = null
    }
  }
  const toolKey = /^call:runtime\.tool_calls:(.+)$/.exec(selectedKey ?? "")
  const linkedToolCall =
    toolKey && toolKey[1].length <= 128
      ? {
          callId: toolKey[1],
          tool: (params.get("tool") ?? "").slice(0, 128),
          workspaceId: (params.get("workspace_id") ?? "").slice(0, 128),
        }
      : undefined
  function goToEvent(key: string | null, tab = activeTab) {
    const search = new URLSearchParams(location.search)
    if (tab === "runtime") search.delete("tab")
    else search.set("tab", tab)
    navigate({
      pathname: key
        ? `/activity/events/${encodeURIComponent(key)}`
        : "/activity",
      search: search.toString() ? `?${search.toString()}` : "",
    })
  }
  function changeWorkspace(workspaceId: string) {
    const search = new URLSearchParams(location.search)
    if (workspaceId) search.set("workspace_id", workspaceId)
    else search.delete("workspace_id")
    navigate({
      pathname: "/activity",
      search: search.toString() ? `?${search.toString()}` : "",
    })
  }
  return (
    <DesktopActivityPage
      {...props}
      activeTab={activeTab}
      onTabChange={(tab) => goToEvent(null, tab)}
      selectedEventKey={selectedKey}
      linkedToolCall={linkedToolCall}
      onSelectEvent={goToEvent}
      onWorkspaceChange={changeWorkspace}
    />
  )
}
