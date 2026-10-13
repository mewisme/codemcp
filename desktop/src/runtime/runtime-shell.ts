import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  type DesktopConnectionPhase,
  type DesktopRuntimeAttachmentStatus,
  readDesktopAttachmentStatus,
  readDesktopConnectionState,
  type RuntimeTargetsSnapshot,
} from "@/native/runtime"

import type { DesktopSetupClient } from "../setup/client"
import type { DesktopRuntimeBinding } from "./runtime-client"

export type DesktopShellPhase =
  | "discovering"
  | "disconnected"
  | "connecting"
  | "connected"
  | "degraded"
  | "reconnecting"

const SWITCH_TIMEOUT_MS = 20_000
const INVENTORY_RECONCILE_MS = 10_000

export function useDesktopRuntimeShell(client: DesktopSetupClient) {
  const [snapshot, setSnapshot] = useState<RuntimeTargetsSnapshot | null>(null)
  const [discovering, setDiscovering] = useState(true)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState("")
  const [attachment, setAttachment] =
    useState<DesktopRuntimeAttachmentStatus | null>(null)
  const refreshing = useRef(false)
  const switchingPending = useRef(false)
  const [switchTimedOut, setSwitchTimedOut] = useState(false)
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const beginSwitch = useCallback(() => {
    if (switchingPending.current) return false
    switchingPending.current = true
    setSwitchTimedOut(false)
    setSwitching(true)
    switchTimer.current = setTimeout(() => {
      setSwitchTimedOut(true)
      setSwitching(false)
      setError(
        "Runtime activation is taking too long. Check the native connection state or retry after it finishes."
      )
    }, SWITCH_TIMEOUT_MS)
    return true
  }, [])
  const endSwitch = useCallback(() => {
    switchingPending.current = false
    if (switchTimer.current) clearTimeout(switchTimer.current)
    switchTimer.current = null
    setSwitchTimedOut(false)
    setSwitching(false)
  }, [])
  useEffect(
    () => () => {
      if (switchTimer.current) clearTimeout(switchTimer.current)
    },
    []
  )

  const refresh = useCallback(
    async (reconnect = true) => {
      // Native WSL inspection can take much longer than a UI tick. Do not
      // queue overlapping discovery/attachment attempts against the host.
      if (refreshing.current || switchingPending.current) return null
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
          if (!beginSwitch()) return next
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
            endSwitch()
          }
        }
        return next
      } catch (value) {
        const message = errorText(value)
        // Native startup owns the ongoing single-flight attach. Its
        // attachment-status IPC reports progress; this is not an error.
        setError(
          message.includes("attachment is already in progress") ? "" : message
        )
        return null
      } finally {
        setDiscovering(false)
        refreshing.current = false
      }
    },
    [client, beginSwitch, endSwitch]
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
  const session = useMemo(
    () => (switching ? null : resolveDesktopActiveRuntimeSession(snapshot)),
    [snapshot, switching]
  )
  const inventoryNeedsSync =
    snapshot !== null &&
    (runtimeInventoryNeedsSync(snapshot) ||
      ((snapshot.connection.phase === "connected" ||
        snapshot.connection.phase === "degraded") &&
        !session))
  useEffect(() => {
    if (!inventoryNeedsSync) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) void refresh(false)
    })
    // The first attempt may overlap an in-flight discovery/activation, or
    // receive an inventory cached before cutover. Retry at a bounded cadence
    // until the native target binding is reflected in the React shell.
    const interval = window.setInterval(
      () => void refresh(false),
      INVENTORY_RECONCILE_MS
    )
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
      void Promise.all([
        readDesktopConnectionState(),
        readDesktopAttachmentStatus(),
      ])
        .then(([connection, progress]) => {
          if (closed) return
          setAttachment(progress)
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
      if (!snapshot || !targetId || switchingPending.current) return false
      if (
        snapshot.active_target_id === targetId &&
        snapshot.connection.phase === "connected"
      )
        return true
      if (!beginSwitch()) return false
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
        endSwitch()
      }
    },
    [client, snapshot, beginSwitch, endSwitch]
  )

  const activeTarget =
    snapshot?.targets.find(
      (target) => target.target_id === snapshot.active_target_id
    ) ?? null

  const nativePhase = resolveDesktopShellPhase(snapshot, discovering, switching)
  const selectedId = snapshot?.active_target_id ?? snapshot?.selected?.target_id
  const relevantAttachment =
    !!attachment?.target_id && attachment.target_id === selectedId
  const attaching =
    relevantAttachment &&
    (attachment.stage === "inspecting" ||
      attachment.stage === "bootstrapping" ||
      attachment.stage === "preparing")
  const phase =
    nativePhase === "connected" || nativePhase === "degraded"
      ? session
        ? nativePhase
        : ("connecting" as const)
      : attaching
        ? ("connecting" as const)
        : relevantAttachment && attachment.stage === "failed"
          ? ("disconnected" as const)
          : nativePhase

  return {
    snapshot,
    targets: snapshot?.targets ?? [],
    selectedTargetId,
    activeTarget,
    session,
    phase,
    error:
      phase !== "connected" &&
      relevantAttachment &&
      attachment.stage === "failed"
        ? attachment.error || "Desktop runtime attachment failed"
        : error,
    attachment,
    switchTimedOut,
    refresh,
    selectTarget,
  }
}

/** The Desktop shell is the single frontend authority for runtime RPC identity. */
export function resolveDesktopActiveRuntimeSession(
  snapshot: RuntimeTargetsSnapshot | null
): DesktopRuntimeBinding | null {
  if (!snapshot) return null
  const {
    active_target_id: targetId,
    connection,
    switch_generation: generation,
  } = snapshot
  if (
    (connection.phase !== "connected" && connection.phase !== "degraded") ||
    !targetId ||
    connection.target_id !== targetId ||
    !connection.run_id ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !snapshot.targets.some(
      (target) => target.target_id === targetId && target.active
    )
  )
    return null
  return { targetId, generation, runId: connection.run_id }
}

export function resolveDesktopShellPhase(
  snapshot: RuntimeTargetsSnapshot | null,
  discovering: boolean,
  switching: boolean
): DesktopShellPhase {
  if (!snapshot) return discovering ? "discovering" : "disconnected"
  if (runtimeInventoryNeedsSync(snapshot)) return "connecting"
  if (
    snapshot.connection.phase === "degraded" ||
    snapshot.targets.find(
      (target) => target.target_id === snapshot.active_target_id
    )?.degraded
  )
    return "degraded"
  if (
    snapshot.connection.phase === "connected" ||
    snapshot.connection.phase === "reconnecting"
  )
    return connectionPhase(snapshot.connection.phase)
  if (switching) return "connecting"
  if (discovering) return "discovering"
  return connectionPhase(snapshot.connection.phase)
}

// A connected socket alone cannot authorize UI operations: the inventory
// must identify that SAME active target. Otherwise the header and Runtime
// page can disagree and operation requests can carry a stale binding.
export function runtimeInventoryNeedsSync(
  snapshot: RuntimeTargetsSnapshot
): boolean {
  if (
    snapshot.connection.phase !== "connected" &&
    snapshot.connection.phase !== "degraded"
  ) {
    return false
  }
  const targetId = snapshot.connection.target_id
  return (
    !targetId ||
    snapshot.active_target_id !== targetId ||
    !snapshot.targets.some(
      (target) => target.target_id === targetId && target.active
    )
  )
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
