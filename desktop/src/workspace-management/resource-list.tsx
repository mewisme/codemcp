import { cn } from "cn"
import { ArrowRight, Boxes, FolderKanban, FolderPlus, Search } from "lucide-react"
import type { ReactNode } from "react"
import type { Dispatch, SetStateAction } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { ListCut } from "@/components/keyframery/list-cut"
import { LoadCut } from "@/components/keyframery/load-cut"
import { MatchCut } from "@/components/keyframery/match-cut"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer } from "./client"
import { panelHeight, type ResourceKind } from "./model"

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

export function WorkspaceResourceList({
  kind, id, choices, filtered, loading, connected, search, setSearch,
  onSelect, onCreate,
}: {
  kind: ResourceKind
  id: string | null
  choices: Array<Workspace | WorkspaceContainer>
  filtered: Array<Workspace | WorkspaceContainer>
  loading: boolean
  connected: boolean
  search: string
  setSearch: Dispatch<SetStateAction<string>>
  onSelect: (id: string) => void
  onCreate: () => void
}) {
  return (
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
                        onCreate()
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
                                    onSelect(item.id)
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


  )
}
