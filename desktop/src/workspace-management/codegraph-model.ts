import type {
  CodeGraphWorkspaceAction,
  CodeGraphWorkspaceStatus,
} from "./client"

export function codeGraphAvailable(
  status: CodeGraphWorkspaceStatus | null
): boolean {
  return (
    !!status?.runtime?.enabled &&
    status.runtime.resolution?.verified === true &&
    status.runtime.resolution.source !== "disabled" &&
    status.runtime.resolution.source !== "unavailable"
  )
}

export function codeGraphActionAllowed(
  status: CodeGraphWorkspaceStatus | null,
  action: CodeGraphWorkspaceAction,
  workspaceId: string,
  path: string
): boolean {
  if (
    !status ||
    !codeGraphAvailable(status) ||
    status.workspace_id !== workspaceId
  )
    return false
  if (
    path.trim() &&
    status.relative_path !== path.trim() &&
    status.project_path !== path.trim()
  )
    return false
  return action === "init"
    ? status.index_state === "unindexed"
    : status.index_state === "indexed"
}

export function codeGraphVerified(
  status: CodeGraphWorkspaceStatus,
  action: CodeGraphWorkspaceAction,
  workspaceId: string,
  path: string
): boolean {
  return (
    codeGraphActionAllowed(status, "sync", workspaceId, path) &&
    (action === "init" || status.freshness === "fresh")
  )
}
