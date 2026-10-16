import { useEffect, useRef, useState } from "react"
import type { NavigateFunction } from "react-router-dom"
import { toast } from "sonner"

import type { Workspace } from "@/lib/runtime-domain"

import type {
  WorkspaceContainer,
  WorkspaceManagementClient,
  WorkspaceRelocationResolution,
} from "./client"
import { workspaceMutationInput } from "./client"
import { displayError } from "./errors"
import type { Action, DangerAction, EditorAction, ResourceKind } from "./model"
import { resourcePath } from "./route"

export function useWorkspaceMutations({
  client,
  connected,
  kind,
  id,
  selectedWorkspace,
  selectedContainer,
  containers,
  navigate,
  refresh,
}: {
  client: WorkspaceManagementClient
  connected: boolean
  kind: ResourceKind
  id: string | null
  selectedWorkspace: Workspace | null
  selectedContainer: WorkspaceContainer | null
  containers: WorkspaceContainer[]
  navigate: NavigateFunction
  refresh: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<EditorAction | null>(null)
  const [danger, setDanger] = useState<DangerAction | null>(null)
  const session = useRef(0)
  const pending = useRef<number | null>(null)
  useEffect(() => {
    const lease = session
    ++lease.current
    queueMicrotask(() => {
      setBusy(false)
      setEditor(null)
      setDanger(null)
    })
    return () => {
      ++lease.current
    }
  }, [client, connected, kind, id])

  async function verifyResource(
    action: Action,
    targetId: string,
    value: string
  ) {
    if (action === "register" || action === "container-create") return
    if (action === "container-add" || action === "container-remove") {
      const container = await client.showContainer(targetId)
      const workspace = await client.show(value)
      if (container.id !== targetId || workspace.id !== value)
        throw new Error(
          "Selected workspace or container changed; refresh before editing"
        )
      const prior =
        selectedContainer ?? containers.find((item) => item.id === targetId)
      const membership = container.workspace_ids?.includes(value) ?? false
      const expected = prior?.workspace_ids?.includes(value)
      if (!prior || prior.id !== container.id || expected !== membership)
        throw new Error("Container membership changed; refresh before editing")
      if (
        (action === "container-add" && membership) ||
        (action === "container-remove" && !membership)
      )
        throw new Error("Container membership is no longer current")
      return
    }
    if (action === "container-rename" || action === "container-delete") {
      const current = await client.showContainer(targetId)
      if (
        !selectedContainer ||
        current.id !== selectedContainer.id ||
        current.name !== selectedContainer.name
      )
        throw new Error("Container changed; refresh before editing")
      return
    }
    const current = await client.show(targetId)
    if (
      !selectedWorkspace ||
      current.id !== selectedWorkspace.id ||
      current.path !== selectedWorkspace.path
    )
      throw new Error("Workspace changed; refresh before editing")
    if (action === "access-remove" && !current.allow_dirs?.includes(value))
      throw new Error("Directory grant is no longer present")
  }

  async function apply(
    action: Action,
    value = "",
    targetId = id ?? "",
    resolution: WorkspaceRelocationResolution = ""
  ) {
    if (
      !connected ||
      pending.current === session.current ||
      (!targetId && action !== "register" && action !== "container-create")
    )
      return
    const lease = session.current
    pending.current = lease
    setBusy(true)
    try {
      await verifyResource(action, targetId, value)
      if (lease !== session.current) return
      const { operation, input, confirmed } = workspaceMutationInput(
        action,
        targetId,
        value,
        resolution
      )
      const result = await client.mutate(operation, input, confirmed)
      if (lease !== session.current) return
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
      if (lease === session.current) {
        toast.error(`${action}: ${displayError(cause)}`)
        await refresh()
      }
    } finally {
      if (lease === session.current) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  return { busy, editor, setEditor, danger, setDanger, apply }
}
