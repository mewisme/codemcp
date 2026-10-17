import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import type { DesktopAgentSnapshot } from "@/native/operator"
import {
  RuntimeStatusContext,
  useRuntimeStatusSnapshot,
} from "@/runtime/status-store-context"

import { listOperatorAgents, type OperatorAgent } from "../client"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function useAgentList({
  provided,
  workspaceId,
  targetId,
  generation,
  runId,
  connected,
}: {
  provided?: readonly DesktopAgentSnapshot[]
  workspaceId?: string
  targetId?: string
  generation?: number
  runId?: string
  connected: boolean
}) {
  const statusStore = useContext(RuntimeStatusContext)
  const canonical = useRuntimeStatusSnapshot()
  const agentSignal = useMemo(() => {
    if (!statusStore) return ""
    if (canonical.phase !== "ready") return canonical.phase
    return Object.values(canonical.targets)
      .filter((item) => item.kind === "agent")
      .map(
        (item) => `${item.id}:${item.revision}:${item.generation}:${item.phase}`
      )
      .sort()
      .join("|")
  }, [statusStore, canonical])
  const [agents, setAgents] = useState<readonly OperatorAgent[]>([])
  const [loadedBinding, setLoadedBinding] = useState("")
  const binding = JSON.stringify([
    targetId,
    generation,
    runId,
    workspaceId,
    connected,
  ])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [refreshCount, setRefreshCount] = useState(0)
  const epoch = useRef(0)
  const active = Boolean(targetId && connected)
  const refresh = useCallback(
    async (current: number) => {
      if (!targetId || !connected || provided) return
      setLoading(true)
      try {
        const rows = await listOperatorAgents(targetId, workspaceId, {
          generation,
          runId,
        })
        if (epoch.current !== current) return
        setAgents(rows)
        setLoadedBinding(binding)
        setError("")
      } catch (cause) {
        if (epoch.current === current) {
          setAgents([])
          setLoadedBinding(binding)
          setError(errorText(cause))
        }
      } finally {
        if (epoch.current === current) setLoading(false)
      }
    },
    [connected, provided, targetId, workspaceId, generation, runId, binding]
  )

  useEffect(() => {
    const current = ++epoch.current
    if (active && !provided) {
      let busy = false
      let repeat = false
      let disposed = false
      const poll = async () => {
        if (disposed) return
        if (busy) {
          if (statusStore) repeat = true
          return
        }
        busy = true
        try {
          await refresh(current)
        } finally {
          busy = false
          if (repeat && !disposed) {
            repeat = false
            queueMicrotask(() => void poll())
          }
        }
      }
      void poll()
      const timer = window.setInterval(
        () => void poll(),
        statusStore ? 30000 : 5000
      )
      return () => {
        disposed = true
        epoch.current += 1
        window.clearInterval(timer)
      }
    }
    return () => {
      epoch.current += 1
    }
  }, [active, provided, refresh, refreshCount, statusStore, agentSignal])

  return {
    agents: loadedBinding === binding ? agents : [],
    loading,
    error,
    epoch,
    active,
    setRefreshCount,
  }
}

export function useAgentFilters(
  sourceAgents: readonly OperatorAgent[],
  workspaceId?: string
) {
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState("all")
  const [visibleLimit, setVisibleLimit] = useState(100)
  const filtered = sourceAgents
    .filter((agent) => {
      if (workspaceId && agent.workspace_id !== workspaceId) return false
      if (stateFilter !== "all" && agent.state !== stateFilter) return false
      if (!query.trim()) return true
      return [
        agent.id,
        agent.title,
        agent.backend,
        agent.model,
        agent.workspace_id,
        agent.state,
      ].some((value) =>
        value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    })
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)
  const scoped = sourceAgents
    .filter((agent) => !workspaceId || agent.workspace_id === workspaceId)
    .slice(0, 500)
  const states = [...new Set(scoped.map((agent) => agent.state))].sort()
  const running = scoped.filter((agent) =>
    ["working", "queued", "pending", "running"].includes(agent.state)
  ).length

  return {
    query,
    setQuery,
    stateFilter,
    setStateFilter,
    visibleLimit,
    setVisibleLimit,
    filtered,
    visible,
    scoped,
    states,
    running,
  }
}
