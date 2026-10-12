import { Clock3, TerminalSquare } from "lucide-react"

import { StatusBadge } from "@/components/display/status-badge"
import { Separator } from "@/components/ui/separator"

/** Safe identity-only summary shared by the native overlay and DOM fallback. */
export function ApprovalRequestSummary({
  tool,
  workspace,
  countdown,
  urgent,
}: {
  tool: string
  workspace: string
  countdown: string
  urgent: boolean
}) {
  return (
    <section
      aria-label="Requested operation"
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          Requested operation
        </span>
        <StatusBadge tone={urgent ? "error" : "warn"}>
          <Clock3 aria-hidden="true" className="size-3" />
          <span role="timer" aria-label="Approval time remaining">
            {countdown}
          </span>
        </StatusBadge>
      </div>
      <div className="min-w-0 rounded-xl border bg-muted/20 p-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background">
            <TerminalSquare
              aria-hidden="true"
              className="size-4 text-muted-foreground"
            />
          </span>
          <div className="min-w-0">
            <p className="font-medium break-words">{tool}</p>
            <p className="text-xs text-muted-foreground">Tool request</p>
          </div>
        </div>
        <Separator className="my-3" />
        <div className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-start gap-2 text-xs">
          <span className="text-muted-foreground">Workspace</span>
          <span className="min-w-0 font-mono break-all text-foreground">
            {workspace}
          </span>
        </div>
      </div>
    </section>
  )
}
