import { useMemo } from "react"

import type {
  ExecutionFeedEvent,
  ExecutionInfo,
  LogEvent,
} from "@/lib/api-types"

import {
  executionHaystack,
  filterExecution,
  filterRuntime,
  filterTool,
  runtimeHaystack,
  toolHaystack,
} from "./selectors"
import type { MiniAppFeed, ToolRecord } from "./stream"
import type { FilterMode } from "./types"

export function useMiniAppSelectors({
  activeFeed,
  runtimeEvents,
  executions,
  executionEvents,
  toolRecords,
  paused,
  pauseCursor,
  clearCursor,
  filter,
  scope,
  query,
}: {
  activeFeed: MiniAppFeed
  runtimeEvents: LogEvent[]
  executions: ExecutionInfo[]
  executionEvents: ExecutionFeedEvent[]
  toolRecords: ToolRecord[]
  paused: boolean
  pauseCursor: number
  clearCursor: Record<MiniAppFeed, number>
  filter: FilterMode
  scope: string
  query: string
}) {
  const visibleCursor = paused ? pauseCursor : Number.MAX_SAFE_INTEGER

  const executionSequenceByID = useMemo(() => {
    const result = new Map<string, number>()
    for (const event of executionEvents)
      result.set(
        event.execution_id,
        Math.max(result.get(event.execution_id) || 0, event.sequence || 0)
      )
    return result
  }, [executionEvents])

  const scopes = useMemo(() => {
    const values = new Set<string>()
    if (activeFeed === "runtime")
      for (const event of runtimeEvents)
        if (event.workspace_id) values.add(String(event.workspace_id))
    if (activeFeed === "executions")
      for (const item of executions)
        if (item.workspace_id) values.add(item.workspace_id)
    if (activeFeed === "tools")
      for (const record of toolRecords)
        if (record.latest.workspace_id) values.add(record.latest.workspace_id)
    return Array.from(values).sort()
  }, [activeFeed, runtimeEvents, executions, toolRecords])

  const filteredRuntime = useMemo(() => {
    const lower = query.trim().toLowerCase()
    return runtimeEvents
      .filter(
        (event) =>
          (event.sequence || 0) > clearCursor.runtime &&
          (event.sequence || 0) <= visibleCursor
      )
      .filter((event) => scope === "all" || event.workspace_id === scope)
      .filter((event) => filterRuntime(event, filter))
      .filter((event) => !lower || runtimeHaystack(event).includes(lower))
      .slice()
      .reverse()
  }, [runtimeEvents, clearCursor.runtime, visibleCursor, scope, filter, query])

  const filteredExecutions = useMemo(() => {
    const lower = query.trim().toLowerCase()
    return executions
      .filter((item) => {
        const sequence = executionSequenceByID.get(item.id) || 0
        return sequence > clearCursor.executions && sequence <= visibleCursor
      })
      .filter((item) => scope === "all" || item.workspace_id === scope)
      .filter((item) => filterExecution(item, filter))
      .filter((item) => !lower || executionHaystack(item).includes(lower))
      .slice()
      .sort(
        (a, b) =>
          Date.parse(b.started_at || "") - Date.parse(a.started_at || "")
      )
  }, [
    executions,
    executionSequenceByID,
    clearCursor.executions,
    visibleCursor,
    scope,
    filter,
    query,
  ])

  const filteredTools = useMemo(() => {
    const lower = query.trim().toLowerCase()
    return toolRecords
      .filter(
        (record) =>
          (record.latest.sequence || 0) > clearCursor.tools &&
          (record.latest.sequence || 0) <= visibleCursor
      )
      .filter(
        (record) => scope === "all" || record.latest.workspace_id === scope
      )
      .filter((record) => filterTool(record, filter))
      .filter((record) => !lower || toolHaystack(record).includes(lower))
      .slice()
      .sort((a, b) => (b.latest.sequence || 0) - (a.latest.sequence || 0))
  }, [toolRecords, clearCursor.tools, visibleCursor, scope, filter, query])

  return {
    visibleCursor,
    executionSequenceByID,
    scopes,
    filteredRuntime,
    filteredExecutions,
    filteredTools,
  }
}
