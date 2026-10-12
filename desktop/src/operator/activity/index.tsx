import { RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type {
  DesktopOperatorState,
  DesktopOperatorStream,
} from "@/native/operator"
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
import { ActivityEventExplorer } from "./event-explorer"
import {
  type ActivityEvent,
  parseActivityHistory,
  shouldReconcileStream,
  streamRecoveryNotice,
} from "./model"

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

const LIMIT = 100
const MAX_EVENTS = 500
const POLL_INTERVAL_MS = 1250

export type ActivityTab =
  "runtime" | "activity" | "tools" | "executions" | "completions"
const streamTabs: Record<Exclude<ActivityTab, "runtime">, string> = {
  activity: "runtime.activity",
  tools: "runtime.tool_calls",
  executions: "runtime.executions",
  completions: "runtime.completions",
}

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
  return (
    <DesktopActivityPage
      {...props}
      activeTab={activeTab}
      onTabChange={(tab) => goToEvent(null, tab)}
      selectedEventKey={selectedKey}
      onSelectEvent={goToEvent}
    />
  )
}

function queryHistory(
  input: { limit: number; workspace?: string; cursor?: string },
  targetId?: string,
  expectedGeneration?: number,
  expectedRunId?: string
) {
  return invokeDesktopRuntimeOperation<unknown>(
    "logs.query",
    input,
    false,
    targetId,
    expectedGeneration,
    expectedRunId
  )
}

function mergeEvents(recent: ActivityEvent[], previous: ActivityEvent[]) {
  const seen = new Set<string>()
  return [...recent, ...previous]
    .filter((item, index) => {
      const key = item.sequence
        ? `${item.run_id ?? ""}:${item.sequence}`
        : `fallback:${item.time}:${item.event}:${index}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, MAX_EVENTS)
}

function formatError(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

function StreamItems({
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
  surface: Exclude<ActivityTab, "runtime">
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
  const [events, setEvents] = useState<ActivityEvent[]>([])
  const [cursor, setCursor] = useState<string>()
  const [more, setMore] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(LIMIT)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [operator, setOperator] = useState<DesktopOperatorState>()
  const [gapNotice, setGapNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const generation = useRef(0)
  const lastStreamRef = useRef({
    sequence: 0,
    gapCount: 0,
    synchronized: false,
    historyPending: false,
  })
  const active = Boolean(
    targetId &&
    connection.phase === "connected" &&
    connection.control_connected &&
    connection.target_id === targetId
  )

  const refresh = useCallback(
    async (current: number, keepHistory: boolean) => {
      if (!active) return false
      setLoading(true)
      try {
        const next = parseActivityHistory(
          await query(
            {
              limit: LIMIT,
              ...(workspaceId ? { workspace: workspaceId } : {}),
            },
            targetId,
            switchGeneration,
            connection.run_id ?? undefined
          )
        )
        if (generation.current !== current) return false
        setEvents((previous) =>
          keepHistory ? mergeEvents(next.events, previous) : next.events
        )
        setCursor(next.next_cursor)
        setMore(Boolean(next.has_more && next.next_cursor))
        setError(undefined)
        return true
      } catch (reason) {
        if (generation.current === current) setError(formatError(reason))
        return false
      } finally {
        if (generation.current === current) setLoading(false)
      }
    },
    [active, query, targetId, workspaceId, switchGeneration, connection.run_id]
  )

  useEffect(() => {
    const current = ++generation.current
    const epochRef = generation
    lastStreamRef.current = {
      sequence: 0,
      gapCount: 0,
      synchronized: false,
      historyPending: false,
    }
    queueMicrotask(() => {
      if (generation.current !== current) return
      setOperator(undefined)
      setGapNotice("")
      setEvents([])
      setVisibleLimit(LIMIT)
      setCursor(undefined)
      setMore(false)
      setError(undefined)
      if (active) void refresh(current, false)
    })
    return () => {
      epochRef.current++
    }
  }, [
    active,
    targetId,
    connection.run_id,
    connection.session_id,
    workspaceId,
    revision,
    refresh,
  ])

  useEffect(() => {
    if (!active) return
    const current = generation.current
    let stopped = false
    let running = false
    async function poll() {
      if (running || stopped) return
      running = true
      try {
        const state = await readOperator()
        if (
          stopped ||
          generation.current !== current ||
          state.target_id !== targetId ||
          state.run_id !== connection.run_id ||
          (switchGeneration !== undefined &&
            state.connection_generation !== switchGeneration) ||
          !state.connected
        )
          return
        setOperator(state)
        const logStream = state.streams["runtime.events"]
        if (!logStream) return
        const previous = lastStreamRef.current
        if (shouldReconcileStream(logStream, previous)) {
          const historyLoaded = await refresh(current, true)
          if (stopped || generation.current !== current) return
          lastStreamRef.current = {
            sequence: logStream.latest_sequence,
            gapCount: logStream.gap_count,
            synchronized: logStream.synchronized,
            historyPending: !historyLoaded,
          }
          setGapNotice(streamRecoveryNotice(logStream, previous, historyLoaded))
        } else {
          setGapNotice(
            streamRecoveryNotice(logStream, previous, !previous.historyPending)
          )
        }
      } catch {
        // Native stream state is optional during short disconnects; history
        // errors are handled by the canonical logs.query path.
      } finally {
        running = false
      }
    }
    void poll()
    const interval = window.setInterval(() => void poll(), POLL_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(interval)
    }
  }, [
    active,
    connection.run_id,
    readOperator,
    refresh,
    targetId,
    switchGeneration,
  ])

  async function loadMore() {
    if (
      events.filter(
        (event) => !event.event.trim().toLowerCase().startsWith("tool.call.")
      ).length > visibleLimit
    ) {
      setVisibleLimit((value) => Math.min(value + LIMIT, MAX_EVENTS))
      return
    }
    if (!active || !more || !cursor || loading) return
    const current = generation.current
    setLoading(true)
    try {
      const next = parseActivityHistory(
        await query(
          {
            limit: LIMIT,
            cursor,
            ...(workspaceId ? { workspace: workspaceId } : {}),
          },
          targetId,
          switchGeneration,
          connection.run_id ?? undefined
        )
      )
      if (generation.current !== current) return
      setEvents((previous) => mergeEvents(previous, next.events))
      setVisibleLimit((value) => Math.min(value + LIMIT, MAX_EVENTS))
      setCursor(next.next_cursor)
      setMore(Boolean(next.has_more && next.next_cursor))
    } catch (reason) {
      if (generation.current === current) setError(formatError(reason))
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }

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
        {(
          Object.entries(streamTabs) as [
            Exclude<ActivityTab, "runtime">,
            string,
          ][]
        ).map(([name, stream]) => (
          <TabsContent
            key={name}
            value={name}
            className="flex min-w-0 flex-col gap-3"
          >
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
