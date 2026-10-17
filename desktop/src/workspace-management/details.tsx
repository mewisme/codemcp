import { cn } from "cn"
import { ArrowLeft, Copy, MoreHorizontal, Plus, Trash2, X } from "lucide-react"
import { useState } from "react"

import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import type { Workspace } from "@/lib/runtime-domain"

import { useStatusToast } from "../shell/use-status-toast"
import type {
  ProjectContextOptions,
  WorkspaceContainer,
  WorkspaceManagementClient,
} from "./client"
import { WorkspaceCodeGraph } from "./codegraph"
import { WorkspaceContextControls } from "./context-controls"
import { type DangerAction, type EditorAction, panelHeight } from "./model"

export function WorkspaceDetail({
  workspace,
  client,
  connected,
  containers,
  busy,
  onEdit,
  onDanger,
  onRevoke,
  onMember,
  onClose,
  onContext,
  onCancelContext,
  context,
  contextLoading,
  contextProgress,
  contextError,
}: {
  workspace: Workspace
  client: WorkspaceManagementClient
  connected: boolean
  containers: WorkspaceContainer[]
  busy: boolean
  onEdit: (action: EditorAction) => void
  onDanger: (action: DangerAction) => void
  onRevoke: (path: string) => void
  onMember: (
    container: WorkspaceContainer,
    action: "container-add" | "container-remove"
  ) => void
  onClose: () => void
  onContext: (options?: ProjectContextOptions) => void
  onCancelContext: () => void
  context: unknown
  contextLoading: boolean
  contextProgress: number | null
  contextError: string
}) {
  const [section, setSection] = useState("overview")
  useStatusToast({
    id: `desktop-workspace-${workspace.id}-error`,
    message: workspace.error ? `${workspace.id}: ${workspace.error}` : null,
  })
  useStatusToast({
    id: `desktop-workspace-${workspace.id}-context-error`,
    message: contextError,
  })
  const membership = containers.filter((container) =>
    container.workspace_ids?.includes(workspace.id)
  )
  return (
    <Card
      data-workspace-inspector
      size="sm"
      className={cn(
        "flex min-w-0 flex-col gap-0 overflow-hidden py-0",
        panelHeight
      )}
    >
      <CardHeader className="shrink-0 border-b py-4">
        <div className="flex min-w-0 flex-wrap items-start gap-3">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Back to workspaces"
            className="@min-[56rem]/panes:hidden"
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <div className="min-w-0 flex-1">
            <CardTitle className="break-all">{workspace.id}</CardTitle>
            <CardDescription className="break-all" title={workspace.path}>
              {workspace.path}
            </CardDescription>
          </div>
          <StatusBadge
            tone={workspace.available === false ? "error" : "success"}
          >
            {workspace.available === false ? "Unavailable" : "Available"}
          </StatusBadge>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Workspace actions"
                title="Workspace actions"
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem
                onSelect={() =>
                  void navigator.clipboard?.writeText(workspace.id)
                }
              >
                <Copy /> Copy ID
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={busy}
                onSelect={() => onEdit("relocate")}
              >
                Relocate
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={busy}
                onSelect={() => onDanger("unregister")}
              >
                Unregister
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                disabled={busy}
                onSelect={() => onDanger("purge")}
              >
                <Trash2 /> Purge state
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close workspace inspector"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      </CardHeader>
      <Tabs
        value={section}
        onValueChange={setSection}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <DetailTabsList
          aria-label="Workspace detail sections"
          className="mx-2 h-auto min-w-0 shrink-0 flex-wrap justify-start gap-y-1 sm:mx-4"
        >
          <TabsTrigger value="overview" className="text-xs sm:text-sm">
            Overview
          </TabsTrigger>
          <TabsTrigger value="access" className="text-xs sm:text-sm">
            Access
          </TabsTrigger>
          <TabsTrigger value="containers" className="text-xs sm:text-sm">
            Containers
          </TabsTrigger>
          <TabsTrigger value="context" className="text-xs sm:text-sm">
            Context
          </TabsTrigger>
          <TabsTrigger value="codegraph" className="text-xs sm:text-sm">
            CodeGraph
          </TabsTrigger>
        </DetailTabsList>
        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
          <TabsContent value="overview" className="m-0 flex flex-col gap-4 p-4">
            <div className="grid gap-3">
              <div className="min-w-0 rounded-lg border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">Project root</p>
                <p className="mt-1 min-w-0 font-mono text-sm break-all whitespace-normal">
                  {workspace.path}
                </p>
              </div>
              <div className="min-w-0 rounded-lg border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">
                  Additional access roots
                </p>
                <p className="mt-1 text-sm">
                  {workspace.allow_dirs?.length ?? 0}
                </p>
              </div>
              {workspace.legacy_ids?.length ? (
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">
                    Legacy workspace IDs
                  </p>
                  {workspace.legacy_ids.map((id) => (
                    <p className="font-mono text-xs break-all" key={id}>
                      {id}
                    </p>
                  ))}
                </div>
              ) : null}
            </div>
          </TabsContent>
          <TabsContent value="access" className="m-0 flex flex-col gap-4 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">
                Additional directories the workspace can access.
              </p>
              <Button
                size="sm"
                onClick={() => onEdit("access-add")}
                disabled={busy}
              >
                <Plus /> Allow directory
              </Button>
            </div>
            {workspace.allow_dirs?.length ? (
              <div className="flex flex-col gap-2">
                {workspace.allow_dirs.map((dir) => (
                  <div
                    className="flex min-w-0 items-center justify-between gap-2 rounded-md border p-3"
                    key={dir}
                  >
                    <span className="min-w-0 font-mono text-xs break-all">
                      {dir}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={`Revoke access ${dir}`}
                      onClick={() => onRevoke(dir)}
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                No additional allowed directories.
              </p>
            )}
          </TabsContent>
          <TabsContent
            value="containers"
            className="m-0 flex flex-col gap-3 p-4"
          >
            <p className="text-sm text-muted-foreground">
              {membership.length} containers include this workspace.
            </p>
            {containers.length ? (
              containers.map((container) => {
                const included =
                  container.workspace_ids?.includes(workspace.id) ?? false
                return (
                  <div
                    className="flex items-center justify-between gap-2 rounded-md border p-3"
                    key={container.id}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {container.name}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {container.id}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant={included ? "outline" : "secondary"}
                      disabled={busy}
                      onClick={() =>
                        onMember(
                          container,
                          included ? "container-remove" : "container-add"
                        )
                      }
                    >
                      {included ? "Remove" : "Add"}
                    </Button>
                  </div>
                )
              })
            ) : (
              <p className="text-sm text-muted-foreground">
                Create a container to organize workspaces.
              </p>
            )}
          </TabsContent>
          <TabsContent value="context" className="m-0 flex flex-col gap-3 p-4">
            <WorkspaceContextControls
              value={context}
              loading={contextLoading}
              progress={contextProgress}
              onRead={onContext}
              onCancel={onCancelContext}
            />
          </TabsContent>
          <TabsContent value="codegraph" className="m-0 min-w-0 p-4">
            <WorkspaceCodeGraph
              client={client}
              workspaceId={workspace.id}
              workspacePath={workspace.path}
              available={connected && workspace.available !== false}
            />
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </Card>
  )
}

export function ContainerDetail({
  container,
  workspaces,
  busy,
  onEdit,
  onDanger,
  onMember,
  onClose,
}: {
  container: WorkspaceContainer
  workspaces: Workspace[]
  busy: boolean
  onEdit: (action: EditorAction) => void
  onDanger: (action: DangerAction) => void
  onMember: (
    workspace: Workspace,
    action: "container-add" | "container-remove"
  ) => void
  onClose: () => void
}) {
  const [section, setSection] = useState("overview")
  const members = new Set(container.workspace_ids ?? [])
  return (
    <Card
      data-workspace-inspector
      size="sm"
      className={cn(
        "flex min-w-0 flex-col gap-0 overflow-hidden py-0",
        panelHeight
      )}
    >
      <CardHeader className="shrink-0 border-b py-4">
        <div className="flex min-w-0 flex-wrap items-start gap-3">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Back to containers"
            className="@min-[56rem]/panes:hidden"
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <div className="min-w-0 flex-1">
            <CardTitle className="break-all">{container.name}</CardTitle>
            <CardDescription className="break-all">
              {container.id}
            </CardDescription>
          </div>
          <Badge variant="outline">{members.size} members</Badge>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Container actions"
                title="Container actions"
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem
                disabled={busy}
                onSelect={() => onEdit("container-rename")}
              >
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() =>
                  void navigator.clipboard?.writeText(container.id)
                }
              >
                <Copy /> Copy ID
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={busy}
                onSelect={() => onDanger("container-delete")}
              >
                <Trash2 /> Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Close container inspector"
            onClick={onClose}
          >
            Close
          </Button>
        </div>
      </CardHeader>
      <Tabs
        value={section}
        onValueChange={setSection}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <DetailTabsList
          aria-label="Container detail sections"
          className="mx-4 min-w-0 shrink-0 flex-wrap justify-start gap-y-1"
        >
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="members">Members</TabsTrigger>
        </DetailTabsList>
        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
          <TabsContent value="overview" className="m-0 flex flex-col gap-4 p-4">
            <div className="rounded-md border bg-muted/20 p-3">
              <p className="text-xs text-muted-foreground">Container ID</p>
              <p className="mt-1 font-mono text-sm break-all">{container.id}</p>
            </div>
            <p className="text-sm text-muted-foreground">
              A container groups registered workspaces; deleting it does not
              delete those workspaces.
            </p>
          </TabsContent>
          <TabsContent value="members" className="m-0 flex flex-col gap-3 p-4">
            <p className="text-sm text-muted-foreground">
              Assign or remove registered workspaces from this container.
            </p>
            {workspaces.length ? (
              workspaces.map((workspace) => {
                const included = members.has(workspace.id)
                return (
                  <div
                    className="flex min-w-0 items-center justify-between gap-2 rounded-md border p-3"
                    key={workspace.id}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {workspace.id}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {workspace.path}
                      </p>
                    </div>
                    <Button
                      variant={included ? "outline" : "secondary"}
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        onMember(
                          workspace,
                          included ? "container-remove" : "container-add"
                        )
                      }
                    >
                      {included ? "Remove" : "Add"}
                    </Button>
                  </div>
                )
              })
            ) : (
              <p className="text-sm text-muted-foreground">
                Register a workspace to add members.
              </p>
            )}
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </Card>
  )
}
