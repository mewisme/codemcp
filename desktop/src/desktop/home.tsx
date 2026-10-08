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
  Search,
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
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
  const [narrowWorkspace, setNarrowWorkspace] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 1200
  )
  useEffect(() => {
    const sync = () => setNarrowWorkspace(window.innerWidth < 1200)
    window.addEventListener("resize", sync)
    return () => window.removeEventListener("resize", sync)
  }, [])
  const available = overview.workspaces.filter(
    (item) => item.available !== false
  ).length
  const services = overview.status
    ? [
        overview.status.mcp_http_enabled,
        overview.status.admin_enabled,
        overview.status.tunnel_enabled && overview.status.tunnel_ready,
        overview.status.telegram_enabled && overview.status.telegram_healthy,
      ].filter(Boolean).length
    : null

  const primary = (
    <div className="flex min-w-0 flex-col gap-4">
      <AttentionCard
        phase={phase}
        activeTarget={activeTarget}
        status={overview.status}
        workspaces={overview.workspaces}
        error={overview.error}
      />
      <RunningWorkCard
        phase={phase}
        activeTarget={activeTarget}
        workspaces={overview.workspaces}
      />
      <WorkspaceSummary
        workspaces={overview.workspaces}
        loading={overview.loading}
      />
    </div>
  )

  const context = (
    <div className="flex min-w-0 flex-col gap-4">
      <RuntimeHealthCard
        phase={phase}
        activeTarget={activeTarget}
        status={overview.status}
      />
      <ConnectionsSummary
        status={overview.status}
        phase={phase}
        loading={overview.loading}
      />
    </div>
  )

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-col gap-1">
        <p className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
          OPERATIONS AT A GLANCE
        </p>
        <h2 className="text-2xl font-semibold tracking-tight">Overview</h2>
        <p className="text-sm text-muted-foreground">
          Your local CodeMCP environment, in one place.
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={overview.loading}
        onClick={() => void overview.refresh()}
      >
        <RefreshCw
          data-icon="inline-start"
          className={overview.loading ? "animate-spin" : ""}
        />
        Refresh overview
      </Button>
    </div>
  )
  const metrics = (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <OverviewMetric
        icon={HeartPulse}
        label="Runtime"
        value={phaseLabel(phase)}
        note="Active connection"
      />
      <OverviewMetric
        icon={FolderKanban}
        label="Workspaces"
        value={String(available)}
        note={`${overview.workspaces.length} registered`}
      />
      <OverviewMetric
        icon={Cable}
        label="Healthy services"
        value={services === null ? "—" : `${services} / 4`}
        note="MCP · Admin · Tunnel · Telegram"
      />
      <OverviewMetric
        icon={Workflow}
        label="Target"
        value={activeTarget?.name ?? "Unattached"}
        note={activeTarget?.platform ?? "Select a runtime"}
      />
    </div>
  )

  if (isMobile || narrowWorkspace) {
    return (
      <div className="flex flex-col gap-4">
        {header}
        {metrics}
        {primary}
        {context}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5">
      {header}
      {metrics}
      <ResizablePanelGroup
        id="desktop-home-layout"
        orientation="horizontal"
        defaultLayout={panelLayout}
        onLayoutChanged={(_layout, meta) => {
          if (meta.isUserInteraction && meta.requestedLayout) {
            onPanelLayoutChange(meta.requestedLayout)
          }
        }}
        className="min-h-[calc(100svh-19rem)]"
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
    </div>
  )
}

