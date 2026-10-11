import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { DesktopSetupClient } from "./setup/client"
import {
  readDesktopConnectionState,
  type DesktopConnectionPhase,
  type RuntimeTargetsSnapshot,
} from "./native"

export type DesktopShellPhase =
  | "discovering"
  | "disconnected"
  | "connecting"
  | "connected"
  | "degraded"
  | "reconnecting"

const INVENTORY_RECONCILE_MS = 10_000

export function useDesktopRuntimeShell(client: DesktopSetupClient) {
  const [snapshot, setSnapshot] = useState<RuntimeTargetsSnapshot | null>(null)
  const [discovering, setDiscovering] = useState(true)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState("")
  const refreshing = useRef(false)

  const refresh = useCallback(
    async (reconnect = true) => {
      // Native WSL inspection can take much longer than a UI tick. Do not
      // queue overlapping discovery/attachment attempts against the host.
      if (refreshing.current) return null
      refreshing.current = true
      setError("")
      try {
        const next = await client.targets()
        setSnapshot(next)
        // Target discovery is complete even if attaching the selected runtime
        // takes longer (especially when WSL development uses `go run`).
        // Keep that wait in the separate "connecting" phase.
        setDiscovering(false)
        const selectedId = next.active_target_id ?? next.selected?.target_id
        const selected = next.targets.find(
          (target) => target.target_id === selectedId
        )
        if (
          reconnect &&
          selected?.state === "ready" &&
          next.connection.phase !== "connected"
        ) {
          setSwitching(true)
          try {
            const result = await client.activateTarget(selected.target_id)
            const updated = await client.targets()
            setSnapshot({
              ...updated,
              active_target_id: result.target.target_id,
              connection: result.connection,
              switch_generation: result.switch_generation,
            })
            return updated
          } finally {
            setSwitching(false)
          }
        }
        return next
      } catch (value) {
        setError(errorText(value))
        return null
      } finally {
        setDiscovering(false)
        refreshing.current = false
      }
    },
    [client]
  )

  useEffect(() => {
    queueMicrotask(() => {
      // A UI reload does not restart the native host. Reattach if its saved
      // target is ready but its connection is still disconnected.
      void refresh()
    })
  }, [refresh])

  // Connection health is polled directly from native Rust, while target
  // identity/active flags come from an earlier (potentially slow) discovery.
  // Startup attachment or a native reconnect may finish AFTER discovery:
  // refresh that inventory without issuing another target activation.
  const inventoryNeedsSync = snapshot !== null && runtimeInventoryNeedsSync(snapshot)
  useEffect(() => {
    if (!inventoryNeedsSync) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) void refresh(false)
    })
    // The first attempt may overlap an in-flight discovery/activation, or
    // receive an inventory cached before cutover. Retry at a bounded cadence
    // until the native target binding is reflected in the React shell.
    const interval = window.setInterval(() => void refresh(false), INVENTORY_RECONCILE_MS)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [inventoryNeedsSync, refresh])

  // The native protocol retries a dropped active session, but it cannot
  // repair a failed initial discovery in the React inventory. Retry only
  // when the inventory is unavailable or a saved target is disconnected.
  const needsDiscoveryRecovery =
    !snapshot ||
    snapshot.targets.length === 0 ||
    ((snapshot.active_target_id || snapshot.selected?.target_id) &&
      (snapshot.connection.phase === "disconnected" ||
        snapshot.connection.phase === "closed"))
  useEffect(() => {
    if (!needsDiscoveryRecovery) return
    const interval = window.setInterval(() => void refresh(), 30_000)
    return () => window.clearInterval(interval)
  }, [needsDiscoveryRecovery, refresh])

  // The Go target inventory is expensive to rediscover (especially through
  // WSL go-run development). The Rust connection snapshot is cheap and tracks
  // reconnects, runtime replacement and control/stream health without probes.
  useEffect(() => {
    let closed = false
    let pending = false
    const interval = window.setInterval(() => {
      if (pending || closed) return
      pending = true
      void readDesktopConnectionState()
        .then((connection) => {
          if (closed) return
          setSnapshot((current) => {
            if (
              !current ||
              JSON.stringify(current.connection) === JSON.stringify(connection)
            ) {
              return current
            }
            return { ...current, connection }
          })
        })
        .catch(() => {
          // A temporarily missing native host is represented by the previous
          // connection snapshot until the user refreshes the target inventory.
        })
        .finally(() => {
          pending = false
        })
    }, 1500)
    return () => {
      closed = true
      window.clearInterval(interval)
    }
  }, [])

  const selectedTargetId = useMemo(() => {
    if (!snapshot) return ""
    if (snapshot.active_target_id) return snapshot.active_target_id
    return snapshot.selected?.target_id ?? ""
  }, [snapshot])

  const selectTarget = useCallback(
    async (targetId: string) => {
      if (!snapshot || !targetId) return false
      if (
        snapshot.active_target_id === targetId &&
        snapshot.connection.phase === "connected"
      )
        return true
      setSwitching(true)
      setError("")
      try {
        const result = await client.activateTarget(targetId)
        const next = await client.targets()
        setSnapshot({
          ...next,
          active_target_id: result.target.target_id,
          connection: result.connection,
          switch_generation: result.switch_generation,
        })
        return true
      } catch (value) {
        setError(errorText(value))
        return false
      } finally {
        setSwitching(false)
      }
    },
    [client, snapshot]
  )

  const activeTarget =
    snapshot?.targets.find(
      (target) => target.target_id === snapshot.active_target_id
    ) ?? null

  return {
    snapshot,
    targets: snapshot?.targets ?? [],
    selectedTargetId,
    activeTarget,
    phase: resolveDesktopShellPhase(snapshot, discovering, switching),
    error,
    refresh,
    selectTarget,
  }
}

export function resolveDesktopShellPhase(
  snapshot: RuntimeTargetsSnapshot | null,
  discovering: boolean,
  switching: boolean
): DesktopShellPhase {
  if (snapshot && runtimeInventoryNeedsSync(snapshot)) return "connecting"
  if (switching) return "connecting"
  if (discovering) return "discovering"
  if (!snapshot) return "disconnected"
  if (
    snapshot.connection.phase === "degraded" ||
    snapshot.targets.find(
      (target) => target.target_id === snapshot.active_target_id
    )?.degraded
  ) {
    return "degraded"
  }
  return connectionPhase(snapshot.connection.phase)
}

// A connected socket alone cannot authorize UI operations: the inventory
// must identify that SAME active target. Otherwise the header and Runtime
// page can disagree and operation requests can carry a stale binding.
export function runtimeInventoryNeedsSync(snapshot: RuntimeTargetsSnapshot): boolean {
  if (snapshot.connection.phase !== "connected" && snapshot.connection.phase !== "degraded") {
    return false
  }
  const targetId = snapshot.connection.target_id
  return !targetId ||
    snapshot.active_target_id !== targetId ||
    !snapshot.targets.some((target) => target.target_id === targetId && target.active)
}

function connectionPhase(phase: DesktopConnectionPhase): DesktopShellPhase {
  switch (phase) {
    case "connecting":
      return "connecting"
    case "connected":
      return "connected"
    case "reconnecting":
      return "reconnecting"
    case "degraded":
      return "degraded"
    case "closed":
    case "disconnected":
      return "disconnected"
  }
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
