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
  RuntimeStatusContext,
  useRuntimeStatusSnapshot,
} from "@/runtime/status-store-context"

import { listOperatorGrants, listOperatorRequests } from "../client"
import type { DesktopApprovalsPageProps } from "./index"

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function useApprovalData(props: DesktopApprovalsPageProps) {
  const statusStore = useContext(RuntimeStatusContext)
  const canonical = useRuntimeStatusSnapshot()
  const approvalSignal = useMemo(() => {
    if (!statusStore) return ""
    if (canonical.phase !== "ready") return canonical.phase
    return Object.values(canonical.targets)
      .filter((item) => item.kind === "approval")
      .map((item) => `${item.id}:${item.revision}:${item.phase}`)
      .sort()
      .join("|")
  }, [statusStore, canonical])
  const [requests, setRequests] = useState<readonly ApprovalRequest[]>([])
  const [grants, setGrants] = useState<readonly ApprovalRequest[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const [loadedBinding, setLoadedBinding] = useState("")
  const binding = JSON.stringify([
    props.targetId,
    props.generation,
    props.runId,
    props.switchGeneration,
    props.workspaceId,
  ])
  const epoch = useRef(0)
  const active = Boolean(props.connected && props.targetId)

  const load = useCallback(
    async (current: number) => {
      if (!props.targetId || !active || props.requests) return
      setLoading(true)
      try {
        const [next, nextGrants] = await Promise.all([
          listOperatorRequests(props.targetId, {
            generation: props.generation,
            runId: props.runId,
          }),
          listOperatorGrants(props.targetId, props.workspaceId, {
            generation: props.generation,
            runId: props.runId,
          }),
        ])
        if (epoch.current !== current) return
        setRequests(next)
        setLoadedBinding(binding)
        setGrants(Array.isArray(nextGrants) ? nextGrants.slice(0, 500) : [])
        setError("")
      } catch (cause) {
        if (epoch.current === current) setError(errorText(cause))
      } finally {
        if (epoch.current === current) setLoading(false)
      }
    },
    [
      active,
      props.requests,
      props.targetId,
      props.workspaceId,
      props.generation,
      props.runId,
      binding,
    ]
  )

  useEffect(() => {
    const current = ++epoch.current
    const epochRef = epoch
    if (active && !props.requests) {
      let disposed = false
      let busy = false
      let repeat = false
      const poll = async () => {
        // Polling and refreshes share one request pair for this binding.
        // Otherwise an older server response may overwrite a newer poll.
        if (disposed) return
        if (busy) {
          if (statusStore) repeat = true
          return
        }
        busy = true
        try {
          await load(current)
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
        epochRef.current++
        window.clearInterval(timer)
      }
    }
    return () => {
      epochRef.current++
    }
  }, [
    active,
    load,
    props.requests,
    props.switchGeneration,
    revision,
    statusStore,
    approvalSignal,
  ])

  const currentRequests =
    props.requests ?? (loadedBinding === binding ? requests : [])
  const currentGrants = loadedBinding === binding ? grants : []
  const scoped = currentRequests
    .filter(
      (item) => !props.workspaceId || item.workspace_id === props.workspaceId
    )
    .slice(0, 500)

  return {
    requests: currentRequests,
    grants: currentGrants,
    loading,
    error,
    setError,
    setRevision,
    epoch,
    active,
    scoped,
  }
}
