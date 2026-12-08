import { ArrowRight, Bot, CircleAlert, CircleCheck } from "lucide-react"

import { StateCut } from "@/components/keyframery/state-cut"
import { ValueCut } from "@/components/keyframery/value-cut"
import { Button } from "@/components/ui/button"
import type { StatusOverview } from "@/lib/runtime-domain"

export function MetricLink({
  icon: Icon,
  label,
  value,
  detail,
  onClick,
}: {
  icon: typeof Bot
  label: string
  value: string
  detail: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 items-center gap-3 rounded-lg border bg-card/70 px-4 py-3 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      aria-label={`Open ${label.toLowerCase()}`}
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted/70">
        <Icon className="size-5 text-muted-foreground" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-xl leading-tight font-semibold tabular-nums">
          <ValueCut value={/^\d+$/.test(value) ? Number(value) : value} />
        </span>
        <span className="truncate text-xs text-muted-foreground">{detail}</span>
      </div>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground opacity-60 transition-transform group-hover:translate-x-0.5" />
    </button>
  )
}

export function CardLink({
  label,
  onClick,
}: {
  label: string
  onClick: () => void
}) {
  return (
    <Button variant="ghost" size="sm" onClick={onClick}>
      {label}
      <ArrowRight data-icon="inline-end" />
    </Button>
  )
}

export function ServiceFootnote({
  status,
  onOpen,
}: {
  status: StatusOverview | null
  onOpen: () => void
}) {
  const enabled = status
    ? [
        {
          name: "MCP HTTP",
          enabled: status.mcp_http_enabled,
          ready: status.mcp_http_enabled,
        },
        {
          name: "Tunnel",
          enabled: status.tunnel_enabled,
          ready: status.tunnel_ready,
        },
        {
          name: "Telegram",
          enabled: status.telegram_enabled,
          ready: status.telegram_healthy,
        },
      ].filter((service) => service.enabled)
    : []
  const failing = enabled.filter((service) => !service.ready)
  return (
    <div
      data-home-service-summary
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-card/50 px-4 py-3 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        {failing.length ? (
          <CircleAlert className="size-4 shrink-0 text-destructive" />
        ) : (
          <CircleCheck className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="font-medium">Services</span>
        <StateCut
          state={
            !status ? "unknown" : failing.length ? "needs-review" : "ready"
          }
          className="min-w-0 text-muted-foreground"
        >
          {!status
            ? "Status unavailable"
            : failing.length
              ? `${failing.length} ${failing.length === 1 ? "service needs" : "services need"} attention · see above`
              : `${enabled.length} enabled · no reported issues`}
        </StateCut>
      </div>
      <CardLink label="Connections" onClick={onOpen} />
    </div>
  )
}
