import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import type { ApprovalRequest } from "@/lib/api-types"
import {
  type DesktopOperatorState,
  readDesktopOperatorState,
} from "@/native/operator"
import { statusTargetsSignal } from "@/runtime/status-signal"
import {
  RuntimeStatusContext,
  useRuntimeStatusSnapshot,
} from "@/runtime/status-store-context"

import {
  listOperatorAgents,
  listOperatorRequests,
  type OperatorAgent,
} from "../operator/client"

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
  const store = useContext(RuntimeStatusContext)
  const canonical = useRuntimeStatusSnapshot()
  // Agent and approval owner-manager events surface as canonical target
  // revisions. Non-empty only when the store matches target, run and switch.
  const statusSignal = useMemo(
    () =>
      store && connected
        ? statusTargetsSignal(
            canonical,
            { targetId, runId, generation },
            (target) => target.kind === "agent" || target.kind === "approval"
          )
        : "",
    [store, connected, canonical, targetId, runId, generation]
  )
  const signalBound = statusSignal !== ""
  const flight = useRef<{ pending: boolean } | null>(null)
  const lastSignal = useRef({ binding: "", signal: "" })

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

  // Signal-driven and fallback refreshes share one request at a time; a
  // change arriving mid-request schedules exactly one follow-up.
  const singleFlight = useCallback(async () => {
    if (flight.current) {
      flight.current.pending = true
      return
    }
    const current = { pending: false }
    flight.current = current
    const owner = epoch.current + 1
    try {
      await refresh()
    } finally {
      if (flight.current === current) flight.current = null
      if (current.pending && epoch.current === owner) void singleFlight()
    }
  }, [refresh])

  useEffect(() => {
    // Invalidate in-flight requests whenever the selected runtime changes.
    flight.current = null
    queueMicrotask(() => {
      void refresh()
    })
    return () => {
      epoch.current += 1
      flight.current = null
    }
  }, [connected, targetId, refresh])

  useEffect(() => {
    if (!connected || !targetId) return
    // The status store signals changes; the longer cadence only covers lost
    // events. Without a bound store the original disconnected cadence stays.
    const timer = window.setInterval(
      () => void (signalBound ? singleFlight() : refresh()),
      signalBound ? 30000 : 15000
    )
    return () => window.clearInterval(timer)
  }, [connected, targetId, refresh, signalBound, singleFlight])

  useEffect(() => {
    const bindingKey = JSON.stringify([targetId, runId, generation, connected])
    const last = lastSignal.current
    lastSignal.current = { binding: bindingKey, signal: statusSignal }
    // The mount/binding hydration above owns the first observation.
    if (
      last.binding !== bindingKey ||
      !statusSignal ||
      last.signal === statusSignal
    )
      return
    void singleFlight()
  }, [statusSignal, targetId, runId, generation, connected, singleFlight])

  return { agents, requests, activity, loading, error, refresh }
}
