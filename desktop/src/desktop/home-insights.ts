import { useCallback, useEffect, useRef, useState } from "react"
import {
  listOperatorAgents,
  listOperatorRequests,
  type OperatorAgent,
} from "./operator/client"
import {
  readDesktopOperatorState,
  type DesktopOperatorState,
} from "@/desktop/native/operator"
import type { ApprovalRequest } from "@/lib/api-types"

export type HomeInsights = {
  agents: OperatorAgent[] | null
  requests: ApprovalRequest[] | null
  activity: Array<Record<string, unknown>> | null
  error: string
  loading: boolean
  refresh: () => Promise<void>
}

export type HomeInsightReaders = {
  agents: typeof listOperatorAgents
  requests: typeof listOperatorRequests
  operator: typeof readDesktopOperatorState
}

const defaultReaders: HomeInsightReaders = {
  agents: listOperatorAgents,
  requests: listOperatorRequests,
  operator: readDesktopOperatorState,
}

export function useHomeInsights({
  targetId,
  runId,
  generation,
  connected,
  readers = defaultReaders,
}: {
  targetId: string
  runId?: string
  generation?: number
  connected: boolean
  readers?: HomeInsightReaders
}): HomeInsights {
  const [agents, setAgents] = useState<OperatorAgent[] | null>(null)
  const [requests, setRequests] = useState<ApprovalRequest[] | null>(null)
  const [activity, setActivity] = useState<Array<
    Record<string, unknown>
  > | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const epoch = useRef(0)

  const refresh = useCallback(async () => {
    const current = ++epoch.current
    if (!connected || !targetId) {
      setAgents(null)
      setRequests(null)
      setActivity(null)
      setError("")
      setLoading(false)
      return
    }
    setLoading(true)
    const binding = { generation, runId }
    try {
      const results = await Promise.allSettled([
        readers.agents(targetId, "", binding),
        readers.requests(targetId, binding),
        readers.operator(),
      ])
      if (epoch.current !== current) return
      const [agentsResult, requestsResult, streamResult] = results
      setAgents(agentsResult.status === "fulfilled" ? agentsResult.value : null)
      setRequests(
        requestsResult.status === "fulfilled" ? requestsResult.value : null
      )
      const state: DesktopOperatorState | null =
        streamResult.status === "fulfilled" ? streamResult.value : null
      const matches =
        state?.target_id === targetId &&
        (!runId || state.run_id === runId) &&
        (generation == null || state.connection_generation === generation)
      const stream = matches ? state?.streams["runtime.activity"] : undefined
      setActivity(
        stream && stream.synchronized && !stream.resync_required
          ? stream.events.slice(-4).reverse()
          : null
      )
      setError(
        agentsResult.status === "rejected" ||
          requestsResult.status === "rejected"
          ? "Some operational data could not be loaded."
          : ""
      )
    } finally {
      if (epoch.current === current) setLoading(false)
    }
  }, [targetId, runId, generation, connected, readers])

  useEffect(() => {
    // Invalidate in-flight requests whenever the selected runtime changes.
    queueMicrotask(() => {
      void refresh()
    })
    if (!connected || !targetId)
      return () => {
        epoch.current += 1
      }
    const timer = window.setInterval(() => void refresh(), 15000)
    return () => {
      epoch.current += 1
      window.clearInterval(timer)
    }
  }, [connected, targetId, refresh])

  return { agents, requests, activity, loading, error, refresh }
}
