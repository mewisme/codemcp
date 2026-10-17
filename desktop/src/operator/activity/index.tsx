import { RefreshCw } from "lucide-react"
import { useCallback, useState } from "react"

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { DesktopOperatorState } from "@/native/operator"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperatorState,
} from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../../shell/page-header-actions"
import { useStatusToast } from "../../shell/use-status-toast"
import { ActivityDomainPanel } from "./domain-panel"
import { ActivityEventExplorer } from "./event-explorer"
import { queryHistory, useActivityJournal } from "./journal"
import { StreamItems } from "./stream-items"

export interface DesktopActivityPageProps {
  targetId?: string
  switchGeneration?: number
  connection: DesktopConnectionSnapshot
  workspaceId?: string
  query?: (
    input: { limit: number; workspace?: string; cursor?: string },
    expectedTargetId?: string,
    expectedGeneration?: number,
    expectedRunId?: string
  ) => Promise<unknown>
  readOperator?: () => Promise<DesktopOperatorState>
  readCallDetail?: (callId: string) => Promise<unknown>
  selectedEventKey?: string | null
  onSelectEvent?: (key: string | null) => void
  activeTab?: ActivityTab
  onTabChange?: (tab: ActivityTab) => void
}

export type ActivityTab =
  "runtime" | "activity" | "tools" | "executions" | "processes" | "completions"
const streamTabs: Record<
  Exclude<ActivityTab, "runtime" | "processes">,
  string
> = {
  activity: "runtime.activity",
  tools: "runtime.tool_calls",
  executions: "runtime.executions",
  completions: "runtime.completions",
}

export function DesktopActivityPage({
  targetId,
  switchGeneration,
  connection,
  workspaceId,
  query = queryHistory,
  readOperator = readDesktopOperatorState,
  readCallDetail: injectedReadDetail,
  selectedEventKey,
  onSelectEvent,
  activeTab: controlledTab,
  onTabChange,
}: DesktopActivityPageProps) {
  const [localSelected, setLocalSelected] = useState<string | null>(null)
  const [localTab, setLocalTab] = useState<ActivityTab>("runtime")
  const selectedKey = onSelectEvent ? (selectedEventKey ?? null) : localSelected
  const selectEvent = onSelectEvent ?? setLocalSelected
  const tab = controlledTab ?? localTab
  const readCallDetail = useCallback(
    (callId: string) =>
      injectedReadDetail
        ? injectedReadDetail(callId)
        : invokeDesktopRuntimeOperation<unknown>(
            "activity.view",
            { call_id: callId },
            false,
            targetId,
            switchGeneration,
            connection.run_id ?? undefined
          ),
    [injectedReadDetail, targetId, switchGeneration, connection.run_id]
  )
  function changeTab(next: ActivityTab) {
    setLocalSelected(null)
    if (onTabChange) onTabChange(next)
    else setLocalTab(next)
  }
  const active = Boolean(
    targetId &&
    connection.phase === "connected" &&
    connection.control_connected &&
    connection.target_id === targetId
  )
  const {
    events,
    visibleLimit,
    loading,
    error,
    operator,
    gapNotice,
    more,
    loadMore,
    setRevision,
  } = useActivityJournal({
    targetId,
    switchGeneration,
    connection,
    workspaceId,
    query,
    readOperator,
  })
  const streams = operator?.streams ?? {}
  const resyncStreams = Object.entries(streamTabs)
    .filter(([, name]) => streams[name]?.resync_required)
    .map(([tab]) => tab)
    .join(", ")
  useStatusToast({
    id: "desktop-activity-query-error",
    message: error ? `Cannot read logs: ${error}` : null,
  })
  useStatusToast({
    id: "desktop-activity-gap",
    message: gapNotice ? `Stream recovery: ${gapNotice}` : null,
    level: "warning",
  })
  useStatusToast({
    id: "desktop-activity-resync",
    message: resyncStreams
      ? `Stream resynchronization required (${resyncStreams}). Recent entries may be incomplete.`
      : null,
    level: "warning",
  })
  // Match the TUI Runtime tab: tool.call.* belongs to the grouped Tool Calls
  // stream, not the general runtime journal view.
  const runtimeEvents = events.filter(
    (event) => !event.event.trim().toLowerCase().startsWith("tool.call.")
  )
  return (
    <section aria-label="Desktop activity" className="flex flex-col gap-4">
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh activity">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh activity"
            title="Refresh activity"
            disabled={!active || loading}
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      <Tabs
        value={tab}
        onValueChange={(value) => changeTab(value as ActivityTab)}
        className="min-w-0 gap-4"
      >
        <TabsList
          variant="line"
          aria-label="Activity sections"
          className="h-auto max-w-full flex-wrap justify-start gap-3"
        >
          <TabsTrigger value="runtime">Runtime</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
          <TabsTrigger value="tools">Tool calls</TabsTrigger>
          <TabsTrigger value="executions">Executions</TabsTrigger>
          <TabsTrigger value="processes">Processes</TabsTrigger>
          <TabsTrigger value="completions">Completions</TabsTrigger>
        </TabsList>
        <TabsContent value="runtime">
          <ActivityEventExplorer
            events={runtimeEvents}
            visibleLimit={visibleLimit}
            loading={loading}
            canLoadMore={more || runtimeEvents.length > visibleLimit}
            onLoadMore={() => void loadMore()}
            selectedKey={selectedKey}
            onSelect={selectEvent}
            surface="runtime"
          />
        </TabsContent>
        <TabsContent value="processes" className="min-w-0">
          <ActivityDomainPanel
            key={JSON.stringify([
              targetId,
              switchGeneration,
              connection.run_id,
              workspaceId,
            ])}
            type="processes"
            binding={{
              targetId,
              generation: switchGeneration,
              runId: connection.run_id ?? undefined,
              workspaceId,
              connected: active,
            }}
          />
        </TabsContent>
        {(
          Object.entries(streamTabs) as [
            Exclude<ActivityTab, "runtime" | "processes">,
            string,
          ][]
        ).map(([name, stream]) => (
          <TabsContent
            key={name}
            value={name}
            className="flex min-w-0 flex-col gap-3"
          >
            {(name === "executions" || name === "completions") && (
              <ActivityDomainPanel
                key={JSON.stringify([
                  name,
                  targetId,
                  switchGeneration,
                  connection.run_id,
                  workspaceId,
                ])}
                type={name}
                binding={{
                  targetId,
                  generation: switchGeneration,
                  runId: connection.run_id ?? undefined,
                  workspaceId,
                  connected: active,
                }}
              />
            )}
            <StreamItems
              stream={streams[stream]}
              streamName={stream}
              surface={name}
              workspaceId={workspaceId}
              selectedKey={selectedKey}
              onSelect={selectEvent}
              readCallDetail={readCallDetail}
            />
          </TabsContent>
        ))}
      </Tabs>
    </section>
  )
}
