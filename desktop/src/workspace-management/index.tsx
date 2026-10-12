import { cn } from "cn"
import {
  ArrowRight,
  Boxes,
  FolderKanban,
  FolderPlus,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { toast } from "sonner"

import { StatusBadge } from "@/components/display/status-badge"
import { ListCut } from "@/components/keyframery/list-cut"
import { LoadCut } from "@/components/keyframery/load-cut"
import { MatchCut } from "@/components/keyframery/match-cut"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { Workspace } from "@/lib/runtime-domain"

import type { DesktopShellPhase } from "../runtime-shell"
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
  type WorkspaceContainer,
  type WorkspaceManagementClient,
  workspaceMutationInput,
} from "./client"
import { ContainerDetail, WorkspaceDetail } from "./details"
import { DangerDialog, OperationDialog } from "./dialogs"
import {
  type Action,
  type DangerAction,
  type EditorAction,
  panelHeight,
  type ResourceKind,
} from "./model"

function readRoute(pathname: string): {
  kind: ResourceKind
  id: string | null
} {
  const segments = pathname.split("/").filter(Boolean)
  if (segments[0] !== "workspaces") return { kind: "workspaces", id: null }
  if (segments[1] === "containers")
    return {
      kind: "containers",
      id: segments[2] ? decodeURIComponent(segments[2]) : null,
    }
  return {
    kind: "workspaces",
    id: segments[1] ? decodeURIComponent(segments[1]) : null,
  }
}
function resourcePath(kind: ResourceKind, id?: string) {
  if (kind === "containers")
    return id
      ? `/workspaces/containers/${encodeURIComponent(id)}`
      : "/workspaces/containers"
  return id ? `/workspaces/${encodeURIComponent(id)}` : "/workspaces"
}
function displayError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// Only the opened resource participates in a master/detail match cut.
// Registering every row would clone large lists on ordinary navigation.
function SelectedResourceCut({
  selected,
  id,
  children,
}: {
  selected: boolean
  id: string
  children: ReactNode
}) {
  return selected ? (
    <MatchCut id={`workspace-resource:${id}`} className="min-w-0">
      {children}
    </MatchCut>
  ) : (
    children
  )
}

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
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [containers, setContainers] = useState<WorkspaceContainer[]>([])
  const [search, setSearch] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [editor, setEditor] = useState<EditorAction | null>(null)
  const [danger, setDanger] = useState<DangerAction | null>(null)
  const [context, setContext] = useState<unknown>(null)
  const [contextLoading, setContextLoading] = useState(false)
  const [contextError, setContextError] = useState("")
  const [contextProgress, setContextProgress] = useState<number | null>(null)
  const requestEpoch = useRef(0)
  const contextEpoch = useRef(0)
  const contextAbort = useRef<AbortController | null>(null)

  useStatusToast({ id: "desktop-workspace-management-error", message: error })

  const refresh = useCallback(async () => {
    const epoch = ++requestEpoch.current
    if (!connected) {
      setWorkspaces([])
      setContainers([])
      setLoading(false)
      return
    }
    setLoading(true)
    const [workspaceResult, containerResult] = await Promise.allSettled([
      client.list(),
      client.containers(),
    ])
    if (epoch !== requestEpoch.current) return
    if (workspaceResult.status === "fulfilled")
      setWorkspaces(workspaceResult.value)
    if (containerResult.status === "fulfilled")
      setContainers(containerResult.value)
    setError(
      [
        workspaceResult.status === "rejected"
          ? `Workspaces: ${displayError(workspaceResult.reason)}`
          : "",
        containerResult.status === "rejected"
          ? `Containers: ${displayError(containerResult.reason)}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    )
    setLoading(false)
  }, [client, connected])

  useEffect(() => {
    const epochRef = requestEpoch
    queueMicrotask(() => {
      void refresh()
    })
    return () => {
      epochRef.current++
    }
  }, [refresh])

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
  }, [id, kind, binding.runId])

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
  const selectedMissing = Boolean(id && !loading && !chosen)
  async function apply(action: Action, value = "", targetId = id ?? "") {
    if (busy || !connected) return
    setBusy(true)
    setError("")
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

  async function readContext() {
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
        controller.signal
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

  return (
    <section data-workspace-management className="flex min-w-0 flex-col gap-4">
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh workspaces">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh workspaces"
            title="Refresh workspaces"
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
          "grid min-w-0 gap-4",
          id && "min-[1800px]:grid-cols-[minmax(0,1.1fr)_minmax(28rem,0.9fr)]"
        )}
      >
        <Card
          size="sm"
          data-workspace-list
          className={cn(
            "flex min-w-0 flex-col gap-0 overflow-hidden py-0",
            panelHeight,
            id && "hidden min-[1800px]:flex"
          )}
        >
          <CardHeader className="shrink-0 gap-3 border-b py-4">
            <div className="flex items-start gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-muted/40">
                {kind === "workspaces" ? (
                  <FolderKanban className="size-4" />
                ) : (
                  <Boxes className="size-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <CardTitle>
                  {kind === "workspaces"
                    ? "Registered workspaces"
                    : "Workspace containers"}
                </CardTitle>
                <CardDescription>
                  {kind === "workspaces"
                    ? "Manage registered project roots and access."
                    : "Organize workspaces into groups."}
                </CardDescription>
              </div>
              <Badge variant="outline">{choices.length}</Badge>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                aria-label={
                  kind === "workspaces"
                    ? "Search workspaces"
                    : "Search containers"
                }
                placeholder={
                  kind === "workspaces"
                    ? "Search ID or path…"
                    : "Search container…"
                }
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <LoadCut
              loading={loading}
              hold={250}
              className="h-full min-h-0"
              skeleton={
                <div className="flex flex-col gap-3 p-4">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              }
            >
              {!filtered.length ? (
                <Empty className="min-h-56">
                  <EmptyHeader>
                    <EmptyTitle>
                      {search ? "No matching resources" : `No ${kind} yet`}
                    </EmptyTitle>
                    <EmptyDescription>
                      {search
                        ? "Try another name or ID."
                        : "Use the action in the header to create one."}
                    </EmptyDescription>
                  </EmptyHeader>
                  {!search && connected ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setEditor(
                          kind === "workspaces"
                            ? "register"
                            : "container-create"
                        )
                      }
                    >
                      <FolderPlus />{" "}
                      {kind === "workspaces"
                        ? "Register workspace"
                        : "Create container"}
                    </Button>
                  ) : null}
                </Empty>
              ) : (
                <ScrollArea
                  data-workspace-scroll
                  className="h-full min-h-0 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
                >
                  <ListCut className="w-full min-w-0">
                    <ItemGroup className="w-full min-w-0 gap-1 p-2">
                      {filtered.map((item) => {
                        const workspace =
                          kind === "workspaces" ? (item as Workspace) : null
                        const container =
                          kind === "containers"
                            ? (item as WorkspaceContainer)
                            : null
                        return (
                          <ListCut.Item
                            id={item.id}
                            key={item.id}
                            className="min-w-0"
                          >
                            <SelectedResourceCut
                              selected={id === item.id}
                              id={item.id}
                            >
                              <Item
                                size="sm"
                                variant="default"
                                asChild
                                className={cn(
                                  "w-full min-w-0 overflow-hidden rounded-md p-0 hover:bg-muted/60",
                                  id === item.id && "desktop-selected-surface"
                                )}
                              >
                                <button
                                  type="button"
                                  data-workspace-item={item.id}
                                  aria-label={`Inspect ${kind === "workspaces" ? "workspace" : "container"} ${item.id}`}
                                  aria-current={
                                    id === item.id ? "true" : undefined
                                  }
                                  onClick={() =>
                                    navigate(resourcePath(kind, item.id))
                                  }
                                  className="flex w-full min-w-0 flex-nowrap items-center gap-3 px-3 py-3 text-left"
                                >
                                  <ItemMedia variant="icon">
                                    {workspace ? <FolderKanban /> : <Boxes />}
                                  </ItemMedia>
                                  <ItemContent className="min-w-0 overflow-hidden">
                                    <ItemTitle className="break-all whitespace-normal">
                                      {container?.name ?? workspace?.id}
                                    </ItemTitle>
                                    <ItemDescription className="block w-full min-w-0 font-mono text-xs break-all whitespace-normal">
                                      {workspace?.path ?? container?.id}
                                    </ItemDescription>
                                    <span className="text-xs text-muted-foreground">
                                      {workspace
                                        ? `${workspace.allow_dirs?.length ?? 0} extra roots`
                                        : `${container?.workspace_ids?.length ?? 0} members`}
                                    </span>
                                  </ItemContent>
                                  {workspace ? (
                                    <StatusBadge
                                      tone={
                                        workspace.available === false
                                          ? "error"
                                          : "success"
                                      }
                                    >
                                      {workspace.available === false
                                        ? "Unavailable"
                                        : "Available"}
                                    </StatusBadge>
                                  ) : null}
                                  <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
                                </button>
                              </Item>
                            </SelectedResourceCut>
                          </ListCut.Item>
                        )
                      })}
                    </ItemGroup>
                  </ListCut>
                </ScrollArea>
              )}
            </LoadCut>
          </CardContent>
        </Card>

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
              className="min-w-0"
            >
              <WorkspaceDetail
                key={selectedWorkspace.id}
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
                onContext={() => void readContext()}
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
              className="min-w-0"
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
      </div>

      <OperationDialog
        action={editor}
        onClose={() => setEditor(null)}
        onApply={(action, value) => apply(action, value)}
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
