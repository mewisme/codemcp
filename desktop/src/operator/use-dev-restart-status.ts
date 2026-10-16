import { useCallback, useEffect, useRef, useState } from "react"

import {
  type DesktopDevRestartStatus,
  readDesktopDevRestartStatus,
} from "@/native/dev-restart"

/** Poll Tauri directly, because the Go connection disappears during restart. */
export function useDesktopDevRestartStatus(
  read: typeof readDesktopDevRestartStatus = readDesktopDevRestartStatus,
  enabled = true
) {
  const [status, setStatus] = useState<DesktopDevRestartStatus>({
    phase: "idle",
  })
  const [observedAt, setObservedAt] = useState(0)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    if (!enabled) return
    const sequence = ++generation.current
    try {
      const next = await read()
      if (sequence === generation.current && next?.phase) {
        setStatus(next)
        setObservedAt(Date.now())
      }
    } catch {
      // During startup or a native upgrade, keep the last authoritative state.
      // A failed status fetch must not be misreported as a failed Go rebuild.
    }
  }, [read, enabled])

  useEffect(() => {
    const lease = generation
    if (!enabled) {
      ++lease.current
      queueMicrotask(() => setStatus({ phase: "idle" }))
      return
    }
    // Schedule the first native read after effect setup, avoiding a sync
    // state update from React's effect lifecycle.
    queueMicrotask(() => void refresh())
    const timer = window.setInterval(() => void refresh(), 1_200)
    return () => {
      ++lease.current
      window.clearInterval(timer)
    }
  }, [refresh, enabled])

  return { status, refresh, observedAt }
}
