import { useCallback, useEffect, useState } from "react"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

// One overview source for Home and Connections. Go remains the status authority.
export function useDesktopOverview(
  runtimeClient: RuntimeClient,
  phase: DesktopShellPhase
) {
  const [status, setStatus] = useState<StatusOverview | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const refresh = useCallback(async () => {
    if (phase !== "connected" && phase !== "degraded") {
      setStatus(null)
      setWorkspaces([])
      return
    }
    setLoading(true)
    setError("")
    try {
      const [nextStatus, nextWorkspaces] = await Promise.all([
        runtimeClient.status(),
        runtimeClient.workspaces(),
      ])
      setStatus(nextStatus)
      setWorkspaces(nextWorkspaces)
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value))
    } finally {
      setLoading(false)
    }
  }, [phase, runtimeClient])

  useEffect(() => {
    queueMicrotask(() => {
      void refresh()
    })
  }, [refresh])

  return { status, workspaces, loading, error, refresh }
}
