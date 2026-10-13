import type { Dispatch, SetStateAction } from "react"
import { useCallback, useEffect, useRef, useState } from "react"

import type {
  ActivityEvent,
  ExecutionFeedEvent,
  ExecutionInfo,
  LogEvent,
} from "@/lib/api-types"

import {
  applyExecutionEvent,
  applyToolEvent,
  boundedAppend,
  type ExecutionSnapshot,
  type MiniAppFeed,
  parseStreamFrame,
  type RuntimeSnapshot,
  type StreamState,
  streamURL,
  type ToolRecord,
  type ToolSnapshot,
} from "./stream"
import { bindTelegramActivity, telegramWebApp } from "./telegram"

export function useMiniAppFeed({
  initData,
  authenticated,
  authError,
  telegramActive,
  activeFeed,
  setTelegramActive,
}: {
  initData: string
  authenticated: boolean
  authError: string
  telegramActive: boolean
  activeFeed: MiniAppFeed
  setTelegramActive: Dispatch<SetStateAction<boolean>>
}) {
  const [connection, setConnection] = useState<StreamState>(() =>
    initData
      ? telegramWebApp()?.isActive === false
        ? "suspended"
        : "connecting"
      : "disconnected"
  )
  const [streamError, setStreamError] = useState("")
  const [reconnectKey, setReconnectKey] = useState(0)
  const [runtimeEvents, setRuntimeEvents] = useState<LogEvent[]>([])
  const [executions, setExecutions] = useState<ExecutionInfo[]>([])
  const [executionEvents, setExecutionEvents] = useState<ExecutionFeedEvent[]>(
    []
  )
  const [toolRecords, setToolRecords] = useState<ToolRecord[]>([])
  const [toolEvents, setToolEvents] = useState<ActivityEvent[]>([])
  const cursorRef = useRef<Record<MiniAppFeed, number>>({
    runtime: 0,
    executions: 0,
    tools: 0,
  })
  const retryRef = useRef(0)
  const applySnapshot = useCallback((feed: MiniAppFeed, payload: unknown) => {
    if (feed === "runtime") {
      const snapshot = payload as RuntimeSnapshot
      setRuntimeEvents(Array.isArray(snapshot?.events) ? snapshot.events : [])
      return
    }
    if (feed === "executions") {
      const snapshot = payload as ExecutionSnapshot
      setExecutions(
        Array.isArray(snapshot?.executions) ? snapshot.executions : []
      )
      setExecutionEvents(Array.isArray(snapshot?.events) ? snapshot.events : [])
      return
    }
    const snapshot = payload as ToolSnapshot
    setToolRecords(Array.isArray(snapshot?.records) ? snapshot.records : [])
    setToolEvents(Array.isArray(snapshot?.events) ? snapshot.events : [])
  }, [])

  const applyEvent = useCallback((feed: MiniAppFeed, payload: unknown) => {
    if (feed === "runtime") {
      setRuntimeEvents((items) => boundedAppend(items, payload as LogEvent))
      return
    }
    if (feed === "executions") {
      const event = payload as ExecutionFeedEvent
      setExecutionEvents((items) => boundedAppend(items, event))
      setExecutions((items) => applyExecutionEvent(items, event))
      return
    }
    const event = payload as ActivityEvent
    setToolEvents((items) => boundedAppend(items, event))
    setToolRecords((items) => applyToolEvent(items, event))
  }, [])

  useEffect(
    () =>
      bindTelegramActivity((active) => {
        setTelegramActive(active)
        if (active) {
          retryRef.current = 0
          setConnection("reconnecting")
        } else {
          setConnection("suspended")
        }
      }),
    [setTelegramActive]
  )

  useEffect(() => {
    if (!authenticated || !telegramActive) return
    if (typeof WebSocket === "undefined") return
    let disposed = false
    let reconnectTimer = 0
    const socket = new WebSocket(streamURL(activeFeed))

    socket.onmessage = (message) => {
      if (disposed || typeof message.data !== "string") return
      const frame = parseStreamFrame(message.data)
      if (!frame || frame.feed !== activeFeed) return
      if (frame.type === "snapshot") {
        const latest = frame.latest_sequence || 0
        cursorRef.current[activeFeed] = latest
        applySnapshot(activeFeed, frame.payload)
        retryRef.current = 0
        setConnection("live")
        setStreamError("")
        return
      }
      if (frame.type === "heartbeat") {
        cursorRef.current[activeFeed] = Math.max(
          cursorRef.current[activeFeed],
          frame.latest_sequence || 0
        )
        return
      }
      if (frame.type === "resync") {
        setConnection("reconnecting")
        setStreamError("Live history changed; resyncing")
        socket.close()
        return
      }
      if (frame.type === "error") {
        setStreamError(
          frame.reason === "snapshot_unavailable"
            ? "Runtime snapshot is unavailable"
            : "Live feed is temporarily unavailable"
        )
        socket.close()
        return
      }
      const sequence = frame.sequence || 0
      if (sequence && sequence <= cursorRef.current[activeFeed]) return
      if (sequence) cursorRef.current[activeFeed] = sequence
      applyEvent(activeFeed, frame.payload)
      setConnection("live")
    }

    socket.onerror = () => {
      if (!disposed) setConnection("reconnecting")
    }

    socket.onclose = () => {
      if (disposed) return
      setConnection("reconnecting")
      const attempt = Math.min(retryRef.current + 1, 4)
      retryRef.current = attempt
      const delay = Math.min(800 * Math.pow(2, attempt - 1), 5000)
      reconnectTimer = window.setTimeout(
        () => setReconnectKey((value) => value + 1),
        delay
      )
    }

    return () => {
      disposed = true
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
      socket.close()
    }
  }, [
    authenticated,
    telegramActive,
    activeFeed,
    reconnectKey,
    applySnapshot,
    applyEvent,
  ])

  return {
    connection: authError ? ("disconnected" as const) : connection,
    setConnection,
    streamError,
    setStreamError,
    reconnectKey,
    setReconnectKey,
    runtimeEvents,
    executions,
    executionEvents,
    toolRecords,
    toolEvents,
    cursorRef,
    retryRef,
  }
}
