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
  const [source, setSource] = useState<WorkspaceManagementClient | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const requestEpoch = useRef(0)
  const refresh = useCallback(async () => {
    const epoch = ++requestEpoch.current
    if (!connected) {
      setWorkspaces([])
      setContainers([])
      setSource(null)
      setError("")
      setLoading(false)
      return
    }
    setLoading(true)
    const [workspaceResult, containerResult] = await Promise.allSettled([
      client.list(),
      client.containers(),
    ])
    if (epoch !== requestEpoch.current) return
    setWorkspaces(
      workspaceResult.status === "fulfilled" ? workspaceResult.value : []
    )
    setContainers(
      containerResult.status === "fulfilled" ? containerResult.value : []
    )
    setSource(client)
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

  return {
    workspaces: connected && source === client ? workspaces : [],
    containers: connected && source === client ? containers : [],
    loading: loading || (connected && source !== client),
    error: connected && source === client ? error : "",
    refresh,
    setError,
  }
}
