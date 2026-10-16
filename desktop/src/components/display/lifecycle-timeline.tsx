import { AlertCircle, Check, Circle, LoaderCircle, Minus } from "lucide-react"

import { statusToneColorClasses } from "@/components/display/status-badge-tone"
import {
  Timeline,
  TimelineContent,
  TimelineDate,
  TimelineHeader,
  TimelineIndicator,
  TimelineItem,
  TimelineSeparator,
  TimelineTitle,
} from "@/components/reui/timeline"
import { cn } from "@/lib/utils"

export type LifecycleStepState =
  "pending" | "active" | "completed" | "failed" | "warning" | "skipped"

export interface LifecycleTimelineStep {
  id: string
  title: string
  description?: string
  time?: string
  dateTime?: string
  state: LifecycleStepState
}

export function LifecycleTimeline({
  steps,
  label,
  compact = false,
  className,
}: {
  steps: readonly LifecycleTimelineStep[]
  label: string
  compact?: boolean
  className?: string
}) {
  return (
    // ReUI Timeline is read-only. Keep value=0 so it never implies that
    // previous events succeeded just because a later event was recorded.
    <Timeline
      value={0}
      role="list"
      aria-label={label}
      className={cn("min-w-0", className)}
    >
      {steps.map((step, index) => {
        const isRunning = step.state === "active"
        const isFailure = step.state === "failed"
        const isWarning = step.state === "warning"
        const isDone = step.state === "completed"
        const colors = isFailure
          ? statusToneColorClasses.error
          : isWarning
            ? statusToneColorClasses.warn
            : isDone
              ? statusToneColorClasses.success
              : isRunning
                ? statusToneColorClasses.active
                : statusToneColorClasses.neutral
        return (
          <TimelineItem
            key={step.id}
            step={index + 1}
            role="listitem"
            data-lifecycle-state={step.state}
            aria-current={isRunning ? "step" : undefined}
            className={cn(
              "min-w-0 gap-0.5",
              compact ? "pb-3! last:pb-0!" : "pb-5! last:pb-0!"
            )}
          >
            <TimelineIndicator
              className={cn(
                "grid place-items-center border bg-background",
                compact ? "size-4" : "size-5",
                colors.border,
                (isRunning || isFailure || isWarning || isDone) &&
                  colors.background,
                colors.text
              )}
            >
              {isDone ? (
                <Check className="size-3" />
              ) : isRunning ? (
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" />
              ) : isFailure || isWarning ? (
                <AlertCircle className="size-3" />
              ) : step.state === "skipped" ? (
                <Minus className="size-3" />
              ) : (
                <Circle className="size-2" />
              )}
            </TimelineIndicator>
            <TimelineSeparator
              className={cn("bg-border", isDone && "bg-emerald-500/40")}
            />
            <TimelineHeader className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <TimelineTitle
                className={cn(
                  "min-w-0 [overflow-wrap:anywhere]",
                  compact ? "text-xs" : "text-sm",
                  step.state === "pending" || step.state === "skipped"
                    ? "text-muted-foreground"
                    : colors.text
                )}
              >
                {step.title}
              </TimelineTitle>
              {step.time && (
                <TimelineDate
                  dateTime={step.dateTime}
                  className="mb-0 shrink-0 text-[11px] tabular-nums"
                >
                  {step.time}
                </TimelineDate>
              )}
            </TimelineHeader>
            {step.description && (
              <TimelineContent
                className={cn(
                  "min-w-0 [overflow-wrap:anywhere]",
                  compact ? "text-xs" : "text-sm"
                )}
              >
                {step.description}
              </TimelineContent>
            )}
          </TimelineItem>
        )
      })}
    </Timeline>
  )
}
