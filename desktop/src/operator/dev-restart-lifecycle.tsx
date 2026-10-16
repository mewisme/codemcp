import {
  Check,
  Circle,
  CircleAlert,
  LoaderCircle,
  RotateCcw,
} from "lucide-react"
import { useState } from "react"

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
          <RotateCcw className={cn("size-4", active && "animate-spin")} />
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
        <ol className="grid gap-2 sm:grid-cols-2" aria-label="Restart stages">
          {steps.map((step, position) => {
            const finished = status.phase === "completed" || position < index
            const current = active && position === index
            return (
              <li
                key={step.phase}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-md border px-3 py-2 text-xs",
                  current && "border-primary/60 bg-muted/40"
                )}
                aria-current={current ? "step" : undefined}
              >
                {finished ? (
                  <Check className="size-4 shrink-0 text-primary" />
                ) : current ? (
                  <LoaderCircle className="size-4 shrink-0 animate-spin" />
                ) : (
                  <Circle className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span
                  className={cn(
                    !finished && !current && "text-muted-foreground"
                  )}
                >
                  {step.label}
                </span>
              </li>
            )
          })}
        </ol>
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
