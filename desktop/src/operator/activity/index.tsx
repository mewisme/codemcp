import { RefreshCw } from "lucide-react"
import { useCallback, useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { Workspace } from "@/lib/runtime-domain"
import type { DesktopOperatorState } from "@/native/operator"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperatorState,
} from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"
import { createWorkspaceManagementClient } from "@/workspace-management/client"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../../shell/page-header-actions"
import { useStatusToast } from "../../shell/use-status-toast"
import { ActivityDomainPanel } from "./domain-panel"
import { ActivityEventExplorer } from "./event-explorer"
import {
  type JournalFilters,
  queryHistory,
  useActivityJournal,
} from "./journal"
import { RuntimeLogsInspector } from "./logs-inspector"
import { StreamItems } from "./stream-items"

export interface DesktopActivityPageProps {
  targetId?: string
  switchGeneration?: number
  connection: DesktopConnectionSnapshot
  workspaceId?: string
  query?: (
    input: {
      limit: number
      workspace?: string
      cursor?: string
      level?: string
      source?: string
      grep?: string
    },
    expectedTargetId?: string,
    expectedGeneration?: number,
    expectedRunId?: string
  ) => Promise<unknown>
  readOperator?: () => Promise<DesktopOperatorState>
  readCallDetail?: (callId: string, workspaceId: string) => Promise<unknown>
  onWorkspaceChange?: (workspaceId: string) => void
  selectedEventKey?: string | null
  linkedToolCall?: { callId: string; tool: string; workspaceId: string }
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
  onWorkspaceChange,
  selectedEventKey,
  linkedToolCall,
  onSelectEvent,
  activeTab: controlledTab,
  onTabChange,
}: DesktopActivityPageProps) {
  const [localSelected, setLocalSelected] = useState<string | null>(null)
  const [localTab, setLocalTab] = useState<ActivityTab>("runtime")
  const [localWorkspaceId, setLocalWorkspaceId] = useState<string | null>(null)
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const [workspaceState, setWorkspaceState] = useState<{
    binding: string
    workspaces: Workspace[]
    error: string
  } | null>(null)
  const [filters, setFilters] = useState<JournalFilters>({
    level: "",
    source: "",
    grep: "",
  })
  const selectedKey = onSelectEvent ? (selectedEventKey ?? null) : localSelected
  const selectEvent = onSelectEvent ?? setLocalSelected
  const tab = controlledTab ?? localTab
  const active = Boolean(
    targetId &&
    connection.phase === "connected" &&
    connection.control_connected &&
    connection.target_id === targetId
  )
  const bound = Boolean(
    active &&
    connection.run_id &&
    Number.isSafeInteger(switchGeneration) &&
    (switchGeneration ?? -1) >= 0
  )
  const binding = JSON.stringify([
    targetId,
    switchGeneration,
    connection.run_id,
  ])
  const known = bound && workspaceState?.binding === binding
  const workspaces = known ? workspaceState.workspaces : []
  const requestedWorkspaceId = onWorkspaceChange
    ? (workspaceId ?? "")
    : (localWorkspaceId ?? workspaceId ?? "")
  const selectedWorkspaceId = workspaces.some(
    (workspace) => workspace.id === requestedWorkspaceId
  )
    ? requestedWorkspaceId
    : undefined
  const scopeReady = !requestedWorkspaceId || Boolean(selectedWorkspaceId)
  useEffect(() => {
    if (!bound) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) setWorkspaceState(null)
    })
    const client = createWorkspaceManagementClient({
      targetId: targetId ?? "",
      generation: switchGeneration,
      runId: connection.run_id ?? "",
    })
    void client.list().then(
      (items) => {
        if (cancelled) return
        setWorkspaceState({
          binding,
          workspaces: Array.isArray(items)
            ? items.filter(
                (item) =>
                  typeof item.id === "string" &&
                  item.id.trim() &&
                  typeof item.path === "string"
              )
            : [],
          error: "",
        })
      },
      (cause) => {
        if (cancelled) return
        setWorkspaceState({
          binding,
          workspaces: [],
          error: cause instanceof Error ? cause.message : String(cause),
        })
      }
    )
    return () => {
      cancelled = true
    }
  }, [
    bound,
    binding,
    targetId,
    switchGeneration,
    connection.run_id,
    workspaceRevision,
  ])
  const readCallDetail = useCallback(
    (callId: string, eventWorkspaceId: string) =>
      !bound || !eventWorkspaceId
        ? Promise.reject(
            new Error("Activity event workspace or runtime is unavailable")
          )
        : injectedReadDetail
          ? injectedReadDetail(callId, eventWorkspaceId)
          : invokeDesktopRuntimeOperation<unknown>(
              "activity.view",
              { call_id: callId, workspace_id: eventWorkspaceId },
              false,
              targetId,
              switchGeneration,
              connection.run_id ?? undefined
            ),
    [injectedReadDetail, bound, targetId, switchGeneration, connection.run_id]
  )
  const cancelCall = useCallback(
    (callId: string, eventWorkspaceId: string) =>
      !bound || !eventWorkspaceId
        ? Promise.reject(
            new Error("Activity event workspace or runtime is unavailable")
          )
        : invokeDesktopRuntimeOperation<unknown>(
            "activity.cancel",
            { call_id: callId, workspace_id: eventWorkspaceId },
            true,
            targetId,
            switchGeneration,
            connection.run_id ?? undefined
          ),
    [bound, targetId, switchGeneration, connection.run_id]
  )
  function changeWorkspace(next: string) {
    selectEvent(null)
    if (onWorkspaceChange) onWorkspaceChange(next)
    else setLocalWorkspaceId(next)
  }
  function changeTab(next: ActivityTab) {
    setLocalSelected(null)
    if (onTabChange) onTabChange(next)
    else setLocalTab(next)
  }
  const {
    events,
    visibleLimit,
    loading,
    error,
    operator,
    gapNotice,
    historyGap,
    omitted,
    more,
    loadMore,
    setRevision,
  } = useActivityJournal({
    targetId,
    switchGeneration,
    connection: scopeReady
      ? connection
      : { ...connection, control_connected: false },
    workspaceId: selectedWorkspaceId,
    filters,
    query,
    readOperator,
  })
  const streams = scopeReady ? (operator?.streams ?? {}) : {}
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
  const runtimeEvents = scopeReady
    ? events.filter(
        (event) =>
          (!selectedWorkspaceId ||
            event.workspace_id === selectedWorkspaceId) &&
          !event.event.trim().toLowerCase().startsWith("tool.call.")
      )
    : []
  return (
    <section
      aria-label="Desktop activity"
      className="@container/activity flex h-full min-h-0 min-w-0 flex-col gap-4 overflow-hidden"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label
          htmlFor="activity-workspace-scope"
          className="text-sm font-medium"
        >
          Workspace scope
        </label>
        <Select
          value={selectedWorkspaceId ?? "all"}
          onValueChange={(value) =>
            changeWorkspace(value === "all" ? "" : value)
          }
          disabled={!known || Boolean(workspaceState?.error)}
        >
          <SelectTrigger
            id="activity-workspace-scope"
            aria-label="Activity workspace scope"
            className="max-w-full min-w-52 sm:w-80"
          >
            <SelectValue placeholder="All workspaces" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value="all">All workspaces</SelectItem>
              {workspaces.map((workspace) => (
                <SelectItem key={workspace.id} value={workspace.id}>
                  {workspace.path || workspace.id}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="Refresh workspace list"
          title="Refresh workspace list"
          disabled={!bound}
          onClick={() => setWorkspaceRevision((value) => value + 1)}
        >
          <RefreshCw />
        </Button>
        {!known && bound && (
          <span role="status" className="text-xs text-muted-foreground">
            Loading workspaces…
          </span>
        )}
        {known && workspaceState.error && (
          <span role="status" className="text-xs text-destructive">
            Cannot list workspaces: {workspaceState.error}
          </span>
        )}
        {known &&
          !workspaceState.error &&
          requestedWorkspaceId &&
          !selectedWorkspaceId && (
            <span role="status" className="text-xs text-destructive">
              Workspace not registered on this runtime. Select a known
              workspace.
            </span>
          )}
        {!requestedWorkspaceId && (
          <span className="text-xs text-muted-foreground">
            Select a registered workspace and connected runtime for scoped
            records. Global logs and streams remain available.
          </span>
        )}
      </div>
      {tab !== "executions" && tab !== "processes" && tab !== "completions" && (
        <DesktopPageHeaderActions>
          <DesktopPageActionTooltip label="Refresh activity">
            <DesktopPageActionButton
              size="sm"
              variant="outline"
              aria-label="Refresh activity"
              title="Refresh activity"
              disabled={!active || loading}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCw data-icon="inline-start" />
              <span data-desktop-action-label>Refresh activity</span>
            </DesktopPageActionButton>
          </DesktopPageActionTooltip>
        </DesktopPageHeaderActions>
      )}
      <Tabs
        value={tab}
        onValueChange={(value) => changeTab(value as ActivityTab)}
        className="min-h-0 min-w-0 flex-1 gap-4 overflow-hidden"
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
        <TabsContent
          value="runtime"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <RuntimeLogsInspector
            key={JSON.stringify([
              targetId,
              switchGeneration,
              connection.run_id,
              active,
            ])}
            binding={{
              targetId,
              generation: switchGeneration,
              runId: connection.run_id ?? undefined,
              connected: active,
            }}
          />
          <div
            className="my-3 flex min-w-0 flex-wrap items-center gap-2"
            aria-label="Canonical Go log filters"
          >
            <Select
              value={filters.level || "all"}
              onValueChange={(level) => {
                selectEvent(null)
                setFilters((previous) => ({
                  ...previous,
                  level: level === "all" ? "" : level,
                }))
              }}
            >
              <SelectTrigger aria-label="Minimum log level" className="w-36">
                <SelectValue placeholder="All levels" />
              </SelectTrigger>
              <SelectContent>
                {["all", "debug", "info", "warn", "error"].map((level) => (
                  <SelectItem key={level} value={level}>
                    {level === "all" ? "All levels" : level}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label="Filter log source on Go"
              className="min-w-32 flex-1"
              value={filters.source}
              maxLength={128}
              placeholder="Source (Go)…"
              onChange={(event) => {
                selectEvent(null)
                setFilters((previous) => ({
                  ...previous,
                  source: event.target.value,
                }))
              }}
            />
            <Input
              aria-label="Search canonical Go logs"
              className="min-w-32 flex-[2]"
              value={filters.grep}
              maxLength={256}
              placeholder="Search Go journal…"
              onChange={(event) => {
                selectEvent(null)
                setFilters((previous) => ({
                  ...previous,
                  grep: event.target.value,
                }))
              }}
            />
          </div>
          {(omitted > 0 || historyGap) && (
            <p
              role="status"
              className="mb-3 rounded-md border p-2 text-xs text-muted-foreground"
            >
              {omitted > 0
                ? `${omitted} oversized log entries omitted from bounded history. `
                : ""}
              {historyGap}
            </p>
          )}
          <ActivityEventExplorer
            events={runtimeEvents}
            visibleLimit={visibleLimit}
            loading={loading}
            canLoadMore={more}
            onLoadMore={() => void loadMore()}
            historyNotice={historyGap || undefined}
            selectedKey={selectedKey}
            onSelect={selectEvent}
            surface="runtime"
          />
        </TabsContent>
        <TabsContent
          value="processes"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <ActivityDomainPanel
            key={JSON.stringify([
              targetId,
              switchGeneration,
              connection.run_id,
              selectedWorkspaceId,
            ])}
            type="processes"
            binding={{
              targetId,
              generation: switchGeneration,
              runId: connection.run_id ?? undefined,
              workspaceId: selectedWorkspaceId,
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
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden"
          >
            {(name === "executions" || name === "completions") && (
              <ActivityDomainPanel
                key={JSON.stringify([
                  name,
                  targetId,
                  switchGeneration,
                  connection.run_id,
                  selectedWorkspaceId,
                ])}
                type={name}
                compactWhenEmpty
                binding={{
                  targetId,
                  generation: switchGeneration,
                  runId: connection.run_id ?? undefined,
                  workspaceId: selectedWorkspaceId,
                  connected: active,
                }}
              />
            )}
            <StreamItems
              stream={streams[stream]}
              streamName={stream}
              linkedToolCall={name === "tools" ? linkedToolCall : undefined}
              surface={name}
              workspaceId={selectedWorkspaceId}
              selectedKey={selectedKey}
              onSelect={selectEvent}
              readCallDetail={readCallDetail}
              cancelCall={cancelCall}
              runtimeBindingKey={binding}
              historyBinding={{
                connected: bound,
                targetId,
                generation: switchGeneration,
                runId: connection.run_id ?? undefined,
              }}
            />
          </TabsContent>
        ))}
      </Tabs>
    </section>
  )
}
