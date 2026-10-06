import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Activity,
  AlertTriangle,
  Bot,
  Cable,
  CheckCircle2,
  CircleDashed,
  FolderKanban,
  HeartPulse,
  RefreshCw,
  Sparkles,
  Workflow,
} from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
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
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { Skeleton } from "@/components/ui/skeleton"
import { useIsMobile } from "@/hooks/use-mobile"
import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"

import type { DesktopShellPhase } from "./runtime-shell"
import type { RuntimeTargetView } from "./native"

export function DesktopHomePage({
  runtimeClient,
  phase,
  activeTarget,
  panelLayout,
  onPanelLayoutChange,
}: {
  runtimeClient: RuntimeClient
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  panelLayout: Record<string, number>
  onPanelLayoutChange: (layout: Record<string, number>) => void
}) {
  const overview = useDesktopOverview(runtimeClient, phase)
  const isMobile = useIsMobile()

  const primary = (
    <div className="space-y-4">
      <AttentionCard
        phase={phase}
        activeTarget={activeTarget}
        status={overview.status}
        workspaces={overview.workspaces}
        error={overview.error}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <RunningWorkCard
          phase={phase}
          activeTarget={activeTarget}
          workspaces={overview.workspaces}
        />
        <RuntimeHealthCard
          phase={phase}
          activeTarget={activeTarget}
          status={overview.status}
        />
      </div>
      <WorkspaceSummary
        workspaces={overview.workspaces}
        loading={overview.loading}
      />
    </div>
  )

  const context = (
    <div className="space-y-4">
      <ConnectionsSummary
        status={overview.status}
        phase={phase}
        loading={overview.loading}
      />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Control center</CardTitle>
          <CardDescription>
            Local Desktop layout state never changes runtime configuration.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            className="w-full"
            variant="outline"
            disabled={overview.loading}
            onClick={() => void overview.refresh()}
          >
            <RefreshCw className={overview.loading ? "animate-spin" : ""} />
            Refresh runtime summary
          </Button>
        </CardContent>
      </Card>
    </div>
  )

  if (isMobile) {
    return (
      <div className="space-y-4">
        {primary}
        {context}
      </div>
    )
  }

  return (
    <ResizablePanelGroup
      id="desktop-home-layout"
      orientation="horizontal"
      defaultLayout={panelLayout}
      onLayoutChanged={(_layout, meta) => {
        if (meta.isUserInteraction && meta.requestedLayout) {
          onPanelLayoutChange(meta.requestedLayout)
        }
      }}
      className="min-h-[calc(100svh-8rem)]"
    >
      <ResizablePanel id="primary" minSize="45%" defaultSize="68%">
        <div className="h-full pr-4">{primary}</div>
      </ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel
        id="context"
        minSize="20%"
        maxSize="55%"
        defaultSize="32%"
        collapsible
        collapsedSize="0%"
      >
        <div className="h-full pl-4">{context}</div>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}

export function DesktopWorkspacesPage({
  runtimeClient,
  phase,
}: {
  runtimeClient: RuntimeClient
  phase: DesktopShellPhase
}) {
  const overview = useDesktopOverview(runtimeClient, phase)
  return (
    <WorkspaceSummary
      workspaces={overview.workspaces}
      loading={overview.loading}
      expanded
      error={overview.error}
    />
  )
}

export function DesktopConnectionsPage({
  runtimeClient,
  phase,
}: {
  runtimeClient: RuntimeClient
  phase: DesktopShellPhase
}) {
  const overview = useDesktopOverview(runtimeClient, phase)
  return (
    <ConnectionsSummary
      status={overview.status}
      phase={phase}
      loading={overview.loading}
      expanded
    />
  )
}

export function DesktopPlaceholderPage({
  kind,
}: {
  kind: "openai" | "agents" | "activity"
}) {
  const config = {
    openai: {
      icon: Sparkles,
      title: "OpenAI Workspace",
      description:
        "Desktop navigation is ready. Native OpenAI surface hosting stays outside this shell layer.",
    },
    agents: {
      icon: Bot,
      title: "Agents",
      description:
        "Agent lifecycle data will appear here when the operator feed is attached.",
    },
    activity: {
      icon: Activity,
      title: "Activity",
      description:
        "Runtime activity will appear here when the operator feed is attached.",
    },
  }[kind]
  const Icon = config.icon

  return (
    <Empty className="min-h-[28rem] border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyTitle>{config.title}</EmptyTitle>
        <EmptyDescription>{config.description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function AttentionCard({
  phase,
  activeTarget,
  status,
  workspaces,
  error,
}: {
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  status: StatusOverview | null
  workspaces: Workspace[]
  error: string
}) {
  const unavailable = workspaces.filter(
    (workspace) => workspace.available === false
  )
  const attention = useMemo(() => {
    const items: string[] = []
    if (phase !== "connected")
      items.push("Runtime connection is " + phase + ".")
    if (activeTarget?.degraded) items.push("Active runtime target is degraded.")
    if (status && !status.runtime_running)
      items.push("Runtime reports not running.")
    if (unavailable.length)
      items.push(String(unavailable.length) + " workspace(s) are unavailable.")
    if (error) items.push(error)
    return items
  }, [activeTarget?.degraded, error, phase, status, unavailable.length])

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              {attention.length ? (
                <AlertTriangle className="size-4" />
              ) : (
                <CheckCircle2 className="size-4" />
              )}
              Attention
            </CardTitle>
            <CardDescription>
              Highest-impact runtime and workspace state first.
            </CardDescription>
          </div>
          <Badge variant={attention.length ? "destructive" : "secondary"}>
            {attention.length ? String(attention.length) + " items" : "Clear"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent>
        {attention.length ? (
          <ItemGroup>
            {attention.map((item) => (
              <Item key={item} size="sm" variant="muted">
                <ItemMedia variant="icon">
                  <AlertTriangle />
                </ItemMedia>
                <ItemContent>
                  <ItemDescription>{item}</ItemDescription>
                </ItemContent>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <p className="text-sm text-muted-foreground">
            Runtime, target, and registered workspaces report healthy state.
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function RunningWorkCard({
  phase,
  activeTarget,
  workspaces,
}: {
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  workspaces: Workspace[]
}) {
  const available = workspaces.filter(
    (workspace) => workspace.available !== false
  )
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Workflow className="size-4" />
          Running work
        </CardTitle>
        <CardDescription>
          Current execution environment and usable workspaces.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Metric
          label="Runtime"
          value={phase === "connected" ? "Connected" : phaseLabel(phase)}
        />
        <Metric
          label="Active target"
          value={activeTarget?.name ?? "No active target"}
        />
        <Metric label="Available workspaces" value={String(available.length)} />
      </CardContent>
    </Card>
  )
}

function RuntimeHealthCard({
  phase,
  activeTarget,
  status,
}: {
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  status: StatusOverview | null
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <HeartPulse className="size-4" />
          Runtime health
        </CardTitle>
        <CardDescription>
          Active target and canonical runtime summary.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Metric label="Connection" value={phaseLabel(phase)} />
        <Metric label="Target state" value={activeTarget?.state ?? "Unknown"} />
        <Metric
          label="Runtime"
          value={
            status
              ? status.runtime_running
                ? "Running"
                : "Stopped"
              : "Unknown"
          }
        />
      </CardContent>
    </Card>
  )
}

function ConnectionsSummary({
  status,
  phase,
  loading,
  expanded = false,
}: {
  status: StatusOverview | null
  phase: DesktopShellPhase
  loading: boolean
  expanded?: boolean
}) {
  const rows = status
    ? [
        ["Desktop runtime", phase === "connected"],
        ["MCP HTTP", status.mcp_http_enabled],
        ["Admin", status.admin_enabled],
        ["Tunnel", status.tunnel_enabled && status.tunnel_ready],
        ["Telegram", status.telegram_enabled && status.telegram_healthy],
      ]
    : []

  return (
    <Card className={expanded ? "mx-auto max-w-4xl" : undefined}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Cable className="size-4" />
          Connections
        </CardTitle>
        <CardDescription>
          Runtime-facing connection health for selected environment.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : rows.length ? (
          <ItemGroup>
            {rows.map(([label, ready]) => (
              <Item key={String(label)} size="sm" variant="muted">
                <ItemMedia variant="icon">
                  {ready ? <CheckCircle2 /> : <CircleDashed />}
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{label}</ItemTitle>
                </ItemContent>
                <Badge variant={ready ? "secondary" : "outline"}>
                  {ready ? "Ready" : "Not ready"}
                </Badge>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <Alert>
            <AlertDescription>
              Connection summary is unavailable until runtime control is
              connected.
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}

function WorkspaceSummary({
  workspaces,
  loading,
  expanded = false,
  error = "",
}: {
  workspaces: Workspace[]
  loading: boolean
  expanded?: boolean
  error?: string
}) {
  return (
    <Card className={expanded ? "mx-auto max-w-4xl" : undefined}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <FolderKanban className="size-4" />
          Workspaces
        </CardTitle>
        <CardDescription>
          Registered workspace availability in active runtime target.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : loading ? (
          <div className="space-y-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : workspaces.length ? (
          <ItemGroup>
            {workspaces.map((workspace) => (
              <Item key={workspace.id} variant="outline">
                <ItemMedia variant="icon">
                  <FolderKanban />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{workspace.id}</ItemTitle>
                  <ItemDescription className="truncate font-mono text-xs">
                    {workspace.path}
                  </ItemDescription>
                </ItemContent>
                <Badge
                  variant={
                    workspace.available === false ? "destructive" : "secondary"
                  }
                >
                  {workspace.available === false ? "Unavailable" : "Available"}
                </Badge>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderKanban />
              </EmptyMedia>
              <EmptyTitle>No registered workspaces</EmptyTitle>
              <EmptyDescription>
                Register a workspace from CodeMCP before starting
                workspace-scoped work.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </CardContent>
    </Card>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate font-medium">{value}</span>
    </div>
  )
}

function useDesktopOverview(
  runtimeClient: RuntimeClient,
  phase: DesktopShellPhase
) {
  const [status, setStatus] = useState<StatusOverview | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const refresh = useCallback(async () => {
    if (phase !== "connected" && phase !== "degraded") {
      setStatus(null)
      setWorkspaces([])
      return
    }
    setLoading(true)
    setError("")
    try {
      const [nextStatus, nextWorkspaces] = await Promise.all([
        runtimeClient.status(),
        runtimeClient.workspaces(),
      ])
      setStatus(nextStatus)
      setWorkspaces(nextWorkspaces)
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value))
    } finally {
      setLoading(false)
    }
  }, [phase, runtimeClient])

  useEffect(() => {
    queueMicrotask(() => {
      void refresh()
    })
  }, [refresh])

  return { status, workspaces, loading, error, refresh }
}

function phaseLabel(phase: DesktopShellPhase) {
  return phase[0].toUpperCase() + phase.slice(1)
}
