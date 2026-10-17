import type { DesktopOperatorStream } from "@/native/operator"

import { ActivityEventExplorer } from "./event-explorer"
import type { ActivityTab } from "./index"
import type { ActivityEvent } from "./model"

export function StreamItems({
  stream,
  workspaceId,
  streamName,
  surface,
  selectedKey,
  onSelect,
  readCallDetail,
}: {
  stream?: DesktopOperatorStream
  workspaceId?: string
  streamName: string
  surface: Exclude<ActivityTab, "runtime" | "processes">
  selectedKey: string | null
  onSelect: (key: string | null) => void
  readCallDetail: (callId: string) => Promise<unknown>
}) {
  const events = (stream?.events ?? []).filter(
    (event) => !workspaceId || event.workspace_id === workspaceId
  )
  // Only allow presentation-safe canonical fields from native payloads.
  const items: ActivityEvent[] = events.slice(-160).map((event) => {
    const text = (value: unknown) =>
      typeof value === "string" ? value : undefined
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
      message: text(event.message) ?? "Live runtime event",
      tool: text(event.tool),
      status: text(event.status) ?? text(event.state),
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
  return (
    <ActivityEventExplorer
      events={items}
      visibleLimit={160}
      loading={false}
      canLoadMore={false}
      onLoadMore={() => {}}
      selectedKey={selectedKey}
      onSelect={onSelect}
      surface={surface}
      readCallDetail={readCallDetail}
    />
  )
}
