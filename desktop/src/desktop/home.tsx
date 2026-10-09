import { useCallback, useEffect, useState } from "react"
import {
  Activity,
  Bot,
  Cable,
  CheckCircle2,
  CircleDashed,
  FolderKanban,
  RefreshCw,
  Search,
  Sparkles,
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
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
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
import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"

import type { DesktopShellPhase } from "./runtime-shell"
import type { RuntimeTargetView } from "./native"
import { DesktopHomeDashboard } from "./home-dashboard"
import { useHomeInsights } from "./home-insights"
import { DesktopPageHeaderActions } from "./page-header-actions"

export function DesktopHomePage({
  runtimeClient,
  phase,
  activeTarget,
  generation,
  runId,
}: {
  runtimeClient: RuntimeClient
  phase: DesktopShellPhase
  activeTarget: RuntimeTargetView | null
  generation?: number
  runId?: string
}) {
  const overview = useDesktopOverview(runtimeClient, phase)
  const insights = useHomeInsights({
    targetId: activeTarget?.target_id ?? "",
    runId,
    generation,
    connected: phase === "connected" || phase === "degraded",
  })

  return (
    <>
      <DesktopPageHeaderActions>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="Refresh overview"
          title="Refresh overview"
          disabled={overview.loading || insights.loading}
          onClick={() => {
            void overview.refresh()
            void insights.refresh()
          }}
        >
          <RefreshCw
            className={
              overview.loading || insights.loading ? "animate-spin" : undefined
            }
          />
        </Button>
      </DesktopPageHeaderActions>
      <DesktopHomeDashboard
        phase={phase}
        activeTarget={activeTarget}
        workspaces={overview.workspaces}
        status={overview.status}
        overviewLoading={overview.loading}
        overviewError={overview.error}
        insights={insights}
      />
    </>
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
      <DesktopPageHeaderActions>
        <Badge variant="outline" className="hidden sm:inline-flex">
          {overview.workspaces.length} registered
        </Badge>
      </DesktopPageHeaderActions>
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
