import { createContext, useContext, useSyncExternalStore } from "react"

import type { RuntimeStatusSnapshot, RuntimeStatusStore } from "./status-store"

export const RuntimeStatusContext = createContext<RuntimeStatusStore | null>(
  null
)

const unavailable: RuntimeStatusSnapshot = Object.freeze({
  phase: "idle",
  source: "go-status-sync",
  targetId: "",
  switchGeneration: 0,
  runId: "",
  revision: 0,
  cursor: "",
  targets: Object.freeze({}),
  error: "",
  sequence: 0,
})

const noopSubscribe = () => () => {}

export function useRuntimeStatusSnapshot(): RuntimeStatusSnapshot {
  const store = useContext(RuntimeStatusContext)
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? (() => unavailable)
  )
}
