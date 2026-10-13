import { useState } from "react"
import type { NavigateFunction } from "react-router-dom"
import { toast } from "sonner"

import type { WorkspaceManagementClient } from "./client"
import { workspaceMutationInput } from "./client"
import { displayError } from "./errors"
import type { Action, DangerAction, EditorAction, ResourceKind } from "./model"
import { resourcePath } from "./route"

export function useWorkspaceMutations({
  client,
  connected,
  kind,
  id,
  navigate,
  refresh,
}: {
  client: WorkspaceManagementClient
  connected: boolean
  kind: ResourceKind
  id: string | null
  navigate: NavigateFunction
  refresh: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<EditorAction | null>(null)
  const [danger, setDanger] = useState<DangerAction | null>(null)
  async function apply(action: Action, value = "", targetId = id ?? "") {
    if (busy || !connected) return
    setBusy(true)
    try {
      const { operation, input, confirmed } = workspaceMutationInput(
        action,
        targetId,
        value
      )
      const result = await client.mutate(operation, input, confirmed)
      setEditor(null)
      setDanger(null)
      if (
        action === "relocate" &&
        result &&
        typeof result === "object" &&
        "after" in result
      ) {
        const moved = result.after as { id?: string }
        if (moved.id)
          navigate(resourcePath("workspaces", moved.id), { replace: true })
      } else if (
        action === "unregister" ||
        action === "purge" ||
        action === "container-delete"
      ) {
        navigate(resourcePath(kind), { replace: true })
      }
      // A successful mutation is reflected by the refreshed list/inspector.
      // Do not toast the same outcome when the updated resource is on screen.
      await refresh()
    } catch (cause) {
      toast.error(`${action}: ${displayError(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  return { busy, editor, setEditor, danger, setDanger, apply }
}
