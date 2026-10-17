import { useEffect, useState } from "react"

import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

export function sameRuntimeStatusBinding(
  a: RuntimeStatusSnapshot,
  b: RuntimeStatusSnapshot
) {
  return (
    Boolean(a.targetId && a.runId) &&
    a.targetId === b.targetId &&
    a.runId === b.runId &&
    a.switchGeneration === b.switchGeneration
  )
}

export function useRuntimeComponentObservation(
  snapshot: RuntimeStatusSnapshot
): RuntimeStatusSnapshot | null {
  const [lastReady, setLastReady] = useState<RuntimeStatusSnapshot | null>(null)

  useEffect(() => {
    if (snapshot.phase !== "ready") return
    let active = true
    queueMicrotask(() => {
      if (active) setLastReady(snapshot)
    })
    return () => {
      active = false
    }
  }, [snapshot])

  if (snapshot.phase === "ready") return snapshot
  return lastReady && sameRuntimeStatusBinding(snapshot, lastReady)
    ? lastReady
    : null
}
