import { RefreshCwIcon } from "lucide-react"

import { semanticStatusTone } from "@/components/display/semantic-status"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { StatusBadge } from "@/components/display/status-badge"
import type { ExecutionInfo, LogEvent } from "@/lib/api-types"
import { formatUserTime } from "@/lib/user-time"
import { cn } from "@/lib/utils"

import type { StreamState, ToolRecord } from "./stream"

export function ConnectionBadge({
  state,
  paused,
}: {
  state: StreamState
  paused: boolean
}) {
  if (paused && state === "live")
    return <StatusBadge tone="neutral">Paused</StatusBadge>
  if (state === "live") return <StatusBadge tone="success">Live</StatusBadge>
  if (state === "suspended")
    return <StatusBadge tone="neutral">Inactive</StatusBadge>
  if (state === "reconnecting")
    return <StatusBadge tone="active">Reconnecting</StatusBadge>
  if (state === "disconnected")
    return <StatusBadge tone="error">Offline</StatusBadge>
  return <StatusBadge tone="active">Connecting</StatusBadge>
}

export function ActivityEmptyState({
  connection,
  hasFilterInput,
  locallyCleared,
  streamError,
  availableCount,
}: {
  connection: StreamState
  hasFilterInput: boolean
  locallyCleared: boolean
  streamError: string
  availableCount: number
}) {
  let title = "No activity yet"
  let description = "New live activity will appear here as it arrives."
  if (streamError) {
    title = "Live activity unavailable"
    description = "Retry the live connection to continue receiving activity."
  } else if (connection === "suspended") {
    title = "Activity suspended"
    description = "Return to the Mini App to resume the live connection."
  } else if (locallyCleared) {
    title = "View cleared"
    description = "New activity will appear here as it arrives."
  } else if (hasFilterInput && availableCount > 0) {
    title = "No activity matches these filters"
    description = "Adjust the search, state, or workspace filters."
  }
  return (
    <div className="px-4 py-12 text-center">
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{description}</p>
    </div>
  )
}

export function RuntimeRow({
  event,
  compact,
  selected,
  onClick,
}: {
  event: LogEvent
  compact: boolean
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "grid w-full min-w-0 gap-1 border-b px-3 text-left last:border-b-0 hover:bg-muted/50 md:grid-cols-[7rem_6rem_minmax(0,1fr)_9rem] md:items-center md:gap-3",
        selected && "bg-muted/70",
        compact ? "py-2" : "py-3"
      )}
    >
      <div className="flex min-w-0 items-center gap-2 md:block">
        <StatusDot status={String(event.level || "")} />
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatUserTime(event.timestamp || String(event.time || ""), {
            variant: "timeWithSeconds",
          })}
        </span>
      </div>
      <div className="text-xs font-medium break-words text-muted-foreground uppercase">
        {String(event.component || "runtime")}
      </div>
      <div className="min-w-0">
        <div className="font-medium break-words">
          {String(event.message || event.event || "Runtime event")}
        </div>
        <div className="mt-0.5 text-xs break-words text-muted-foreground">
          {String(event.event || event.name || event.kind || "")}
        </div>
      </div>
      <div className="text-xs break-all text-muted-foreground md:text-right">
        {String(event.workspace_id || event.status || "")}
      </div>
    </button>
  )
}

export function ExecutionRow({
  execution,
  compact,
  selected,
  onClick,
}: {
  execution: ExecutionInfo
  compact: boolean
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "grid w-full min-w-0 gap-1 border-b px-3 text-left last:border-b-0 hover:bg-muted/50 md:grid-cols-[7rem_7rem_minmax(0,1fr)_11rem] md:items-center md:gap-3",
        selected && "bg-muted/70",
        compact ? "py-2" : "py-3"
      )}
    >
      <div className="flex items-center gap-2">
        <StatusDot status={execution.status} />
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatUserTime(execution.started_at, { variant: "timeWithSeconds" })}
        </span>
      </div>
      <SemanticStatusBadge status={execution.status} className="max-w-full" />
      <div className="min-w-0">
        <div className="font-mono text-[13px] break-all whitespace-normal">
          {execution.command}
        </div>
        <div className="mt-0.5 text-xs break-all text-muted-foreground">
          {execution.cwd}
        </div>
      </div>
      <div className="text-xs break-all text-muted-foreground md:text-right">
        {execution.workspace_id}
      </div>
    </button>
  )
}

export function ToolRow({
  record,
  compact,
  selected,
  onClick,
}: {
  record: ToolRecord
  compact: boolean
  selected: boolean
  onClick: () => void
}) {
  const event = record.latest
  const status = event.status || event.phase || "event"
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "grid w-full min-w-0 gap-1 border-b px-3 text-left last:border-b-0 hover:bg-muted/50 md:grid-cols-[7rem_7rem_minmax(0,1fr)_11rem] md:items-center md:gap-3",
        selected && "bg-muted/70",
        compact ? "py-2" : "py-3"
      )}
    >
      <div className="flex items-center gap-2">
        <StatusDot status={status} />
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatUserTime(event.timestamp, { variant: "timeWithSeconds" })}
        </span>
      </div>
      <SemanticStatusBadge status={status} />
      <div className="min-w-0">
        <div className="font-medium break-words">
          {event.tool || event.method || "Tool call"}
        </div>
        <div className="mt-0.5 font-mono text-xs break-all text-muted-foreground">
          {record.call_id}
        </div>
      </div>
      <div className="text-xs break-all text-muted-foreground md:text-right">
        {event.workspace_id || event.source || ""}
      </div>
    </button>
  )
}

export function StatusDot({ status }: { status: string }) {
  const tone = semanticStatusTone(status)
  const className =
    tone === "danger"
      ? "bg-destructive"
      : tone === "success"
        ? "bg-emerald-500"
        : tone === "active"
          ? "bg-primary"
          : tone === "warning"
            ? "bg-amber-500"
            : "bg-muted-foreground/60"
  return (
    <span
      className={cn("size-1.5 shrink-0 rounded-full", className)}
      aria-hidden
    />
  )
}

export function LoadingRows() {
  return (
    <div className="space-y-px">
      {Array.from({ length: 6 }).map((_, index) => (
        <div
          key={index}
          className="flex animate-pulse gap-3 border-b px-3 py-3 last:border-b-0"
        >
          <div className="h-3 w-16 rounded bg-muted" />
          <div className="h-3 w-20 rounded bg-muted" />
          <div className="h-3 flex-1 rounded bg-muted" />
        </div>
      ))}
    </div>
  )
}

export function LoadingShell() {
  return (
    <main className="flex min-h-[var(--tg-viewport-stable-height,100dvh)] items-center justify-center bg-background p-6 text-foreground">
      <div className="text-center">
        <RefreshCwIcon className="mx-auto mb-3 size-5 animate-spin text-muted-foreground" />
        <p className="text-sm font-medium">Opening Activity</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Authenticating Telegram session…
        </p>
      </div>
    </main>
  )
}

export function Unavailable({ message }: { message: string }) {
  return (
    <main className="flex min-h-[var(--tg-viewport-stable-height,100dvh)] items-center justify-center bg-background p-6 text-foreground">
      <div className="max-w-sm rounded-xl border bg-card p-5 text-center shadow-sm">
        <h1 className="text-base font-semibold">Activity unavailable</h1>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
      </div>
    </main>
  )
}
