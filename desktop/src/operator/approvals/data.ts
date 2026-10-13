import { useCallback, useEffect, useRef, useState } from "react"

import type { ApprovalRequest } from "@/lib/api-types"

import { listOperatorGrants, listOperatorRequests } from "../client"
import type { DesktopApprovalsPageProps } from "./index"

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function useApprovalData(props: DesktopApprovalsPageProps) {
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
      void load(current)
      const timer = window.setInterval(() => void load(current), 5000)
      return () => {
        epochRef.current++
        window.clearInterval(timer)
      }
    }
    return () => {
      epochRef.current++
    }
  }, [active, load, props.requests, props.switchGeneration, revision])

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
