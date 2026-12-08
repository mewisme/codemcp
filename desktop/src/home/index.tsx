import {
  Activity,
  Bot,
  Cable,
  CheckCircle2,
  CircleDashed,
  RefreshCw,
  Sparkles,
} from "lucide-react"

import { StallGuard } from "@/components/display/load-stalled"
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
import type { StatusOverview } from "@/lib/runtime-domain"
import type { RuntimeTargetView } from "@/native/runtime"
import { useReportDataHealth } from "@/runtime/data-health-context"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../shell/page-header-actions"
import { DesktopHomeDashboard } from "./dashboard"
import { useHomeInsights } from "./insights"
import { useDesktopOverview } from "./overview"
import { TelegramSetupCard } from "./telegram-setup"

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

  useReportDataHealth(overview.error || insights.error ? "error" : null)
  const retry = () => {
    void overview.refresh()
    void insights.refresh()
  }

  return (
    <>
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh overview">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh overview"
            disabled={overview.loading || insights.loading}
            onClick={retry}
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
        onRetry={retry}
      />
    </>
  )
}

export function DesktopConnectionsPage({
  runtimeClient,
  phase,
  targetId = "",
  generation,
  runId,
}: {
  runtimeClient: RuntimeClient
  phase: DesktopShellPhase
  targetId?: string
  generation?: number
  runId?: string
}) {
  const overview = useDesktopOverview(runtimeClient, phase, {
    workspaces: false,
  })
  useReportDataHealth(overview.error ? "error" : null)
  return (
    <section className="flex min-h-full flex-col gap-4">
      <ConnectionsSummary
        onRetry={() => void overview.refresh()}
        status={overview.status}
        phase={phase}
        loading={overview.loading}
        expanded
      />
      <TelegramSetupCard
        binding={{
          targetId,
          generation,
          runId,
          connected: phase === "connected",
        }}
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
  onRetry,
}: {
  onRetry: () => void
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
    <Card size="sm" className={expanded ? "w-full flex-1" : undefined}>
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
          <StallGuard
            onRetry={onRetry}
            title="Connection status is taking too long to load"
          >
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </StallGuard>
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
