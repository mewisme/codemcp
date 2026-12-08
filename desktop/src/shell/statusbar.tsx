import { type Ref } from "react"

import {
  type StatusBadgeTone,
  statusToneColorClasses,
} from "@/components/display/status-badge-tone"
import { cn } from "@/lib/utils"
import { useDataHealthState } from "@/runtime/data-health-context"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { phaseLabel } from "./navigation-model"

const phaseTones: Record<DesktopShellPhase, StatusBadgeTone> = {
  discovering: "active",
  disconnected: "error",
  connecting: "active",
  connected: "success",
  degraded: "warn",
  reconnecting: "active",
}

export function DesktopStatusBar({
  leftSlotRef,
  label,
}: {
  leftSlotRef?: Ref<HTMLDivElement>
  label?: string
}) {
  return (
    <footer
      aria-label="Desktop status bar"
      data-desktop-statusbar
      className="relative z-20 flex h-7 w-full shrink-0 items-center justify-between gap-3 overflow-hidden border-t border-border/70 bg-background/95 px-3 text-[11px] leading-none text-foreground/80 select-none"
    >
      <div
        ref={leftSlotRef}
        data-desktop-statusbar-left
        className="flex min-w-0 flex-1 items-center gap-2"
      >
        {label ? <span className="truncate">{label}</span> : null}
      </div>
      <div
        data-desktop-statusbar-right
        className="flex shrink-0 items-center"
      />
    </footer>
  )
}

export function DesktopRuntimeStatusBarItem({
  phase,
  targetName,
}: {
  phase: DesktopShellPhase
  targetName?: string
}) {
  const health = useDataHealthState()
  const connectedPhase = phase === "connected"
  const tone =
    connectedPhase && health === "error"
      ? "error"
      : connectedPhase && health === "delayed"
        ? "warn"
        : phaseTones[phase]
  const label = phaseLabel(phase)
  const dataLabel =
    connectedPhase && health
      ? health === "error"
        ? " · data error"
        : " · data delayed"
      : ""

  return (
    <div
      data-desktop-statusbar-runtime
      data-runtime-phase={phase}
      role="group"
      aria-label={`Runtime ${label}${dataLabel}${targetName ? ` · ${targetName}` : ""}`}
      className="flex min-w-0 items-center gap-2"
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex shrink-0 items-center",
          statusToneColorClasses[tone].text
        )}
      >
        <span className="size-1.5 rounded-full bg-current" />
      </span>
      <span className="shrink-0 font-medium text-foreground/85">
        Runtime {label}
        {dataLabel}
      </span>
      {targetName ? (
        <>
          <span aria-hidden="true" className="text-border">
            |
          </span>
          <span className="max-w-48 min-w-0 truncate" title={targetName}>
            {targetName}
          </span>
        </>
      ) : null}
    </div>
  )
}
