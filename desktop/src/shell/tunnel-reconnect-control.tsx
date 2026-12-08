import {
  AlertCircle,
  CheckCircle2,
  LoaderCircle,
  PlugZap,
  RotateCw,
} from "lucide-react"
import { useState } from "react"

import { LifecycleTimeline } from "@/components/display/lifecycle-timeline"
import { StatusBadge } from "@/components/display/status-badge"
import {
  type StatusBadgeTone,
  statusToneColorClasses,
} from "@/components/display/status-badge-tone"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { formatUserTime } from "@/lib/user-time"
import { cn } from "@/lib/utils"

import { DesktopConfirmation } from "./desktop-confirmation"
import type {
  TunnelReconnectModel,
  TunnelReconnectStage,
} from "./use-tunnel-reconnect"

const stageLabels: Record<TunnelReconnectStage, string> = {
  requesting: "Requesting",
  restarting: "Restarting",
  started: "Generation started",
  verifying: "Verifying connection",
  connected: "Reconnected",
  failed: "Restart failed",
  timed_out: "Verification pending",
}

function labelForTunnel(model: TunnelReconnectModel) {
  if (model.stage && model.stage !== "connected")
    return stageLabels[model.stage]
  if (!model.available) return "Unavailable"
  const status = model.status
  if (!status) return "Checking"
  if (!status.tunnel_enabled) return "Disabled"
  if (!status.tunnel_configured) return "Not configured"
  if (status.tunnel_restarting) return "Restarting"
  if (status.tunnel_ready) return "Connected"
  if (status.tunnel_poll_failures || status.tunnel_poll_error_code)
    return "Degraded"
  if (status.tunnel_running) return "Connecting"
  return "Offline"
}

function toneForTunnel(model: TunnelReconnectModel): StatusBadgeTone {
  if (model.stage === "failed") return "error"
  if (model.stage === "timed_out") return "warn"
  if (model.busy) return "active"
  const label = labelForTunnel(model)
  if (label === "Connected") return "success"
  if (label === "Degraded" || label === "Connecting") return "warn"
  if (label === "Offline") return "error"
  return "neutral"
}

function LifecycleIcon({ model }: { model: TunnelReconnectModel }) {
  if (
    model.busy ||
    labelForTunnel(model) === "Connecting" ||
    labelForTunnel(model) === "Checking"
  ) {
    return <LoaderCircle className="animate-spin" aria-hidden="true" />
  }
  if (labelForTunnel(model) === "Connected")
    return <CheckCircle2 aria-hidden="true" />
  if (
    model.stage === "failed" ||
    model.stage === "timed_out" ||
    labelForTunnel(model) === "Degraded"
  ) {
    return <AlertCircle aria-hidden="true" />
  }
  return <PlugZap aria-hidden="true" />
}

