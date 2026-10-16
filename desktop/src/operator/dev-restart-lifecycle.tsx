import { Check, CircleAlert, LoaderCircle, RotateCcw } from "lucide-react"
import { useState } from "react"

import {
  LifecycleTimeline,
  type LifecycleTimelineStep,
} from "@/components/display/lifecycle-timeline"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import {
  type DesktopDevRestartPhase,
  type DesktopDevRestartStatus,
  devRestartActive,
} from "@/native/dev-restart"

import { useDesktopDevRestartStatus } from "./use-dev-restart-status"

const steps = [
  { phase: "validating", label: "Validate dev target" },
  { phase: "building_frontend", label: "Build embedded frontend" },
  { phase: "building_runtime", label: "Rebuild Go runtime" },
  { phase: "restarting", label: "Restart managed service" },
  { phase: "waiting_ready", label: "Verify runtime readiness" },
] as const

const labels: Record<DesktopDevRestartPhase, string> = {
  idle: "Not started",
  validating: "Validating target",
  building_frontend: "Building frontend",
  building_runtime: "Building Go runtime",
  restarting: "Restarting service",
  waiting_ready: "Waiting for readiness",
  completed: "Ready",
  failed: "Restart failed",
}

function currentStep(status: DesktopDevRestartStatus) {
  return steps.findIndex((step) => step.phase === status.phase)
}

/** The status remains available after Go exits because it lives in Tauri. */
export function DesktopDevRestartLifecycle({ targetId }: { targetId: string }) {
  const { status } = useDesktopDevRestartStatus()
  const [logsOpen, setLogsOpen] = useState(false)
  if (status.phase === "idle" || !status.target_id) return null

  const active = devRestartActive(status.phase)
  const differentTarget = status.target_id !== targetId
  const index = currentStep(status)
  return (
    <Card
      size="sm"
      data-dev-restart-lifecycle
      aria-label="Development restart progress"
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <RotateCcw className={cn("size-4", active && "animate-spin shimmer-reverse")} />
          Development rebuild & restart
        </CardTitle>
        <Badge
          variant={status.phase === "failed" ? "destructive" : "secondary"}
        >
          {labels[status.phase]}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {differentTarget && (
          <p className="text-xs text-muted-foreground">
            This restart belongs to another runtime target:{" "}
            <code>{status.target_id}</code>
          </p>
        )}
        <p
          className="text-xs text-muted-foreground"
          role="status"
          aria-live="polite"
        >
          {status.message ||
            (active
              ? "The native launcher is working independently of the Go connection."
              : labels[status.phase])}
        </p>
        <LifecycleTimeline
          label="Restart stages"
          steps={[
            ...steps.map((step, position): LifecycleTimelineStep => ({
              id: step.phase,
              title: step.label,
              state:
                status.phase === "completed" || (index >= 0 && position < index)
                  ? "completed"
                  : active && position === index
                    ? "active"
                    : "pending",
            })),
            ...(status.phase === "failed"
              ? [
                  {
                    id: "failed",
                    title: "Restart failed",
                    description:
                      status.error || status.message || "Unknown error",
                    state: "failed" as const,
                  },
                ]
              : []),
          ]}
        />
        {status.phase === "failed" && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Development restart failed</AlertTitle>
            <AlertDescription>
              {status.error || status.message || "Unknown error"}
            </AlertDescription>
          </Alert>
        )}
        {Boolean(status.logs?.length) && (
          <div className="flex flex-col gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setLogsOpen((open) => !open)}
              aria-expanded={logsOpen}
            >
              {logsOpen ? "Hide" : "View"} restart activity (
              {status.logs?.length})
            </Button>
            {logsOpen && (
              <ScrollArea className="h-44 rounded-md border bg-muted/25">
                <pre className="p-3 text-xs break-all whitespace-pre-wrap select-text">
                  {status.logs?.join("\n")}
                </pre>
              </ScrollArea>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** System-level indicator, shared by normal header and native titlebar layouts. */
export function DesktopDevRestartIndicator({
  onOpenRuntime,
}: {
  onOpenRuntime: () => void
}) {
  const { status, observedAt } = useDesktopDevRestartStatus()
  const active = devRestartActive(status.phase)
  const recentlyCompleted =
    status.phase === "completed" &&
    Boolean(status.finished_at) &&
    observedAt - Number(status.finished_at) < 30_000
  if (!active && status.phase !== "failed" && !recentlyCompleted) return null
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      onClick={onOpenRuntime}
      aria-label={`Development restart: ${labels[status.phase]}. View runtime progress`}
      title="View development restart lifecycle"
      className="max-w-48 gap-1.5"
    >
      {active ? (
        <LoaderCircle data-icon="inline-start" className="animate-spin" />
      ) : status.phase === "failed" ? (
        <CircleAlert data-icon="inline-start" className="text-destructive" />
      ) : (
        <Check data-icon="inline-start" />
      )}
      <span className="truncate">{labels[status.phase]}</span>
    </Button>
  )
}
