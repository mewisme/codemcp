import { cn } from "cn"
import { Plus, RefreshCw } from "lucide-react"
import { useMemo, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"

import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useReportDataHealth } from "@/runtime/data-health-context"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../shell/page-header-actions"
import { useDesktopTitlebarSlots } from "../shell/titlebar-slots"
import { useStatusToast } from "../shell/use-status-toast"
import {
  createWorkspaceManagementClient,
  type WorkspaceBinding,
  type WorkspaceManagementClient,
} from "./client"
import { useWorkspaceContext } from "./context"
import { DangerDialog, OperationDialog } from "./dialogs"
import type { ResourceKind } from "./model"
import { useWorkspaceMutations } from "./mutations"
import { WorkspaceResourceDetails } from "./resource-inspector"
import { WorkspaceResourceList } from "./resource-list"
import { useWorkspaceResources } from "./resources"
import { readRoute, resourcePath } from "./route"
import { selectWorkspaceResources } from "./selectors"

export function DesktopWorkspaceManagement({
  phase,
  binding,
  client: providedClient,
}: {
  phase: DesktopShellPhase
  binding: WorkspaceBinding
  client?: WorkspaceManagementClient
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const { pageActions } = useDesktopTitlebarSlots()
  const { kind, id } = readRoute(location.pathname)
  const { targetId, generation, runId } = binding
  const client = useMemo(
    () =>
      providedClient ??
      createWorkspaceManagementClient({ targetId, generation, runId }),
    [providedClient, targetId, generation, runId]
  )
  const connected = phase === "connected"
  const [search, setSearch] = useState("")
  const { workspaces, containers, loading, error, refresh } =
    useWorkspaceResources(client, connected)
  useStatusToast({ id: "desktop-workspace-management-error", message: error })
  useReportDataHealth(error ? "error" : null)
  const { selectedWorkspace, selectedContainer, chosen, choices, filtered } =
    selectWorkspaceResources(kind, id, workspaces, containers, search)
  const contextFlow = useWorkspaceContext({
    client,
    selectedWorkspace,
    id,
    kind,
    runId,
  })
  const mutationFlow = useWorkspaceMutations({
    client,
    connected,
    kind,
    id,
    selectedWorkspace,
    selectedContainer,
    containers,
    navigate,
    refresh,
  })
  const { busy, editor, setEditor, danger, setDanger, apply } = mutationFlow
  const selectedMissing = Boolean(id && !loading && !error && !chosen)
  return (
    <section
      data-workspace-management
      className="flex h-full min-h-0 min-w-0 flex-col gap-4"
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh workspaces">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh workspaces"
            disabled={!connected || loading || busy}
            onClick={() => void refresh()}
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
        <DesktopPageActionTooltip
          label={kind === "workspaces" ? "Register workspace" : "New container"}
        >
          <DesktopPageActionButton
            size="sm"
            aria-label={
              pageActions
                ? kind === "workspaces"
                  ? "Register workspace"
                  : "New container"
                : undefined
            }
            disabled={!connected || busy}
            onClick={() =>
              setEditor(kind === "workspaces" ? "register" : "container-create")
            }
          >
            <Plus />
            <span data-desktop-action-label>
              {kind === "workspaces" ? "Register" : "New container"}
            </span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>

      <Tabs
        value={kind}
        onValueChange={(value) => {
          setSearch("")
          navigate(resourcePath(value as ResourceKind))
        }}
        className="min-w-0 gap-4"
      >
        <TabsList
          variant="line"
          aria-label="Workspace management sections"
          className="min-w-0 flex-wrap justify-start gap-y-1"
        >
          <TabsTrigger value="workspaces">Workspaces</TabsTrigger>
          <TabsTrigger value="containers">Containers</TabsTrigger>
        </TabsList>
      </Tabs>
      <div
        data-workspace-management-columns
        className={cn(
          "grid min-h-0 min-w-0 flex-1 items-stretch gap-4",
          id &&
            "@min-[56rem]/panes:grid-cols-[minmax(0,1.1fr)_minmax(25rem,0.9fr)]"
        )}
      >
        <WorkspaceResourceList
          kind={kind}
          id={id}
          choices={choices}
          filtered={filtered}
          loading={loading}
          connected={connected}
          search={search}
          setSearch={setSearch}
          onSelect={(resourceId) => navigate(resourcePath(kind, resourceId))}
          onCreate={() =>
            setEditor(kind === "workspaces" ? "register" : "container-create")
          }
          onRetry={() => void refresh()}
        />

        <WorkspaceResourceDetails
          client={client}
          connected={connected}
          kind={kind}
          id={id}
          selectedMissing={selectedMissing}
          selectedWorkspace={selectedWorkspace}
          selectedContainer={selectedContainer}
          workspaces={workspaces}
          containers={containers}
          mutationFlow={mutationFlow}
          contextFlow={contextFlow}
        />
      </div>

      <OperationDialog
        action={editor}
        onClose={() => setEditor(null)}
        onApply={(action, value, resolution) =>
          apply(action, value, id ?? "", resolution)
        }
        busy={busy}
        selected={selectedWorkspace}
        container={selectedContainer}
      />
      <DangerDialog
        action={danger}
        onClose={() => setDanger(null)}
        onApply={(action) => apply(action)}
        busy={busy}
        id={id ?? ""}
      />
    </section>
  )
}
