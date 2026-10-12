import { CircleCheck, FolderKanban } from "lucide-react"
import { useNavigate } from "react-router-dom"

import { StatusBadge } from "@/components/display/status-badge"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"

import { CardLink } from "./components"

export function ProjectAccessCard({ importantWorkspaces, workspaces, overviewLoading, connected, status }: {
  importantWorkspaces: Workspace[]
  workspaces: Workspace[]
  overviewLoading: boolean
  connected: boolean
  status: StatusOverview | null
}) {
  const navigate = useNavigate()
  return (
          <Card size="sm" data-home-workspaces className="min-w-0">
            <CardHeader>
              <div className="flex items-center gap-2">
                <FolderKanban className="size-4 text-muted-foreground" />
                <CardTitle>Project access</CardTitle>
              </div>
              <CardDescription>
                Registered paths and availability
              </CardDescription>
              <CardAction>
                <CardLink
                  label="All workspaces"
                  onClick={() => navigate("/workspaces")}
                />
              </CardAction>
            </CardHeader>
            <CardContent>
              {(overviewLoading || (connected && status === null)) &&
              !workspaces.length ? (
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : importantWorkspaces.length ? (
                <ItemGroup>
                  {importantWorkspaces.map((workspace) => (
                    <Item size="sm" variant="muted" key={workspace.id} asChild>
                      <button
                        onClick={() => navigate("/workspaces")}
                        className="w-full min-w-0 flex-nowrap text-left"
                      >
                        <ItemContent className="min-w-0">
                          <ItemTitle className="truncate">
                            {workspace.id}
                          </ItemTitle>
                          <ItemDescription
                            className="truncate"
                            title={workspace.path}
                          >
                            {workspace.path}
                          </ItemDescription>
                        </ItemContent>
                        {workspace.available === false ? (
                          <StatusBadge tone="error">Unavailable</StatusBadge>
                        ) : (
                          <CircleCheck
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-label="Available"
                          />
                        )}
                      </button>
                    </Item>
                  ))}
                </ItemGroup>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No registered projects. Open Workspaces to review
                  registration.
                </p>
              )}
            </CardContent>
          </Card>


  )
}