function OverviewMetric({
  icon: Icon,
  label,
  value,
  note,
}: {
  icon: typeof HeartPulse
  label: string
  value: string
  note: string
}) {
  return (
    <Card size="sm" className="min-w-0 bg-card">
      <CardContent className="flex items-start gap-3 py-3.5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
          <Icon className="size-4 text-muted-foreground" />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">
            {label}
          </span>
          <strong
            className="truncate text-lg leading-tight font-semibold tracking-tight"
            title={value}
          >
            {value}
          </strong>
          <span className="truncate text-[11px] text-muted-foreground">
            {note}
          </span>
        </div>
      </CardContent>
    </Card>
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
  const [search, setSearch] = useState("")
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <p className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
            PROJECT REGISTRY
          </p>
          <h2 className="text-xl font-semibold tracking-tight">Workspaces</h2>
          <p className="text-sm text-muted-foreground">
            Registered project environments in the selected runtime.
          </p>
        </div>
        <Badge variant="outline">{overview.workspaces.length} registered</Badge>
      </div>
      <InputGroup className="max-w-md">
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search workspaces by ID or path"
          aria-label="Search workspaces"
        />
      </InputGroup>
      <WorkspaceSummary
        workspaces={overview.workspaces.filter((item) =>
          [item.id, item.path].some((value) =>
            value.toLowerCase().includes(search.toLowerCase().trim())
          )
        )}
        loading={overview.loading}
        expanded
        filtering={Boolean(search.trim())}
        error={overview.error}
      />
    </section>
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
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <p className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
          SERVICE TOPOLOGY
        </p>
        <h2 className="text-xl font-semibold tracking-tight">Connections</h2>
        <p className="text-sm text-muted-foreground">
          Live availability of every runtime-facing connection.
        </p>
      </div>
      <ConnectionsSummary
        status={overview.status}
        phase={phase}
        loading={overview.loading}
        expanded
      />
    </section>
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
    <Card size="sm">
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              {attention.length ? (
                <AlertTriangle data-icon="inline-start" />
              ) : (
                <CheckCircle2 data-icon="inline-start" />
              )}
              Attention
            </CardTitle>
            <CardDescription>Things that may need your review</CardDescription>
          </div>
          <Badge variant={attention.length ? "destructive" : "secondary"}>
            {attention.length ? String(attention.length) + " items" : "Clear"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="pb-3">
        {attention.length ? (
          <ItemGroup className="gap-1">
            {attention.map((item) => (
              <Item key={item} size="xs" variant="muted">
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
    <Card size="sm">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Workflow data-icon="inline-start" />
          Running work
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 pb-3 sm:grid-cols-3">
        <CompactDataPoint label="Runtime" value={phaseLabel(phase)} />
        <CompactDataPoint
          label="Active target"
          value={activeTarget?.name ?? "None"}
        />
        <CompactDataPoint
          label="Available workspaces"
          value={String(available.length)}
        />
      </CardContent>
    </Card>
  )
}

function CompactDataPoint({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md border bg-muted/30 px-3 py-2.5">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="truncate text-sm font-semibold" title={value}>
        {value}
      </span>
    </div>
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
    <Card size="sm">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <HeartPulse data-icon="inline-start" />
          Runtime health
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 pb-3">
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
    <Card size="sm" className={expanded ? "w-full" : undefined}>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Cable data-icon="inline-start" />
          Connections
        </CardTitle>
        {expanded ? (
          <CardDescription>
            Service readiness from the selected Go runtime.
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="pb-3">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : rows.length ? (
          <ItemGroup className="gap-1">
            {rows.map(([label, ready]) => (
              <Item
                key={String(label)}
                size={expanded ? "sm" : "xs"}
                variant="muted"
              >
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
  filtering = false,
  error = "",
}: {
  workspaces: Workspace[]
  loading: boolean
  expanded?: boolean
  filtering?: boolean
  error?: string
}) {
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <FolderKanban data-icon="inline-start" />
          Workspaces
        </CardTitle>
        {expanded ? (
          <CardDescription>
            Availability and paths for registered projects.
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="pb-3">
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
          <div className="min-w-0 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Workspace</TableHead>
                  <TableHead className="hidden sm:table-cell">Path</TableHead>
                  <TableHead className="w-28 text-right">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workspaces.map((workspace) => (
                  <TableRow key={workspace.id}>
                    <TableCell className="font-medium">
                      <div className="flex min-w-0 items-center gap-2">
                        <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{workspace.id}</span>
                      </div>
                      <span className="block max-w-xs truncate text-[11px] font-normal text-muted-foreground sm:hidden">
                        {workspace.path}
                      </span>
                    </TableCell>
                    <TableCell
                      className="hidden max-w-xs truncate font-mono text-xs text-muted-foreground sm:table-cell"
                      title={workspace.path}
                    >
                      {workspace.path}
                    </TableCell>
                    <TableCell className="text-right">
                      <Badge
                        variant={
                          workspace.available === false
                            ? "destructive"
                            : "secondary"
                        }
                      >
                        {workspace.available === false
                          ? "Unavailable"
                          : "Available"}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderKanban />
              </EmptyMedia>
              <EmptyTitle>
                {filtering
                  ? "No matching workspaces"
                  : "No registered workspaces"}
              </EmptyTitle>
              <EmptyDescription>
                {filtering
                  ? "Try another workspace ID or path."
                  : "Register a workspace from CodeMCP before starting workspace-scoped work."}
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
