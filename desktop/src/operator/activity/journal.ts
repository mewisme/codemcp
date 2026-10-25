import { useCallback, useEffect, useRef, useState } from "react"

import type { DesktopOperatorState } from "@/native/operator"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"

import type { DesktopActivityPageProps } from "./index"
import {
  type ActivityEvent,
  parseActivityHistory,
  shouldReconcileStream,
  streamRecoveryNotice,
} from "./model"

const LIMIT = 100
const POLL_INTERVAL_MS = 1250

export type JournalFilters = {
  level: string
  source: string
  grep: string
}

function filterInput(filters: JournalFilters) {
  return {
    ...(filters.level ? { level: filters.level } : {}),
    ...(filters.source.trim() ? { source: filters.source.trim() } : {}),
    ...(filters.grep.trim() ? { grep: filters.grep.trim() } : {}),
  }
}

export function queryHistory(
  input: {
    limit: number
    workspace?: string
    cursor?: string
    level?: string
    source?: string
    grep?: string
  },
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

export function mergeEvents(recent: ActivityEvent[], previous: ActivityEvent[]) {
  const seen = new Set<string>()
  return [...recent, ...previous]
    .filter((item) => {
      const key = item.sequence
        ? `${item.run_id ?? ""}:${item.sequence}`
        : `fallback:${item.time}:${item.event}:${JSON.stringify(item)}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

function formatError(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function useActivityJournal({
  targetId,
  switchGeneration,
  connection,
  workspaceId,
  filters,
  query,
  readOperator,
}: {
  targetId?: string
  switchGeneration?: number
  connection: DesktopConnectionSnapshot
  workspaceId?: string
  filters: JournalFilters
  query: NonNullable<DesktopActivityPageProps["query"]>
  readOperator: NonNullable<DesktopActivityPageProps["readOperator"]>
}) {
  const [events, setEvents] = useState<ActivityEvent[]>([])
  const [cursor, setCursor] = useState<string>()
  const [more, setMore] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(LIMIT)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [operator, setOperator] = useState<DesktopOperatorState>()
  const [gapNotice, setGapNotice] = useState("")
  const [omitted, setOmitted] = useState(0)
  const [historyGap, setHistoryGap] = useState("")
  const [revision, setRevision] = useState(0)
  const generation = useRef(0)
  const pageRequest = useRef<string | undefined>(undefined)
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
              ...filterInput(filters),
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
        if (!keepHistory) {
          setCursor(next.next_cursor)
          setMore(Boolean(next.has_more && next.next_cursor))
        }
        setOmitted(next.oversized_omitted ?? 0)
        if (!keepHistory) setHistoryGap("")
        setError(undefined)
        return true
      } catch (reason) {
        if (generation.current === current) setError(formatError(reason))
        return false
      } finally {
        if (generation.current === current) setLoading(false)
      }
    },
    [
      active,
      query,
      targetId,
      workspaceId,
      switchGeneration,
      connection.run_id,
      filters,
    ]
  )

  useEffect(() => {
    const current = ++generation.current
    pageRequest.current = undefined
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
      setOmitted(0)
      setHistoryGap("")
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
    if (!active || !more || !cursor || pageRequest.current) return
    const current = generation.current
    const requestedCursor = cursor
    pageRequest.current = requestedCursor
    setLoading(true)
    try {
      const next = parseActivityHistory(
        await query(
          {
            limit: LIMIT,
            cursor: requestedCursor,
            ...(workspaceId ? { workspace: workspaceId } : {}),
            ...filterInput(filters),
          },
          targetId,
          switchGeneration,
          connection.run_id ?? undefined
        )
      )
      if (generation.current !== current || pageRequest.current !== requestedCursor) return
      setEvents((previous) => mergeEvents(previous, next.events))
      setVisibleLimit((value) => value + LIMIT)
      setCursor(next.next_cursor)
      setMore(Boolean(next.has_more && next.next_cursor))
      setOmitted((value) => value + (next.oversized_omitted ?? 0))
    } catch (reason) {
      if (generation.current === current && pageRequest.current === requestedCursor) {
        const message = formatError(reason)
        if (/cursor|expired|stale|conflict/i.test(message)) {
          setCursor(undefined)
          setMore(false)
          setHistoryGap(
            "The history cursor expired or became invalid. Refresh to start a new bounded query."
          )
        }
        setError(message)
      }
    } finally {
      if (pageRequest.current === requestedCursor) pageRequest.current = undefined
      if (generation.current === current) setLoading(false)
    }
  }

  return {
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
  }
}
