import { useEffect, useRef } from "react"
import { toast } from "sonner"

import type {
  DesktopConnectionSnapshot,
  DesktopRuntimeAttachmentStatus,
  RuntimeTargetView,
} from "@/native/runtime"

import type { DesktopRoutePath } from "../shell/layout-state"
import { desktopRecovery } from "./recovery"
import type { DesktopShellPhase } from "./runtime-shell"

const runtimeToastId = "desktop-runtime-recovery"

/** A single, actionable runtime notice shared by every Desktop route. */
export function DesktopRuntimeToast({
  phase,
  error,
  target,
  connection,
  attachment,
  onRefresh,
  onNavigate,
}: {
  phase: DesktopShellPhase
  error: string
  target: RuntimeTargetView | null
  connection: DesktopConnectionSnapshot
  attachment?: DesktopRuntimeAttachmentStatus | null
  onRefresh: () => void
  onNavigate: (path: DesktopRoutePath) => void
}) {
  const recovery = desktopRecovery(phase, error, target, connection, attachment)
  const callbacks = useRef({ onRefresh, onNavigate })
  useEffect(() => {
    callbacks.current = { onRefresh, onNavigate }
  }, [onRefresh, onNavigate])

  const message = recovery?.message
  const action = recovery?.action
  const severity = recovery?.severity

  useEffect(() => {
    if (!message) {
      toast.dismiss(runtimeToastId)
      return
    }

    const options = {
      id: runtimeToastId,
      duration: Infinity,
      ...(action
        ? {
            action: {
              label:
                action === "refresh"
                  ? "Retry"
                  : action === "settings"
                    ? "Open setup"
                    : "Runtime details",
              onClick: () => {
                if (action === "refresh") callbacks.current.onRefresh()
                else
                  callbacks.current.onNavigate(
                    action === "settings" ? "/settings" : "/runtime"
                  )
              },
            },
          }
        : {}),
    }

    if (severity === "destructive") toast.error(message, options)
    else if (phase === "discovering" || phase === "connecting")
      toast.info(message, options)
    else toast.warning(message, options)

    return () => {
      toast.dismiss(runtimeToastId)
    }
  }, [message, action, severity, phase])

  return null
}
