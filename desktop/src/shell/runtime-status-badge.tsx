import { CircleAlert, CircleCheck, CircleX, LoaderCircle } from "lucide-react"
import type { ComponentProps } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import type { StatusBadgeTone } from "@/components/display/status-badge-tone"
import { cn } from "@/lib/utils"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { phaseLabel } from "./navigation-model"

const runtimeStatusTones: Record<DesktopShellPhase, StatusBadgeTone> = {
  discovering: "active",
  disconnected: "error",
  connecting: "active",
  connected: "success",
  degraded: "warn",
  reconnecting: "active",
}

export function DesktopRuntimeStatusBadge({
  phase,
  compact = false,
  className,
  ...props
}: ComponentProps<"button"> & {
  phase: DesktopShellPhase
  compact?: boolean
}) {
  return (
    <StatusBadge
      tone={runtimeStatusTones[phase]}
      asChild
      className={cn(
        "cursor-pointer hover:brightness-95 focus-visible:outline-none",
        compact ? "gap-1" : "gap-1.5",
        className
      )}
    >
      <button
        type="button"
        data-desktop-runtime-status
        aria-label={`Runtime status: ${phaseLabel(phase)}`}
        {...props}
      >
        <ConnectionStatusIcon phase={phase} />
        <span>{phaseLabel(phase)}</span>
      </button>
    </StatusBadge>
  )
}

function ConnectionStatusIcon({ phase }: { phase: DesktopShellPhase }) {
  if (
    phase === "discovering" ||
    phase === "connecting" ||
    phase === "reconnecting"
  ) {
    return <LoaderCircle aria-hidden="true" className="animate-spin" />
  }
  if (phase === "connected") {
    return <CircleCheck aria-hidden="true" />
  }
  if (phase === "degraded") {
    return <CircleAlert aria-hidden="true" />
  }
  return <CircleX aria-hidden="true" />
}
