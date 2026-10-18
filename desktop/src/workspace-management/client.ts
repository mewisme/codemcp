import type { Workspace } from "@/lib/runtime-domain"
import { invokeDesktopRuntimeOperation } from "@/native"
import { readDesktopTransfer, type TransferProgress } from "@/runtime/transfer"

export { readDesktopTransfer } from "@/runtime/transfer"

export type WorkspaceContainer = {
  id: string
  name: string
  workspace_ids?: string[]
}

export type ProjectContextOptions = {
  Path?: string
  MaxInstructionBytes?: number
  MaxSectionBytes?: number
  MaxLinesPerSection?: number
  MemoryQuery?: string
  MaxMemoryEntries?: number
  MaxMemoryBytes?: number
  IncludeGit?: boolean
  IncludeMemory?: boolean
  IncludeSkills?: boolean
}

export const defaultProjectContextOptions: ProjectContextOptions = {
  MaxInstructionBytes: 65536,
  MaxSectionBytes: 16384,
  MaxLinesPerSection: 200,
  MaxMemoryEntries: 12,
  MaxMemoryBytes: 8192,
  IncludeGit: true,
  IncludeMemory: true,
  IncludeSkills: true,
}

export type CodeGraphWorkspaceStatus = {
  runtime: {
    enabled: boolean
    resolution: { source: string; verified: boolean; path?: string }
    managed_installed: boolean
    managed_supported: boolean
  }
  workspace_id: string
  project_path: string
  relative_path: string
  index_state: "indexed" | "unindexed"
  freshness: "fresh" | "dirty" | "unknown"
  dirty_reason?: string
  last_initialized_at?: string
  last_synced_at?: string
  diagnostic?: string
}

export type CodeGraphWorkspaceActionResult = {
  status: CodeGraphWorkspaceStatus
  output?: string
  skipped?: boolean
  reason?: string
}

export type CodeGraphWorkspaceAction = "init" | "sync"

export type WorkspaceOperation =
  | "workspace.register"
  | "workspace.relocate"
  | "workspace.unregister"
  | "workspace.purge"
  | "workspace.access.add"
  | "workspace.access.remove"
  | "workspace.container.create"
  | "workspace.container.rename"
  | "workspace.container.delete"
  | "workspace.container.add"
  | "workspace.container.remove"

export interface WorkspaceManagementClient {
  list(): Promise<Workspace[]>
  show(workspaceId: string): Promise<Workspace>
  access(workspaceId: string): Promise<string[]>
  containers(): Promise<WorkspaceContainer[]>
  showContainer(containerId: string): Promise<WorkspaceContainer>
  memberships(workspaceId: string): Promise<WorkspaceContainer[]>
  context(
    workspaceId: string,
    onProgress?: TransferProgress,
    signal?: AbortSignal,
    options?: ProjectContextOptions
  ): Promise<unknown>
  codeGraphStatus(
    workspaceId: string,
    path?: string
  ): Promise<CodeGraphWorkspaceStatus>
  codeGraphAction(
    action: CodeGraphWorkspaceAction,
    workspaceId: string,
    path?: string
  ): Promise<CodeGraphWorkspaceActionResult>
  mutate(
    operation: WorkspaceOperation,
    input: Record<string, unknown>,
    confirmed?: boolean
  ): Promise<unknown>
}

export type WorkspaceBinding = {
  targetId: string
  generation?: number
  runId?: string
}

export type WorkspaceRelocationResolution =
  "" | "destination" | "registered" | "merge"

/**
 * Bind every read and mutation to the selected Go runtime. No operation uses
 * the local Windows filesystem or bypasses the application's workspace service.
 */
