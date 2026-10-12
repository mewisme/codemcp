import {
  Activity,
  Bot,
  Cable,
  CheckCircle2,
  CircleDashed,
  RefreshCw,
  Sparkles,
} from "lucide-react"
import { useCallback, useEffect, useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { StateCut } from "@/components/keyframery/state-cut"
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
import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"
import type { RuntimeTargetView } from "@/native/runtime"

import { DesktopHomeDashboard } from "./home-dashboard"
import { useHomeInsights } from "./home-insights"
import type { DesktopShellPhase } from "./runtime-shell"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "./shell/page-header-actions"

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
        <DesktopPageActionTooltip label="Refresh overview">
          <DesktopPageActionButton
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
                overview.loading || insights.loading
                  ? "animate-spin"
                  : undefined
              }
            />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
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
                <StateCut state={ready ? "ready" : "not-ready"}>
                  <StatusBadge tone={ready ? "success" : "warn"}>
                    {ready ? "Ready" : "Not ready"}
                  </StatusBadge>
                </StateCut>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <Empty className="py-3">
            <EmptyHeader>
              <EmptyTitle>No connection data</EmptyTitle>
              <EmptyDescription>
                Service readiness will appear when a runtime is connected.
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
