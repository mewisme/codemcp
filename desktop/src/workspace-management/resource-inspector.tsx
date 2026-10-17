import { cn } from "cn"
import { useNavigate } from "react-router-dom"

import { MatchCut } from "@/components/keyframery/match-cut"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer, WorkspaceManagementClient } from "./client"
import type { useWorkspaceContext } from "./context"
import { ContainerDetail, WorkspaceDetail } from "./details"
import { panelHeight, type ResourceKind } from "./model"
import type { useWorkspaceMutations } from "./mutations"
import { resourcePath } from "./route"

export function WorkspaceResourceDetails({
  client,
  connected,
  kind,
  id,
  selectedMissing,
  selectedWorkspace,
  selectedContainer,
  workspaces,
  containers,
  mutationFlow,
  contextFlow,
}: {
  client: WorkspaceManagementClient
  connected: boolean
  kind: ResourceKind
  id: string | null
  selectedMissing: boolean
  selectedWorkspace: Workspace | null
  selectedContainer: WorkspaceContainer | null
  workspaces: Workspace[]
  containers: WorkspaceContainer[]
  mutationFlow: ReturnType<typeof useWorkspaceMutations>
  contextFlow: ReturnType<typeof useWorkspaceContext>
}) {
  const navigate = useNavigate()
  const { busy, apply, setEditor, setDanger } = mutationFlow
  const {
    context,
    contextLoading,
    contextError,
    contextProgress,
    readContext,
    cancelContext,
  } = contextFlow
  return (
    <>
      {id ? (
        selectedMissing ? (
          <Card
            data-workspace-inspector
            size="sm"
            className={cn(
              "flex min-w-0 flex-col items-center justify-center gap-4",
              panelHeight
            )}
          >
            <Empty>
              <EmptyHeader>
                <EmptyTitle>Resource unavailable</EmptyTitle>
                <EmptyDescription>
                  The selected resource is no longer registered.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
            <Button
              variant="outline"
              onClick={() => navigate(resourcePath(kind))}
            >
              Back to {kind}
            </Button>
          </Card>
        ) : selectedWorkspace ? (
          <MatchCut
            id={`workspace-resource:${selectedWorkspace.id}`}
            className="h-full min-w-0"
          >
            <WorkspaceDetail
              key={selectedWorkspace.id}
              client={client}
              connected={connected}
              workspace={selectedWorkspace}
              containers={containers}
              busy={busy}
              onEdit={setEditor}
              onDanger={setDanger}
              onRevoke={(path) => void apply("access-remove", path)}
              onMember={(container, action) =>
                void apply(action, selectedWorkspace.id, container.id)
              }
              onClose={() => navigate(resourcePath(kind))}
              onContext={(options) => void readContext(options)}
              onCancelContext={cancelContext}
              context={context}
              contextLoading={contextLoading}
              contextProgress={contextProgress}
              contextError={contextError}
            />
          </MatchCut>
        ) : selectedContainer ? (
          <MatchCut
            id={`workspace-resource:${selectedContainer.id}`}
            className="h-full min-w-0"
          >
            <ContainerDetail
              key={selectedContainer.id}
              container={selectedContainer}
              workspaces={workspaces}
              busy={busy}
              onEdit={setEditor}
              onDanger={setDanger}
              onMember={(workspace, action) =>
                void apply(action, workspace.id, selectedContainer.id)
              }
              onClose={() => navigate(resourcePath(kind))}
            />
          </MatchCut>
        ) : null
      ) : null}
    </>
  )
}
