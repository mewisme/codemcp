import { useCallback, useEffect, useRef, useState } from "react"
import { Activity, RefreshCw } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { EventLogViewer } from "@/components/ui/localmode/event-log-viewer"
import { toLocalmodeEvents } from "./stream-adapter"

import type {
  DesktopConnectionSnapshot,
  DesktopOperatorState,
  DesktopOperatorStream,
} from "@/desktop/native"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperatorState,
} from "@/desktop/native"
import {
  parseActivityHistory,
  shouldReconcileStream,
  streamRecoveryNotice,
  type ActivityEvent,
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
}

const LIMIT = 100
const MAX_EVENTS = 500
const POLL_INTERVAL_MS = 1250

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
}: {
  stream?: DesktopOperatorStream
  workspaceId?: string
}) {
  const [display, setDisplay] = useState<"table" | "event-log">("table")
  const events = (stream?.events ?? []).filter(
    (event) => !workspaceId || event.workspace_id === workspaceId
  )
  if (!events.length)
    return (
      <Empty className="py-8">
        <EmptyHeader>
          <EmptyTitle>No stream events</EmptyTitle>
          <EmptyDescription>
            No recent events in the selected stream.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2" role="group" aria-label="Stream display mode">
        <Button
          size="sm"
          variant={display === "table" ? "secondary" : "outline"}
          onClick={() => setDisplay("table")}
        >
          Table
        </Button>
        <Button
          size="sm"
          variant={display === "event-log" ? "secondary" : "outline"}
          onClick={() => setDisplay("event-log")}
        >
          Event log
        </Button>
      </div>
      {display === "event-log" ? (
        <EventLogViewer
          events={toLocalmodeEvents(stream, workspaceId)}
          maxVisible={160}
        />
      ) : (
        <ScrollArea className="max-h-[65vh] rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Stream event</TableHead>
                <TableHead className="w-28">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events
                .slice(-160)
                .reverse()
                .map((event, index) => (
                  <TableRow key={String(event.sequence ?? index) + ":" + index}>
                    <TableCell className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 font-medium">
                        <span className="truncate">
                          {String(
                            event.event ?? event.type ?? event.kind ?? "Event"
                          )}
                        </span>
                      </div>
                      <div className="text-xs break-all text-muted-foreground">
                        {[
                          event.time ?? event.timestamp,
                          event.workspace_id,
                          event.tool,
                          event.call_id,
                          event.agent_id,
                        ]
                          .filter(Boolean)
                          .map(String)
                          .join(" · ") || "Live runtime event"}
                      </div>
                      {event.message ? (
                        <p className="text-sm break-words">
                          {String(event.message)}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="align-top">
                      {event.status ? (
                        <Badge variant="outline">{String(event.status)}</Badge>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                  </TableRow>
                ))}
            </TableBody>
          </Table>
        </ScrollArea>
      )}
    </div>
  )
}

export function DesktopActivityPage({
  targetId,
  switchGeneration,
  connection,
  workspaceId,
  query = queryHistory,
  readOperator = readDesktopOperatorState,
}: DesktopActivityPageProps) {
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
    if (events.length > visibleLimit) {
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
  return (
    <section aria-label="Desktop activity" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">
            Activity & logs
          </h2>
          <p className="text-sm text-muted-foreground">
            Canonical journal history and runtime-streamed operator events.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!active || loading}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
      </div>
      {!active ? (
        <Alert>
          <AlertDescription>
            Select a connected runtime to inspect logs.
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Cannot read logs</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {gapNotice ? (
        <Alert variant="destructive">
          <AlertTitle>Stream recovery</AlertTitle>
          <AlertDescription>{gapNotice}</AlertDescription>
        </Alert>
      ) : null}
      <Tabs defaultValue="logs">
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="logs">Logs</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
          <TabsTrigger value="tools">Tool calls</TabsTrigger>
          <TabsTrigger value="executions">Executions</TabsTrigger>
          <TabsTrigger value="completions">Completions</TabsTrigger>
        </TabsList>
        <TabsContent value="logs">
          <Card size="sm">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Activity data-icon="inline-start" /> Runtime journal
                <Badge variant="outline">{events.length} events</Badge>
              </CardTitle>
              <CardDescription>
                Most recent events from the active runtime. Older pages can be
                loaded on demand.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {loading && events.length === 0 ? (
                <Skeleton className="h-20 w-full" />
              ) : null}
              {!loading && active && events.length === 0 && !error ? (
                <Empty className="py-8">
                  <EmptyHeader>
                    <EmptyTitle>No recorded events</EmptyTitle>
                    <EmptyDescription>
                      New runtime events will appear here.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : null}
              {events.length ? (
                <ScrollArea className="max-h-[65vh]">
                  <ItemGroup>
                    {events.slice(0, visibleLimit).map((event, index) => (
                      <Item
                        size="sm"
                        variant="outline"
                        key={`${event.run_id ?? "run"}:${event.sequence ?? index}:${index}`}
                      >
                        <ItemContent className="min-w-0">
                          <ItemTitle className="flex flex-wrap items-center gap-2">
                            <span className="truncate">
                              {event.event || event.component || event.kind}
                            </span>
                            <Badge variant="outline">{event.level}</Badge>
                            {event.tool ? (
                              <Badge variant="secondary">
                                Tool: {event.tool}
                              </Badge>
                            ) : null}
                          </ItemTitle>
                          <ItemDescription>
                            {event.time}
                            {event.workspace_id
                              ? ` · ${event.workspace_id}`
                              : ""}
                          </ItemDescription>
                          <p className="text-sm break-words">{event.message}</p>
                          {event.error ? (
                            <p className="text-sm break-words text-destructive">
                              {event.error}
                            </p>
                          ) : null}
                        </ItemContent>
                      </Item>
                    ))}
                  </ItemGroup>
                </ScrollArea>
              ) : null}
              {more || events.length > visibleLimit ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!active || loading}
                  onClick={() => void loadMore()}
                >
                  Show older events
                </Button>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>
        {(
          [
            ["activity", "runtime.activity"],
            ["tools", "runtime.tool_calls"],
            ["executions", "runtime.executions"],
            ["completions", "runtime.completions"],
          ] as const
        ).map(([tab, stream]) => (
          <TabsContent key={tab} value={tab}>
            <Card size="sm">
              <CardHeader>
                <CardTitle>{tab[0].toUpperCase() + tab.slice(1)}</CardTitle>
                <CardDescription>
                  Recent bounded events from the canonical Go stream.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {streams[stream]?.resync_required ? (
                  <Alert>
                    <AlertDescription>
                      Stream resynchronization is required. Recent entries may
                      be incomplete.
                    </AlertDescription>
                  </Alert>
                ) : null}
                <StreamItems
                  stream={streams[stream]}
                  workspaceId={workspaceId}
                />
              </CardContent>
            </Card>
          </TabsContent>
        ))}
      </Tabs>
    </section>
  )
}
