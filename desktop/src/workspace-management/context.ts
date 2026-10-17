import { useEffect, useRef, useState } from "react"

import type { Workspace } from "@/lib/runtime-domain"

import type { ProjectContextOptions, WorkspaceManagementClient } from "./client"
import { displayError } from "./errors"
import type { ResourceKind } from "./model"

export function useWorkspaceContext({
  client,
  selectedWorkspace,
  id,
  kind,
  runId,
}: {
  client: WorkspaceManagementClient
  selectedWorkspace: Workspace | null
  id: string | null
  kind: ResourceKind
  runId?: string
}) {
  const [context, setContext] = useState<unknown>(null)
  const [contextLoading, setContextLoading] = useState(false)
  const [contextError, setContextError] = useState("")
  const [contextProgress, setContextProgress] = useState<number | null>(null)
  const contextEpoch = useRef(0)
  const contextAbort = useRef<AbortController | null>(null)

  useEffect(() => {
    contextAbort.current?.abort()
    contextAbort.current = null
    contextEpoch.current += 1
    queueMicrotask(() => {
      setContext(null)
      setContextError("")
      setContextLoading(false)
      setContextProgress(null)
    })
  }, [id, kind, runId, client, selectedWorkspace?.path])

  async function readContext(options?: ProjectContextOptions) {
    if (!selectedWorkspace || contextLoading) return
    const epoch = ++contextEpoch.current
    const controller = new AbortController()
    contextAbort.current = controller
    setContextLoading(true)
    setContextError("")
    setContextProgress(null)
    try {
      const result = await client.context(
        selectedWorkspace.id,
        (received, total) => {
          if (epoch === contextEpoch.current && total > 0) {
            setContextProgress(Math.floor((received / total) * 100))
          }
        },
        controller.signal,
        options
      )
      if (epoch === contextEpoch.current) setContext(result)
    } catch (cause) {
      if (epoch === contextEpoch.current && !controller.signal.aborted) {
        setContextError(displayError(cause))
      }
    } finally {
      if (contextAbort.current === controller) contextAbort.current = null
      if (epoch === contextEpoch.current) {
        setContextLoading(false)
        setContextProgress(null)
      }
    }
  }

  function cancelContext() {
    contextEpoch.current += 1
    contextAbort.current?.abort()
    contextAbort.current = null
    setContextLoading(false)
    setContextProgress(null)
    setContextError("")
  }

  return {
    context,
    contextLoading,
    contextError,
    contextProgress,
    readContext,
    cancelContext,
  }
}
