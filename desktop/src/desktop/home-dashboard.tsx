import { useNavigate } from "react-router-dom"
import {
  Activity,
  ArrowRight,
  Bot,
  CircleAlert,
  CircleCheck,
  FolderKanban,
  ServerCog,
  ShieldCheck,
} from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"
import { ValueCut } from "@/components/keyframery/value-cut"
import { StateCut } from "@/components/keyframery/state-cut"
import type { RuntimeTargetView } from "./native"
import type { DesktopShellPhase } from "./runtime-shell"
import type { HomeInsights } from "./home-insights"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"

const activeAgentStates = new Set([
  "running",
  "working",
  "active",
  "starting",
  "resuming",
])
const pendingStatuses = new Set(["pending"])

function MetricLink({
  icon: Icon,
  label,
  value,
  detail,
  onClick,
}: {
  icon: typeof Bot
  label: string
  value: string
  detail: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 items-center gap-3 rounded-lg border bg-card/70 px-4 py-3 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      aria-label={`Open ${label.toLowerCase()}`}
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted/70">
        <Icon className="size-5 text-muted-foreground" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-xl leading-tight font-semibold tabular-nums">
          <ValueCut value={/^\d+$/.test(value) ? Number(value) : value} />
        </span>
        <span className="truncate text-xs text-muted-foreground">{detail}</span>
      </div>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground opacity-60 transition-transform group-hover:translate-x-0.5" />
    </button>
  )
}

function CardLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button variant="ghost" size="sm" onClick={onClick}>
      {label}
      <ArrowRight data-icon="inline-end" />
    </Button>
  )
}

