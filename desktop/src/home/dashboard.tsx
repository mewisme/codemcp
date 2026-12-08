import { Bot, CircleCheck, FolderKanban, ShieldCheck } from "lucide-react"
import { useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { toast } from "sonner"

import type { StatusOverview, Workspace } from "@/lib/runtime-domain"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { ActivityCard } from "./activity"
import { AttentionCard } from "./attention"
import { MetricLink, ServiceFootnote } from "./components"
import { CurrentWorkCard } from "./current-work"
import type { HomeInsights } from "./insights"
import { ProjectAccessCard } from "./project-access"
import { selectHomeDashboard } from "./selectors"

export function DesktopHomeDashboard({
  phase,
  workspaces,
  status,
  overviewLoading,
  overviewError,
  insights,
  onRetry,
}: {
  onRetry: () => void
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
  const {
    available,
    unavailable,
    activeAgents,
    pendingRequests,
    serviceIssues,
    hasIssues,
    importantWorkspaces,
    loadError,
    runtimeStopped,
  } = selectHomeDashboard(
    workspaces,
    status,
    insights,
    connected,
    overviewError
  )

  useEffect(() => {
    if (loadError) toast.error(loadError, { id: "desktop-home-load-error" })
    else toast.dismiss("desktop-home-load-error")
    return () => {
      toast.dismiss("desktop-home-load-error")
    }
  }, [loadError])

  useEffect(() => {
    if (runtimeStopped) {
      toast.warning("The selected runtime reports not running.", {
        id: "desktop-home-runtime-stopped",
        duration: Infinity,
        action: {
          label: "Open runtime",
          onClick: () => navigate("/runtime"),
        },
      })
    } else toast.dismiss("desktop-home-runtime-stopped")
    return () => {
      toast.dismiss("desktop-home-runtime-stopped")
    }
  }, [runtimeStopped, navigate])

  return (
    <section
      data-desktop-home-dashboard
      className="flex min-h-full min-w-0 flex-col gap-4"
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
        className="grid min-w-0 flex-1 items-stretch gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(19rem,1fr)]"
      >
        <div className="flex min-w-0 flex-col gap-4">
          <AttentionCard
            hasIssues={hasIssues}
            unavailable={unavailable}
            serviceIssues={serviceIssues}
            pendingRequests={pendingRequests}
          />

          <CurrentWorkCard
            insights={insights}
            connected={connected}
            activeAgents={activeAgents}
            onRetry={onRetry}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <ProjectAccessCard
            importantWorkspaces={importantWorkspaces}
            workspaces={workspaces}
            overviewLoading={overviewLoading}
            connected={connected}
            status={status}
            onRetry={onRetry}
          />

          <ServiceFootnote
            status={status}
            onOpen={() => navigate("/connections")}
          />

          <ActivityCard activity={insights.activity} />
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
