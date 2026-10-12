import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer } from "./client"
import type { ResourceKind } from "./model"

export function selectWorkspaceResources(
  kind: ResourceKind,
  id: string | null,
  workspaces: Workspace[],
  containers: WorkspaceContainer[],
  search: string,
) {
  const selectedWorkspace =
    kind === "workspaces"
      ? (workspaces.find((item) => item.id === id) ?? null)
      : null
  const selectedContainer =
    kind === "containers"
      ? (containers.find((item) => item.id === id) ?? null)
      : null
  const chosen = kind === "workspaces" ? selectedWorkspace : selectedContainer
  const choices = kind === "workspaces" ? workspaces : containers
  const filtered = choices.filter((item) =>
    [
      item.id,
      kind === "workspaces"
        ? (item as Workspace).path
        : (item as WorkspaceContainer).name,
    ].some((text) => text.toLowerCase().includes(search.trim().toLowerCase()))
  )

  return { selectedWorkspace, selectedContainer, chosen, choices, filtered }
}
