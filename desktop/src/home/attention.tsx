import { ArrowRight, CircleAlert, FolderKanban, ShieldCheck } from "lucide-react"
import { useNavigate } from "react-router-dom"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item"
import type { ApprovalRequest } from "@/lib/api-types"
import type { Workspace } from "@/lib/runtime-domain"

export function AttentionCard({ hasIssues, unavailable, serviceIssues, pendingRequests }: {
  hasIssues: boolean
  unavailable: Workspace[]
  serviceIssues: string[]
  pendingRequests: ApprovalRequest[]
}) {
  const navigate = useNavigate()
  return (
    <>
          {hasIssues ? (
            <Card size="sm" data-home-attention>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <CircleAlert className="size-4 text-destructive" />
                  <CardTitle>Needs attention</CardTitle>
                </div>
                <CardDescription>
                  Issues and decisions that can be acted on now
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                {unavailable.length > 0 && (
                  <Item size="sm" variant="muted" asChild>
                    <button
                      onClick={() => navigate("/workspaces")}
                      className="w-full min-w-0 flex-nowrap text-left"
                    >
                      <ItemMedia variant="icon">
                        <FolderKanban />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle>
                          {unavailable.length} unavailable{" "}
                          {unavailable.length === 1
                            ? "workspace"
                            : "workspaces"}
                        </ItemTitle>
                        <ItemDescription>
                          Check workspace paths and access.
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions className="shrink-0">
                        <ArrowRight />
                      </ItemActions>
                    </button>
                  </Item>
                )}
                {serviceIssues.length > 0 && (
                  <Item size="sm" variant="muted" asChild>
                    <button
                      onClick={() => navigate("/connections")}
                      className="w-full min-w-0 flex-nowrap text-left"
                    >
                      <ItemMedia variant="icon">
                        <CircleAlert />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle>
                          {serviceIssues.join(", ")} needs review
                        </ItemTitle>
                        <ItemDescription>
                          Inspect service readiness and configuration.
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions className="shrink-0">
                        <ArrowRight />
                      </ItemActions>
                    </button>
                  </Item>
                )}
                {pendingRequests.slice(0, 2).map((request) => (
                  <Item size="sm" variant="muted" asChild key={request.id}>
                    <button
                      onClick={() =>
                        navigate(
                          `/approvals?workspace_id=${encodeURIComponent(request.workspace_id)}&resource_id=${encodeURIComponent(request.id)}`
                        )
                      }
                      aria-label={`Review approval ${request.id}`}
                      className="w-full min-w-0 flex-nowrap text-left"
                    >
                      <ItemMedia variant="icon">
                        <ShieldCheck />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle className="truncate">
                          {request.title || "Approval required"}
                        </ItemTitle>
                        <ItemDescription className="truncate">
                          {request.workspace_id} · Awaiting your decision
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions className="shrink-0">
                        <ArrowRight />
                      </ItemActions>
                    </button>
                  </Item>
                ))}
                {pendingRequests.length > 2 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => navigate("/approvals")}
                  >
                    Review all {pendingRequests.length} approvals
                  </Button>
                )}
              </CardContent>
            </Card>
          ) : null}


    </>
  )
}
