import {
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  RefreshCw,
  Wrench,
} from "lucide-react"

import { LifecycleTimeline } from "@/components/display/lifecycle-timeline"
import { StatusBadge } from "@/components/display/status-badge"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"

import type { SetupProgress, SetupStep } from "./types"

export function SetupStepCard({
  step,
  skipped = false,
  busy = "",
  progress = [],
  onExecute,
  onVerify,
  onSkip,
}: {
  step: SetupStep
  skipped?: boolean
  busy?: string
  progress?: SetupProgress[]
  onExecute?: (stepId: string) => void
  onVerify?: (stepId: string) => void
  onSkip?: (stepId: string) => void
}) {
  const executing = busy === step.id
  const verifying = busy === "verify:" + step.id
  const canExecute = step.actions.includes("execute") && !step.ready
  const canVerify = step.actions.includes("verify")
  const canSkip = step.importance !== "required" && !step.ready && !skipped

  return (
    <Card data-setup-step={step.id} size="sm" className="min-w-0 gap-3">
      <CardHeader className="pb-1">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle className="flex min-w-0 items-start gap-2 text-sm">
              <StepIcon state={step.state} />
              <span
                className="min-w-0 [overflow-wrap:anywhere]"
                title={step.title}
              >
                {step.title}
              </span>
            </CardTitle>
            <CardDescription className="text-xs">
              {step.importance === "required"
                ? "Required for Desktop to continue."
                : step.importance === "recommended"
                  ? "Recommended. You can return to this later."
                  : "Optional. This does not block Desktop."}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Badge
              variant={step.importance === "required" ? "secondary" : "outline"}
            >
              {step.importance}
            </Badge>
            <StateBadge step={step} />
            {step.existing ? <Badge variant="outline">Existing</Badge> : null}
            {skipped ? (
              <StatusBadge tone="neutral">Skipped for now</StatusBadge>
            ) : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {step.components.length ? (
          <ItemGroup className="gap-1">
            {step.components.map((component) => (
              <Item
                key={component.id}
                size="xs"
                variant="muted"
                className="min-w-0"
              >
                <ItemMedia variant="icon">
                  {component.ready ? <CheckCircle2 /> : <CircleDashed />}
                </ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="line-clamp-none w-full [overflow-wrap:anywhere]">
                    {componentTitle(component.id)}
                  </ItemTitle>
                  <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
                    {component.detail || canonicalStateLabel(component.state)}
                  </ItemDescription>
                </ItemContent>
                <StatusBadge
                  tone={
                    component.ready
                      ? "success"
                      : component.state === "failed" ||
                          component.state === "unavailable"
                        ? "error"
                        : "warn"
                  }
                >
                  {component.ready
                    ? "Ready"
                    : canonicalStateLabel(component.state)}
                </StatusBadge>
              </Item>
            ))}
          </ItemGroup>
        ) : null}

        {step.diagnostics.map((diagnostic) => (
          <Alert
            key={diagnostic.code + diagnostic.message}
            variant={step.state === "failed" ? "destructive" : "default"}
          >
            <AlertCircle />
            <AlertTitle>{diagnostic.code}</AlertTitle>
            <AlertDescription>{diagnostic.message}</AlertDescription>
          </Alert>
        ))}

        {progress.length ? (
          <div className="flex flex-col gap-2 rounded-md border bg-muted/30 p-2.5">
            <div className="text-xs font-medium text-muted-foreground">
              Latest setup progress
            </div>
            <LifecycleTimeline
              compact
              label={`${step.title} setup progress`}
              steps={progress.map((item) => ({
                id: String(item.sequence),
                title: item.message || item.phase,
                description: item.state,
                state: ["failed", "error"].includes(item.state)
                  ? "failed"
                  : ["warn", "warning"].includes(item.state)
                    ? "warning"
                    : ["ok", "success", "completed", "ready"].includes(
                          item.state
                        )
                      ? "completed"
                      : ["skipped", "skip"].includes(item.state)
                        ? "skipped"
                        : item.terminal
                          ? "pending"
                          : "active",
              }))}
            />
          </div>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2">
          {canSkip && onSkip ? (
            <Button
              disabled={executing || verifying}
              size="sm"
              variant="ghost"
              onClick={() => onSkip(step.id)}
            >
              Skip for now
            </Button>
          ) : null}
          {canVerify && onVerify ? (
            <Button
              disabled={executing || verifying}
              size="sm"
              variant="outline"
              onClick={() => onVerify(step.id)}
            >
              <RefreshCw className={verifying ? "animate-spin" : ""} />
              Verify
            </Button>
          ) : null}
          {canExecute && onExecute ? (
            <Button
              disabled={executing || verifying}
              size="sm"
              onClick={() => onExecute(step.id)}
            >
              <Wrench className={executing ? "animate-pulse" : ""} />
              {step.retryable && step.state === "failed" ? "Retry" : "Set up"}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}

function StateBadge({ step }: { step: SetupStep }) {
  if (step.ready) return <StatusBadge tone="success">Ready</StatusBadge>
  if (step.state === "failed")
    return <StatusBadge tone="error">Failed</StatusBadge>
  return (
    <StatusBadge tone="warn">{canonicalStateLabel(step.state)}</StatusBadge>
  )
}

function StepIcon({ state }: { state: SetupStep["state"] }) {
  if (state === "ready") return <CheckCircle2 className="size-4" />
  if (state === "failed") return <AlertCircle className="size-4" />
  return <CircleDashed className="size-4" />
}

function canonicalStateLabel(state: SetupStep["state"]) {
  switch (state) {
    case "needs_action":
      return "Needs action"
    case "unconfigured":
      return "Not configured"
    case "unavailable":
      return "Unavailable"
    case "failed":
      return "Failed"
    case "ready":
      return "Ready"
  }
}

function componentTitle(id: string) {
  return id
    .split(/[._-]/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ")
}
