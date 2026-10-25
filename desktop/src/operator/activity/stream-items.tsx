import type { DesktopOperatorStream } from "@/native/operator"

import { ActivityEventExplorer } from "./event-explorer"
import type { ActivityTab } from "./index"
import type { ActivityEvent } from "./model"
import {
  type StreamHistoryBinding,
  useStreamHistory,
} from "./stream-history"

export function StreamItems({
  stream,
  workspaceId,
  streamName,
  surface,
  selectedKey,
  onSelect,
  readCallDetail,
  cancelCall,
  runtimeBindingKey,
  linkedToolCall,
  historyBinding,
}: {
  stream?: DesktopOperatorStream
  workspaceId?: string
  streamName: string
  surface: Exclude<ActivityTab, "runtime" | "processes">
  selectedKey: string | null
  onSelect: (key: string | null) => void
  readCallDetail: (callId: string, workspaceId: string) => Promise<unknown>
  cancelCall?: (callId: string, workspaceId: string) => Promise<unknown>
  runtimeBindingKey?: string
  linkedToolCall?: { callId: string; tool: string; workspaceId: string }
  historyBinding?: StreamHistoryBinding
}) {
  const history = useStreamHistory(
    streamName,
    workspaceId,
    surface === "activity" || surface === "tools" ? historyBinding : undefined
  )
  const events = (stream?.events ?? []).filter(
    (event) => !workspaceId || event.workspace_id === workspaceId
  )
  // Only allow presentation-safe canonical fields from native payloads.
  const liveItems: ActivityEvent[] = events.map((event) => {
    const text = (value: unknown) =>
      typeof value === "string" ? value : undefined
    const status = text(event.status) ?? text(event.state)
    const tool = text(event.tool)
    return {
      version: 1,
      sequence: typeof event.sequence === "number" ? event.sequence : undefined,
      run_id: streamName,
      time: text(event.time) ?? text(event.timestamp) ?? "",
      level: text(event.level) ?? text(event.status) ?? "info",
      kind: text(event.kind) ?? "stream",
      event:
        text(event.event) ??
        text(event.type) ??
        text(event.name) ??
        text(event.kind) ??
        "Runtime event",
      message: text(event.message) ?? "",
      tool,
      status,
      workspace_id: text(event.workspace_id),
      error: text(event.error),
      component: text(event.agent_id),
      call_id: text(event.call_id),
      execution_id: text(event.execution_id),
      completion_id:
        text(event.completion_id) ??
        (streamName === "runtime.completions" ? text(event.id) : undefined),
      phase: text(event.phase),
      source: text(event.source),
      method: text(event.method),
      duration_ms:
        typeof event.duration_ms === "number" ? event.duration_ms : undefined,
    }
  })
  const liveKeys = new Set(
    liveItems
      .filter((event) => event.call_id)
      .map((event) => `${event.call_id}:${event.phase ?? event.status}`)
  )
  const items: ActivityEvent[] = [
    ...history.events.filter(
      (event) =>
        !event.call_id ||
        !liveKeys.has(`${event.call_id}:${event.phase ?? event.status}`)
    ),
    ...liveItems,
  ]
  // Deep links may outlive the bounded stream. Keep the direct canonical
  // Activity detail read reachable without inventing a request or response.
  if (
    surface === "tools" &&
    linkedToolCall &&
    selectedKey === `call:${streamName}:${linkedToolCall.callId}` &&
    !items.some((event) => event.call_id === linkedToolCall.callId)
  ) {
    items.push({
      version: 1,
      run_id: streamName,
      time: "",
      level: "info",
      kind: "tool_call",
      event: "tool.call.reference",
      message: "Call reference · stream history may have expired.",
      tool: linkedToolCall.tool,
      call_id: linkedToolCall.callId,
      workspace_id: linkedToolCall.workspaceId,
    })
  }
  return (
    <ActivityEventExplorer
      events={items}
      visibleLimit={items.length}
      loading={history.loading}
      canLoadMore={history.hasMore}
      onLoadMore={history.loadMore}
      historyNotice={
        history.error ||
        (stream?.resync_required
          ? "The live event stream was truncated; older retained history may be incomplete."
          : undefined)
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      surface={surface}
      readCallDetail={readCallDetail}
      cancelCall={cancelCall}
      runtimeBindingKey={runtimeBindingKey}
    />
  )
}