export function DesktopTunnelReconnectControl({
  model,
  open,
  onOpenChange,
  compact = false,
}: {
  model: TunnelReconnectModel
  open: boolean
  onOpenChange: (open: boolean) => void
  compact?: boolean
}) {
  const label = labelForTunnel(model)
  const tone = toneForTunnel(model)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const canRestart =
    model.available &&
    Boolean(model.status?.tunnel_enabled && model.status.tunnel_configured) &&
    !model.busy
  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                size={compact ? "icon-sm" : "sm"}
                variant="ghost"
                aria-label={`OpenAI Tunnel: ${label}`}
                aria-expanded={open}
                data-desktop-tunnel-status={label
                  .toLowerCase()
                  .replaceAll(" ", "-")}
                data-status-tone={tone}
                className={cn(
                  "gap-1.5",
                  statusToneColorClasses[tone].text,
                  compact && "[&_svg]:size-3.5!",
                  !compact && "px-1.5"
                )}
              >
                <LifecycleIcon model={model} />
                {!compact && (
                  <span className="max-w-32 truncate">Tunnel: {label}</span>
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            OpenAI Tunnel · {label} · reconnect manually
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          align="start"
          sideOffset={8}
          className="w-[22rem] max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0"
          data-desktop-tunnel-lifecycle
        >
          <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-sm font-semibold">OpenAI Secure MCP Tunnel</p>
            </div>
            <StatusBadge tone={tone} className="shrink-0">
              {label}
            </StatusBadge>
          </div>
          <div className="space-y-3 px-4 py-3">
            <p
              role="status"
              aria-live="polite"
              className="text-xs text-muted-foreground"
            >
              {model.busy
                ? "Only OpenAI Tunnel is restarting. CodeMCP and other services remain running."
                : model.stage === "connected"
                  ? "Control-plane polling has recovered."
                  : model.stage === "timed_out"
                    ? "The connection is not yet verified; SDK retry may continue."
                    : "Restart the tunnel without restarting the CodeMCP runtime."}
            </p>
            {model.events.length > 0 && (
              <LifecycleTimeline
                compact
                label="Tunnel reconnect lifecycle"
                steps={model.events.map((event, index) => ({
                  id: `${event.at}-${index}`,
                  title: stageLabels[event.stage],
                  description: event.message,
                  dateTime: event.at,
                  time: formatUserTime(event.at, {
                    variant: "timeWithSeconds",
                  }),
                  state:
                    event.stage === "connected"
                      ? "completed"
                      : event.stage === "failed"
                        ? "failed"
                        : event.stage === "timed_out"
                          ? "warning"
                          : event.stage === model.stage && model.busy
                            ? "active"
                            : "completed",
                }))}
              />
            )}
            {model.error && (
              <p role="alert" className="text-xs break-words text-destructive">
                {model.error}
              </p>
            )}
            <Separator />
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground">Polling</dt>
              <dd className="text-right">
                {model.status?.tunnel_ready
                  ? "Ready"
                  : model.status?.tunnel_running
                    ? "Not ready"
                    : "Not running"}
              </dd>
              <dt className="text-muted-foreground">Last successful poll</dt>
              <dd className="text-right">
                {model.status?.tunnel_poll_last_success
                  ? formatUserTime(model.status.tunnel_poll_last_success, {
                      variant: "dateTime",
                    })
                  : "Not observed"}
              </dd>
              {Boolean(model.status?.tunnel_poll_error_code) && (
                <>
                  <dt className="text-muted-foreground">Poll error</dt>
                  <dd className="text-right break-all">
                    {model.status?.tunnel_poll_error_code}
                  </dd>
                </>
              )}
              {Boolean(model.status?.tunnel_poll_failures) && (
                <>
                  <dt className="text-muted-foreground">Failed polls</dt>
                  <dd className="text-right">
                    {model.status?.tunnel_poll_failures}
                  </dd>
                </>
              )}
              {Boolean(model.status?.tunnel_poll_http_status) && (
                <>
                  <dt className="text-muted-foreground">HTTP status</dt>
                  <dd className="text-right">
                    {model.status?.tunnel_poll_http_status}
                  </dd>
                </>
              )}
              {Boolean(model.status?.tunnel_poll_request_id) && (
                <>
                  <dt className="text-muted-foreground">OpenAI request ID</dt>
                  <dd className="text-right break-all">
                    {model.status?.tunnel_poll_request_id}
                  </dd>
                </>
              )}
              {Boolean(model.status?.tunnel_last_error) &&
                !model.status?.tunnel_ready &&
                !model.error && (
                  <>
                    <dt className="text-muted-foreground">Runtime error</dt>
                    <dd className="text-right break-words">
                      {model.status?.tunnel_last_error}
                    </dd>
                  </>
                )}
            </dl>
            <Button
              className="w-full"
              variant="outline"
              size="sm"
              disabled={!canRestart}
              onClick={() => setConfirmOpen(true)}
            >
              {model.busy ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <RotateCw />
              )}
              {model.busy
                ? "Reconnecting OpenAI Tunnel…"
                : "Reconnect OpenAI Tunnel"}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <DesktopConfirmation
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Reconnect OpenAI Tunnel?"
        description="The current OpenAI tunnel connection will be dropped and replaced. Active OpenAI sessions may disconnect until the new connection is verified. CodeMCP and other services keep running."
        confirmLabel="Reconnect tunnel"
        destructive
        onConfirm={() => {
          setConfirmOpen(false)
          void model.reconnect(true)
        }}
      />
    </>
  )
}