function ServiceFootnote({
  status,
  onOpen,
}: {
  status: StatusOverview | null
  onOpen: () => void
}) {
  const enabled = status
    ? [
        {
          name: "MCP HTTP",
          enabled: status.mcp_http_enabled,
          ready: status.mcp_http_enabled,
        },
        {
          name: "Admin",
          enabled: status.admin_enabled,
          ready: status.admin_enabled,
        },
        {
          name: "Tunnel",
          enabled: status.tunnel_enabled,
          ready: status.tunnel_ready,
        },
        {
          name: "Telegram",
          enabled: status.telegram_enabled,
          ready: status.telegram_healthy,
        },
      ].filter((service) => service.enabled)
    : []
  const failing = enabled.filter((service) => !service.ready)
  return (
    <div
      data-home-service-summary
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-card/50 px-4 py-3 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        {failing.length ? (
          <CircleAlert className="size-4 shrink-0 text-destructive" />
        ) : (
          <CircleCheck className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="font-medium">Services</span>
        <StateCut
          state={
            !status ? "unknown" : failing.length ? "needs-review" : "ready"
          }
          className="min-w-0 text-muted-foreground"
        >
          {!status
            ? "Status unavailable"
            : failing.length
              ? `${failing.map((item) => item.name).join(", ")} needs review`
              : `${enabled.length} enabled · no reported issues`}
        </StateCut>
      </div>
      <CardLink label="Connections" onClick={onOpen} />
    </div>
  )
}

export function DesktopHomeDashboard({
  phase,
  activeTarget,
  workspaces,
  status,
  overviewLoading,
  overviewError,
  insights,
}: {
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  workspaces: Workspace[]
  status: StatusOverview | null
  overviewLoading: boolean
  overviewError: string
  insights: HomeInsights
}) {
  const navigate = useNavigate()
  const connected = phase === "connected" || phase === "degraded"
  const available = workspaces.filter((item) => item.available !== false)
  const unavailable = workspaces.filter((item) => item.available === false)
  const activeAgents =
    insights.agents?.filter((agent) =>
      activeAgentStates.has(agent.state.toLowerCase())
    ) ?? []
  const pendingRequests =
    insights.requests?.filter((request) =>
      pendingStatuses.has(request.status.toLowerCase())
    ) ?? []
  const serviceIssues = status
    ? [
        status.tunnel_enabled && !status.tunnel_ready ? "Tunnel" : "",
        status.telegram_enabled && !status.telegram_healthy ? "Telegram" : "",
      ].filter(Boolean)
    : []
  const hasIssues =
    !connected ||
    activeTarget?.degraded ||
    (status !== null && !status.runtime_running) ||
    unavailable.length > 0 ||
    serviceIssues.length > 0 ||
    Boolean(overviewError || insights.error) ||
    pendingRequests.length > 0
  const importantWorkspaces = [...unavailable, ...available].slice(0, 4)

  return (
    <section
      data-desktop-home-dashboard
      className="flex min-w-0 flex-col gap-4"
    >
      <div data-home-snapshot className="grid gap-3 sm:grid-cols-3">
        <MetricLink
          icon={Bot}
          label="Active agents"
          value={insights.agents === null ? "—" : String(activeAgents.length)}
          detail={
            insights.agents === null
              ? "Awaiting runtime data"
              : "Currently working"
          }
          onClick={() => navigate("/agents")}
        />
        <MetricLink
          icon={ShieldCheck}
          label="Pending approvals"
          value={
            insights.requests === null ? "—" : String(pendingRequests.length)
          }
          detail={
            insights.requests === null
              ? "Awaiting runtime data"
              : pendingRequests.length
                ? "Review required"
                : "Nothing to review"
          }
          onClick={() => navigate("/approvals")}
        />
        <MetricLink
          icon={FolderKanban}
          label="Workspaces"
          value={
            (overviewLoading || (connected && status === null)) &&
            !workspaces.length
              ? "—"
              : String(available.length)
          }
          detail={`${unavailable.length} unavailable · ${workspaces.length} registered`}
          onClick={() => navigate("/workspaces")}
        />
      </div>

      <div
        data-desktop-home-columns
        className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(19rem,1fr)]"
      >
        <div className="flex min-w-0 flex-col gap-4">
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
                {(!connected ||
                  activeTarget?.degraded ||
                  (status && !status.runtime_running)) && (
                  <Alert>
                    <ServerCog />
                    <AlertDescription>
                      {activeTarget?.degraded
                        ? "The selected runtime is degraded."
                        : !connected
                          ? "Connect to a runtime to see current operations."
                          : "The selected runtime reports not running."}
                      <Button
                        variant="link"
                        size="sm"
                        className="ml-1 h-auto p-0"
                        onClick={() => navigate("/runtime")}
                      >
                        Open runtime
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}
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
                {(overviewError || insights.error) && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      {overviewError || insights.error}
                    </AlertDescription>
                  </Alert>
                )}
              </CardContent>
            </Card>
          ) : null}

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
                          <Badge variant="outline">{agent.state}</Badge>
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
        </div>

        <div className="flex min-w-0 flex-col gap-4">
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
                          <Badge variant="destructive">Unavailable</Badge>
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

          <ServiceFootnote
            status={status}
            onOpen={() => navigate("/connections")}
          />

          {insights.activity?.length ? (
            <Card size="sm" data-home-recent-activity className="min-w-0">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Activity className="size-4 text-muted-foreground" />
                  <CardTitle>Recent activity</CardTitle>
                </div>
                <CardDescription>Latest runtime stream events</CardDescription>
                <CardAction>
                  <CardLink
                    label="Open timeline"
                    onClick={() => navigate("/activity?tab=activity")}
                  />
                </CardAction>
              </CardHeader>
              <CardContent>
                <ItemGroup>
                  {insights.activity.map((event, index) => {
                    const kind =
                      typeof event.kind === "string" ? event.kind : "event"
                    const phase =
                      typeof event.phase === "string" ? event.phase : ""
                    const tool =
                      typeof event.tool === "string" ? event.tool : ""
                    const stamp =
                      typeof event.time === "string"
                        ? event.time
                        : typeof event.timestamp === "string"
                          ? event.timestamp
                          : ""
                    return (
                      <Item
                        key={`${String(event.sequence ?? index)}:${index}`}
                        size="xs"
                        variant="default"
                      >
                        <ItemMedia variant="icon">
                          <Activity />
                        </ItemMedia>
                        <ItemContent className="min-w-0">
                          <ItemTitle className="truncate">
                            {tool || kind}
                          </ItemTitle>
                          <ItemDescription className="truncate">
                            {[phase, stamp].filter(Boolean).join(" · ") ||
                              "Runtime event"}
                          </ItemDescription>
                        </ItemContent>
                      </Item>
                    )
                  })}
                </ItemGroup>
              </CardContent>
            </Card>
          ) : null}
          {connected &&
          status !== null &&
          insights.agents !== null &&
          insights.requests !== null &&
          !hasIssues &&
          activeAgents.length === 0 &&
          pendingRequests.length === 0 ? (
            <div
              data-home-all-clear
              className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
            >
              <CircleCheck className="size-4" />
              No pending decisions or runtime issues.
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}
