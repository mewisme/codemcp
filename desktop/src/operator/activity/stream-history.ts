import { useCallback, useEffect, useRef, useState } from "react"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import type { ActivityEvent } from "./model"
import { parseActivityHistory } from "./model"

const PAGE_SIZE = 100

export interface StreamHistoryBinding {
  targetId?: string
  generation?: number
  runId?: string
  connected: boolean
}

type StreamHistoryState = {
  events: ActivityEvent[]
  cursor?: string
  hasMore: boolean
  loading: boolean
  error: string
}

const emptyHistory: StreamHistoryState = {
  events: [],
  hasMore: false,
  loading: false,
  error: "",
}

function safeField(event: ActivityEvent, key: string) {
  const value = event.fields?.find((field) => field.key === key)?.value
  return typeof value === "string" && value.length < 4096 ? value : undefined
}

export function projectToolHistoryEvent(
  event: ActivityEvent,
  streamName: string
): ActivityEvent | null {
  if (!/^tool\.call\.(started|completed|failed|cancelled)$/.test(event.event))
    return null
  const phase = event.event.endsWith("started") ? "start" : "finish"
  const status =
    event.status ??
    (phase === "start"
      ? "running"
      : event.event.endsWith("failed")
        ? "error"
        : event.event.endsWith("cancelled")
          ? "cancelled"
          : "ok")
  return {
    version: 1,
    // Stream and journal sequences are independent; ordering falls back to time.
    sequence: undefined,
    run_id: streamName,
    time: event.time,
    level: event.level,
    kind: "tool_call",
    event: event.event,
    tool: event.tool,
    call_id: safeField(event, "call_id"),
    workspace_id: event.workspace_id,
    source: event.source,
    status,
    phase,
    message: event.message,
    duration_ms: event.duration_ms,
  }
}

function historyEventKey(event: ActivityEvent) {
  return `${event.run_id ?? ""}:${event.call_id ?? ""}:${event.event}:${event.time}`
}

export function mergeToolHistory(
  current: ActivityEvent[],
  older: ActivityEvent[]
) {
  const keys = new Set(current.map(historyEventKey))
  return [
    ...current,
    ...older.filter((event) => {
      const key = historyEventKey(event)
      if (keys.has(key)) return false
      keys.add(key)
      return true
    }),
  ]
}

export function useStreamHistory(
  streamName: string,
  workspaceId: string | undefined,
  binding?: StreamHistoryBinding
) {
  const [state, setState] = useState<StreamHistoryState>(emptyHistory)
  const epoch = useRef(0)
  const inFlight = useRef(false)
  const targetId = binding?.targetId
  const generation = binding?.generation
  const runId = binding?.runId
  const ready = Boolean(
    binding?.connected &&
      targetId &&
      runId &&
      Number.isSafeInteger(generation) &&
      (generation ?? -1) >= 0
  )

  const fetchPage = useCallback(
    async (cursor: string | undefined, expectedEpoch: number) => {
      if (!ready || inFlight.current) return
      inFlight.current = true
      setState((previous) => ({ ...previous, loading: true, error: "" }))
      try {
        const result = parseActivityHistory(
          await invokeDesktopRuntimeOperation<unknown>(
            "logs.query",
            {
              limit: PAGE_SIZE,
              event: "tool.call.*",
              ...(workspaceId ? { workspace: workspaceId } : {}),
              ...(cursor ? { cursor } : {}),
            },
            false,
            targetId,
            generation,
            runId
          )
        )
        if (expectedEpoch !== epoch.current) return
        const events = result.events
          .map((event) => projectToolHistoryEvent(event, streamName))
          .filter((event): event is ActivityEvent => Boolean(event))
        setState((previous) => ({
          ...previous,
          events: cursor ? mergeToolHistory(previous.events, events) : events,
          cursor: result.next_cursor,
          hasMore: Boolean(result.has_more && result.next_cursor),
          loading: false,
        }))
      } catch (cause) {
        if (expectedEpoch !== epoch.current) return
        const message = cause instanceof Error ? cause.message : String(cause)
        setState((previous) => ({
          ...previous,
          loading: false,
          hasMore: /cursor|expired|stale|conflict/i.test(message)
            ? false
            : previous.hasMore,
          error: message,
        }))
      } finally {
        if (expectedEpoch === epoch.current) inFlight.current = false
      }
    },
    [
      ready,
      targetId,
      generation,
      runId,
      workspaceId,
      streamName,
    ]
  )

  useEffect(() => {
    const epochRef = epoch
    const current = ++epoch.current
    inFlight.current = false
    queueMicrotask(() => {
      if (epoch.current !== current) return
      setState(emptyHistory)
      if (ready) void fetchPage(undefined, current)
    })
    return () => {
      ++epochRef.current
    }
  }, [ready, fetchPage])

  const loadMore = useCallback(() => {
    if (!ready || state.loading || !state.hasMore || !state.cursor) return
    void fetchPage(state.cursor, epoch.current)
  }, [ready, state.loading, state.hasMore, state.cursor, fetchPage])

  return { ...state, loadMore }
}
