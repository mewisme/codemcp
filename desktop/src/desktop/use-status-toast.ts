import { useEffect, useRef } from "react"
import { toast } from "sonner"

/** Keep an asynchronous page-level notice in Sonner until its condition clears. */
export function useStatusToast({
  id,
  message,
  level = "error",
  action,
  duration = Infinity,
  represented = false,
}: {
  id: string
  message?: string | null | false
  level?: "info" | "warning" | "error" | "success"
  action?: { label: string; onClick: () => void }
  duration?: number
  /** The same information is already visible in a dialog, panel or status. */
  represented?: boolean
}) {
  const actionRef = useRef(action)
  const actionLabel = action?.label
  useEffect(() => {
    actionRef.current = action
  }, [action])

  useEffect(() => {
    if (!message || represented) {
      toast.dismiss(id)
      return
    }
    toast[level](message, {
      id,
      duration,
      ...(actionLabel
        ? {
            action: {
              label: actionLabel,
              onClick: () => actionRef.current?.onClick(),
            },
          }
        : {}),
    })
    return () => {
      toast.dismiss(id)
    }
  }, [id, message, level, duration, actionLabel, represented])
}
