import { ArrowRight, Bot } from "lucide-react"
import { useNavigate } from "react-router-dom"

import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"

import type { OperatorAgent } from "../operator/client"
import { CardLink } from "./components"
import type { HomeInsights } from "./insights"

export function CurrentWorkCard({ insights, connected, activeAgents }: {
  insights: HomeInsights
  connected: boolean
  activeAgents: OperatorAgent[]
}) {
  const navigate = useNavigate()
  return (
          <Card size="sm" data-home-active-work className="min-w-0">
            <CardHeader>
              <div className="flex items-center gap-2">
                <Bot className="size-4 text-muted-foreground" />
                <CardTitle>Current work</CardTitle>
              </div>
              <CardDescription>
                Agents currently processing tasks in this runtime
              </CardDescription>
              <CardAction>
                <CardLink
                  label="All agents"
                  onClick={() => navigate("/agents")}
                />
              </CardAction>
            </CardHeader>
            <CardContent>
              {insights.loading && insights.agents === null && connected ? (
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              ) : insights.agents === null ? (
                <p className="text-sm text-muted-foreground">
                  Agent activity is unavailable until the runtime responds.
                </p>
              ) : activeAgents.length ? (
                <ItemGroup>
                  {activeAgents.slice(0, 4).map((agent) => (
                    <Item size="sm" variant="muted" asChild key={agent.id}>
                      <button
                        className="w-full min-w-0 flex-nowrap text-left"
                        onClick={() =>
                          navigate(
                            `/agents?workspace_id=${encodeURIComponent(agent.workspace_id)}&resource_id=${encodeURIComponent(agent.id)}`
                          )
                        }
                        aria-label={`Inspect agent ${agent.id}`}
                      >
                        <ItemMedia variant="icon">
                          <Bot />
                        </ItemMedia>
                        <ItemContent className="min-w-0">
                          <ItemTitle className="truncate">{agent.id}</ItemTitle>
                          <ItemDescription className="truncate">
                            {agent.workspace_id} · {agent.backend || "Agent"}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions className="shrink-0">
                          <SemanticStatusBadge status={agent.state} />
                          <ArrowRight />
                        </ItemActions>
                      </button>
                    </Item>
                  ))}
                </ItemGroup>
              ) : (
                <Empty className="min-h-32">
                  <EmptyHeader>
                    <EmptyTitle>No active agents</EmptyTitle>
                    <EmptyDescription>
                      Managed work will appear here when an agent starts.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </CardContent>
          </Card>

  )
}
