import { useCallback, useEffect, useRef, useState } from "react"

import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer, WorkspaceManagementClient } from "./client"
import { displayError } from "./errors"

export function useWorkspaceResources(
  client: WorkspaceManagementClient,
  connected: boolean
) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [containers, setContainers] = useState<WorkspaceContainer[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const requestEpoch = useRef(0)
  const refresh = useCallback(async () => {
    const epoch = ++requestEpoch.current
    if (!connected) {
      setWorkspaces([])
      setContainers([])
      setLoading(false)
      return
    }
    setLoading(true)
    const [workspaceResult, containerResult] = await Promise.allSettled([
      client.list(),
      client.containers(),
    ])
    if (epoch !== requestEpoch.current) return
    if (workspaceResult.status === "fulfilled")
      setWorkspaces(workspaceResult.value)
    if (containerResult.status === "fulfilled")
      setContainers(containerResult.value)
    setError(
      [
        workspaceResult.status === "rejected"
          ? `Workspaces: ${displayError(workspaceResult.reason)}`
          : "",
        containerResult.status === "rejected"
          ? `Containers: ${displayError(containerResult.reason)}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    )
    setLoading(false)
  }, [client, connected])

  useEffect(() => {
    const epochRef = requestEpoch
    queueMicrotask(() => {
      void refresh()
    })
    return () => {
      epochRef.current++
    }
  }, [refresh])

  return { workspaces, containers, loading, error, refresh, setError }
}
