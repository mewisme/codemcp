import { LoaderCircle, X } from "lucide-react"
import { useEffect, useState } from "react"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
} from "@/shell/page-header-actions"

// Mirrors the Go ChatGPT Web interactive login deadline.
const LOGIN_LIMIT_SECONDS = 10 * 60

function formatLoginElapsed(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`
}

/**
 * Mounted only while a sign-in is active, so its clock starts with the wait.
 * After a Desktop reload the clock restarts: Go does not report a start time.
 */
export function LoginProgress({
  restoring,
  cancelling,
  onCancel,
}: {
  restoring: boolean
  cancelling: boolean
  onCancel: () => void
}) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const started = Date.now()
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000
    )
    return () => window.clearInterval(timer)
  }, [])
  const overdue = elapsed >= LOGIN_LIMIT_SECONDS
  const label = overdue
    ? "Sign-in is past its 10 minute limit"
    : restoring
      ? "Restoring ChatGPT session"
      : "Waiting for ChatGPT sign-in"
  return (
    <>
      <span
        role="status"
        aria-live="polite"
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        <span>{label}</span>
        <span className="tabular-nums">{formatLoginElapsed(elapsed)}</span>
      </span>
      <DesktopPageActionTooltip label="Cancel sign-in">
        <DesktopPageActionButton
          size="sm"
          variant="outline"
          aria-label="Cancel sign-in"
          disabled={cancelling}
          onClick={onCancel}
        >
          <X />
          <span data-desktop-action-label>
            {cancelling ? "Cancelling" : "Cancel sign-in"}
          </span>
        </DesktopPageActionButton>
      </DesktopPageActionTooltip>
    </>
  )
}