export function createWorkspaceManagementClient({
  targetId,
  generation,
  runId,
}: WorkspaceBinding): WorkspaceManagementClient {
  function invoke<T>(operation: string, input?: unknown, confirmed = false) {
    if (
      !targetId ||
      targetId.trim() !== targetId ||
      !runId ||
      runId.trim() !== runId ||
      !Number.isSafeInteger(generation) ||
      generation! < 0
    ) {
      return Promise.reject(
        new Error("Workspace management requires a bound runtime session")
      )
    }
    return invokeDesktopRuntimeOperation<T>(
      operation,
      input,
      confirmed,
      targetId,
      generation,
      runId
    )
  }
  return {
    list: () => invoke<Workspace[]>("workspace.list"),
    show: (workspaceId) =>
      invoke<Workspace>("workspace.show", { ID: workspaceId }),
    access: (workspaceId) =>
      invoke<string[]>("workspace.access.list", { ID: workspaceId }),
    containers: () => invoke<WorkspaceContainer[]>("workspace.container.list"),
    showContainer: (containerId) =>
      invoke<WorkspaceContainer>("workspace.container.show", {
        ID: containerId,
      }),
    memberships: (workspaceId) =>
      invoke<WorkspaceContainer[]>("workspace.container.membership.list", {
        WorkspaceID: workspaceId,
      }),
    context: (workspaceId, onProgress, signal, options = {}) =>
      readDesktopTransfer(
        invoke,
        "project.context.read",
        { WorkspaceID: workspaceId, Options: options },
        onProgress,
        signal
      ),
    codeGraphStatus: (workspaceId, path) =>
      invoke<CodeGraphWorkspaceStatus>(
        "integration.codegraph.workspace.status",
        {
          workspace_id: workspaceId,
          ...(path?.trim() ? { path: path.trim() } : {}),
        }
      ),
    codeGraphAction: (action, workspaceId, path) =>
      invoke<CodeGraphWorkspaceActionResult>(
        `integration.codegraph.workspace.${action}`,
        {
          workspace_id: workspaceId,
          ...(path?.trim() ? { path: path.trim() } : {}),
        },
        true
      ),
    mutate: (operation, input, confirmed) =>
      invoke(operation, input, confirmed),
  }
}

export function workspaceMutationInput(
  action:
    | "register"
    | "relocate"
    | "access-add"
    | "access-remove"
    | "unregister"
    | "purge"
    | "container-create"
    | "container-rename"
    | "container-delete"
    | "container-add"
    | "container-remove",
  id: string,
  value = "",
  resolution: WorkspaceRelocationResolution = ""
): {
  operation: WorkspaceOperation
  input: Record<string, unknown>
  confirmed: boolean
} {
  switch (action) {
    case "register":
      return {
        operation: "workspace.register",
        input: { Path: value.trim() },
        confirmed: false,
      }
    case "relocate":
      return {
        operation: "workspace.relocate",
        input: {
          workspace_id: id,
          path: value.trim(),
          ...(resolution ? { resolution } : {}),
        },
        confirmed: false,
      }
    case "access-add":
    case "access-remove":
      return {
        operation: `workspace.access.${action === "access-add" ? "add" : "remove"}`,
        input: { ID: id, Path: value.trim() },
        confirmed: false,
      }
    case "unregister":
      return {
        operation: "workspace.unregister",
        input: { ID: id },
        confirmed: false,
      }
    case "purge":
      return {
        operation: "workspace.purge",
        input: { Target: id, Confirm: true },
        confirmed: true,
      }
    case "container-create":
      return {
        operation: "workspace.container.create",
        input: { Name: value.trim() },
        confirmed: false,
      }
    case "container-rename":
      return {
        operation: "workspace.container.rename",
        input: { ID: id, Name: value.trim() },
        confirmed: false,
      }
    case "container-delete":
      return {
        operation: "workspace.container.delete",
        input: { ID: id },
        confirmed: true,
      }
    case "container-add":
    case "container-remove":
      return {
        operation: `workspace.container.${action === "container-add" ? "add" : "remove"}`,
        input: { ContainerID: id, WorkspaceIDs: [value] },
        confirmed: false,
      }
  }
}
