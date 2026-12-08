import { useCallback, useContext, useEffect, useRef, useState } from "react"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import {
  RuntimeStatusContext,
  useRuntimeStatusSnapshot,
} from "@/runtime/status-store-context"

export function statusOverviewFromSync(
  snapshot: RuntimeStatusSnapshot
): StatusOverview | null {
  if (snapshot.phase !== "ready") return null
  const runtime = snapshot.targets.runtime
  const tunnel = snapshot.targets["service:tunnel"]
  const telegram = snapshot.targets["service:telegram"]
  const http = snapshot.targets["service:mcp-http"]
  if (!runtime || !tunnel || !telegram || !http) return null
  return {
    runtime_running: runtime.phase !== "stopped" && runtime.phase !== "failed",
    mcp_http_enabled: http.enabled === true,
    tunnel_enabled: tunnel.enabled === true,
    tunnel_configured: tunnel.configured === true,
    tunnel_running: tunnel.phase === "running" || tunnel.phase === "ready",
    tunnel_ready: tunnel.ready && !tunnel.stale,
    telegram_enabled: telegram.enabled === true,
    telegram_configured: telegram.configured === true,
    telegram_running:
      telegram.phase === "running" || telegram.phase === "ready",
    telegram_healthy:
      telegram.health === "healthy" && telegram.ready && !telegram.stale,
  } as StatusOverview
}

export function useDesktopOverview(
  runtimeClient: RuntimeClient,
  phase: DesktopShellPhase,
  { workspaces: includeWorkspaces = true }: { workspaces?: boolean } = {}
) {
  const store = useContext(RuntimeStatusContext)
  const canonical = useRuntimeStatusSnapshot()
  const [legacyStatus, setLegacyStatus] = useState<StatusOverview | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [workspacesSource, setWorkspacesSource] =
    useState<RuntimeClient | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const requestId = useRef(0)
  const connected = phase === "connected" || phase === "degraded"
  const status = store
    ? connected
      ? statusOverviewFromSync(canonical)
      : null
    : legacyStatus

  const refresh = useCallback(async () => {
    const request = ++requestId.current
    if (!connected) {
      setLegacyStatus(null)
      setWorkspaces([])
      setWorkspacesSource(null)
      return
    }
    if (store && !includeWorkspaces) return
    setLoading(true)
    setError("")
    try {
      if (store) {
        const nextWorkspaces = await runtimeClient.workspaces()
        if (request === requestId.current) {
          setWorkspaces(nextWorkspaces)
          setWorkspacesSource(runtimeClient)
        }
      } else {
        const [nextStatus, nextWorkspaces] = await Promise.all([
          runtimeClient.status(),
          includeWorkspaces ? runtimeClient.workspaces() : Promise.resolve([]),
        ])
        if (request !== requestId.current) return
        setLegacyStatus(nextStatus)
        setWorkspaces(nextWorkspaces)
        setWorkspacesSource(runtimeClient)
      }
    } catch (value) {
      if (request === requestId.current)
        setError(value instanceof Error ? value.message : String(value))
    } finally {
      if (request === requestId.current) setLoading(false)
    }
  }, [connected, includeWorkspaces, runtimeClient, store])

  useEffect(() => {
    const lease = requestId
    queueMicrotask(() => {
      void refresh()
    })
    return () => {
      ++lease.current
    }
  }, [refresh])

  return {
    status,
    workspaces:
      connected && workspacesSource === runtimeClient ? workspaces : [],
    loading:
      loading || (store !== null && connected && canonical.phase === "loading"),
    error:
      store && connected && canonical.phase !== "ready"
        ? canonical.error || error
        : error,
    refresh,
  }
}
