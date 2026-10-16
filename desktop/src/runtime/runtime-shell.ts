import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  type DesktopConnectionPhase,
  type DesktopRuntimeAttachmentStatus,
  readDesktopAttachmentStatus,
  readDesktopConnectionState,
  type RuntimeSwitchResult,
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
const SWITCH_RECONCILE_MS = 2_000

export function useDesktopRuntimeShell(client: DesktopSetupClient) {
  const [snapshot, setSnapshot] = useState<RuntimeTargetsSnapshot | null>(null)
  const [discovering, setDiscovering] = useState(true)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState("")
  const [attachment, setAttachment] =
    useState<DesktopRuntimeAttachmentStatus | null>(null)
  const refreshing = useRef(false)
  const refreshLease = useRef(0)
  const switchingPending = useRef(false)
  const requestEpoch = useRef(0)
  const acceptedGeneration = useRef(-1)
  const acceptedTarget = useRef("")
  const snapshotRef = useRef<RuntimeTargetsSnapshot | null>(null)
  const observedNativeBinding = useRef<{
    targetId?: string
    runId?: string
  } | null>(null)
  const [bindingNeedsSync, setBindingNeedsSync] = useState(false)
  const switchLease = useRef<{ epoch: number; targetId: string } | null>(null)
  const switchTimedOutRef = useRef(false)
  const reconcilingSwitch = useRef(false)
  const [switchTimedOut, setSwitchTimedOut] = useState(false)
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const publishSnapshot = useCallback(
    (next: RuntimeTargetsSnapshot, epoch: number) => {
      if (
        requestEpoch.current !== epoch ||
        !Number.isSafeInteger(next.switch_generation) ||
        next.switch_generation < acceptedGeneration.current
      )
        return false
      // Returning to a previously used target must advance native switch
      // generation. Reconnects of the same target may replace only its run.
      if (
        next.switch_generation === acceptedGeneration.current &&
        acceptedTarget.current &&
        next.active_target_id &&
        next.active_target_id !== acceptedTarget.current
      )
        return false
      acceptedGeneration.current = next.switch_generation
      if (next.active_target_id) acceptedTarget.current = next.active_target_id
      snapshotRef.current = next
      setSnapshot(next)
      const observed = observedNativeBinding.current
      if (
        observed &&
        next.connection.target_id === observed.targetId &&
        next.connection.run_id === observed.runId
      ) {
        observedNativeBinding.current = null
        setBindingNeedsSync(false)
      }
      return true
    },
    []
  )
  const beginSwitch = useCallback((targetId: string, retry = false) => {
    if (switchingPending.current && !retry) return null
    const epoch = ++requestEpoch.current
    switchLease.current = { epoch, targetId }
    switchingPending.current = true
    switchTimedOutRef.current = false
    setSwitchTimedOut(false)
    setSwitching(true)
    if (switchTimer.current) clearTimeout(switchTimer.current)
    switchTimer.current = setTimeout(() => {
      if (switchLease.current?.epoch !== epoch) return
      // This is only a UI advisory. The native candidate may still be
      // preparing (notably WSL); the old binding remains non-actionable.
      switchTimedOutRef.current = true
      setSwitchTimedOut(true)
      setError(
        "Runtime activation is still pending. Native reconciliation will verify the target before enabling operations. Retry after the native operation finishes."
      )
    }, SWITCH_TIMEOUT_MS)
    return epoch
  }, [])
  const endSwitch = useCallback((epoch: number) => {
    if (switchLease.current?.epoch !== epoch) return
    switchLease.current = null
    switchingPending.current = false
    switchTimedOutRef.current = false
    if (switchTimer.current) clearTimeout(switchTimer.current)
    switchTimer.current = null
    setSwitchTimedOut(false)
    setSwitching(false)
  }, [])
  useEffect(() => {
    const epochRef = requestEpoch
    const leaseRef = switchLease
    const pendingRef = switchingPending
    const timerRef = switchTimer
    return () => {
      ++epochRef.current
      leaseRef.current = null
      pendingRef.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const reconcileSwitch = useCallback(async () => {
    const lease = switchLease.current
    if (!lease || !switchTimedOutRef.current || reconcilingSwitch.current)
      return false
    reconcilingSwitch.current = true
    try {
      const [latest, progress] = await Promise.all([
        client.targets(),
        readDesktopAttachmentStatus().catch(() => null),
      ])
      if (switchLease.current?.epoch !== lease.epoch) return false
      if (
        latest.active_target_id === lease.targetId &&
        resolveDesktopActiveRuntimeSession(latest)?.targetId ===
          lease.targetId &&
        publishSnapshot(latest, lease.epoch)
      ) {
        setError("")
        endSwitch(lease.epoch)
        return true
      }
      // Attachment diagnostics are not bound to this exact invocation.
      // Native attach can take longer than 20 seconds; keep the old session
      // fenced until a complete authoritative target inventory is available.
      if (
        progress?.stage === "failed" &&
        progress.target_id === lease.targetId
      ) {
        // Attachment status is not correlated to this exact attempt. It can
        // describe a previous failure, so it cannot release the session fence.
        setError(progress.error || "Desktop runtime attachment failed")
      }
      return false
    } catch {
      return false
    } finally {
      reconcilingSwitch.current = false
    }
  }, [client, endSwitch, publishSnapshot])

  useEffect(() => {
    if (!switchTimedOut) return
    let cancelled = false
    const interval = window.setInterval(
      () => void reconcileSwitch(),
      SWITCH_RECONCILE_MS
    )
    queueMicrotask(() => {
      if (!cancelled) void reconcileSwitch()
    })
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [switchTimedOut, reconcileSwitch])

  const refresh = useCallback(
    async (reconnect = true) => {
      // Native WSL inspection can take much longer than a UI tick. Do not
      // queue overlapping discovery/attachment attempts against the host.
      if (refreshing.current || switchingPending.current) return null
      refreshing.current = true
      const refreshId = ++refreshLease.current
      const epoch = ++requestEpoch.current
      setError("")
      try {
        const next = await client.targets()
        if (!publishSnapshot(next, epoch)) return null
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
          const lease = beginSwitch(selected.target_id)
          if (lease === null) return next
          // Native attachment may never settle; do not retain the discovery
          // mutex after the inventory has already been published.
          refreshing.current = false
          let nativeConfirmed = false
          try {
            const result = await client.activateTarget(selected.target_id)
            if (switchLease.current?.epoch !== lease) return null
            nativeConfirmed = true
            if (!runtimeSwitchResultMatchesTarget(result, selected.target_id)) {
              throw new Error(
                "Native activation returned a different runtime target"
              )
            }
            const updated = await client.targets()
            if (switchLease.current?.epoch !== lease) return null
            if (
              !runtimeSwitchInventoryMatchesResult(
                result,
                updated,
                selected.target_id
              ) ||
              !publishSnapshot(updated, lease)
            ) {
              // Do not merge a stale inventory with a different native
              // switch reply. Keep all operator actions fenced until a
              // fresh native snapshot confirms the cutover.
              switchTimedOutRef.current = true
              setSwitchTimedOut(true)
              setError("Runtime activation needs native target reconciliation.")
              return null
            }
            setError("")
            endSwitch(lease)
            return updated
          } catch (value) {
            if (switchLease.current?.epoch === lease) {
              const message = errorText(value)
              if (
                nativeConfirmed ||
                message.includes("attachment is already in progress")
              ) {
                switchTimedOutRef.current = true
                setSwitchTimedOut(true)
              }
              setError(message)
            }
            return null
          } finally {
            if (
              switchLease.current?.epoch === lease &&
              !switchTimedOutRef.current
            )
              endSwitch(lease)
          }
        }
        return next
      } catch (value) {
        if (requestEpoch.current !== epoch) return null
        const message = errorText(value)
        // Native startup owns the ongoing single-flight attach. Its
        // attachment-status IPC reports progress; this is not an error.
        setError(
          message.includes("attachment is already in progress") ? "" : message
        )
        return null
      } finally {
        if (requestEpoch.current === epoch || switchLease.current === null)
          setDiscovering(false)
        if (refreshLease.current === refreshId) refreshing.current = false
      }
    },
    [client, beginSwitch, endSwitch, publishSnapshot]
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
    () =>
      switching || bindingNeedsSync
        ? null
        : resolveDesktopActiveRuntimeSession(snapshot),
    [snapshot, switching, bindingNeedsSync]
  )
  const inventoryNeedsSync =
    snapshot !== null &&
    (bindingNeedsSync ||
      runtimeInventoryNeedsSync(snapshot) ||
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
      const epoch = requestEpoch.current
      void Promise.all([
        readDesktopConnectionState(),
        readDesktopAttachmentStatus(),
      ])
        .then(([connection, progress]) => {
          if (closed || requestEpoch.current !== epoch) return
          setAttachment(progress)
          const current = snapshotRef.current
          if (!current || switchingPending.current) return
          if (
            current.connection.target_id !== connection.target_id ||
            current.connection.run_id !== connection.run_id
          ) {
            // Native connection polling does not carry the generation. Never
            // invent a runnable session from a new run and an old inventory.
            observedNativeBinding.current = {
              targetId: connection.target_id,
              runId: connection.run_id,
            }
            setBindingNeedsSync(true)
          }
          if (JSON.stringify(current.connection) === JSON.stringify(connection))
            return
          const next = { ...current, connection }
          snapshotRef.current = next
          setSnapshot(next)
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
      if (observedNativeBinding.current) {
        // Never launch another switch against a generation that is known to
        // be stale. First reconcile the atomic native target inventory.
        await refresh(false)
        const current = snapshotRef.current
        return (
          !observedNativeBinding.current &&
          resolveDesktopActiveRuntimeSession(current)?.targetId === targetId
        )
      }
      if (switchingPending.current) {
        if (
          !switchTimedOutRef.current ||
          switchLease.current?.targetId !== targetId
        )
          return false
        await reconcileSwitch()
        if (!switchingPending.current) {
          // The previous activation was confirmed through native inventory.
          return (
            resolveDesktopActiveRuntimeSession(
              await client.targets().catch(() => null)
            )?.targetId === targetId
          )
        }
      }
      if (
        !switchingPending.current &&
        snapshot.active_target_id === targetId &&
        resolveDesktopActiveRuntimeSession(snapshot)?.targetId === targetId
      )
        return true
      const lease = beginSwitch(targetId, switchingPending.current)
      if (lease === null) return false
      setError("")
      let nativeConfirmed = false
      try {
        const result = await client.activateTarget(targetId)
        if (switchLease.current?.epoch !== lease) return false
        nativeConfirmed = true
        if (!runtimeSwitchResultMatchesTarget(result, targetId)) {
          throw new Error(
            "Native activation returned a different runtime target"
          )
        }
        const next = await client.targets()
        if (switchLease.current?.epoch !== lease) return false
        if (
          !runtimeSwitchInventoryMatchesResult(result, next, targetId) ||
          !publishSnapshot(next, lease)
        ) {
          switchTimedOutRef.current = true
          setSwitchTimedOut(true)
          setError("Runtime activation needs native target reconciliation.")
          return false
        }
        setError("")
        endSwitch(lease)
        return true
      } catch (value) {
        if (switchLease.current?.epoch !== lease) return false
        const message = errorText(value)
        if (
          nativeConfirmed ||
          message.includes("attachment is already in progress")
        ) {
          switchTimedOutRef.current = true
          setSwitchTimedOut(true)
        }
        setError(message)
        return false
      } finally {
        if (switchLease.current?.epoch === lease && !switchTimedOutRef.current)
          endSwitch(lease)
      }
    },
    [
      client,
      snapshot,
      beginSwitch,
      endSwitch,
      publishSnapshot,
      reconcileSwitch,
      refresh,
    ]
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

/** Never combine two separate native snapshots into an invented session. */
export function runtimeSwitchResultMatchesTarget(
  result: RuntimeSwitchResult,
  targetId: string
): boolean {
  return (
    result.target.target_id === targetId &&
    result.connection.target_id === targetId &&
    (result.connection.phase === "connected" ||
      result.connection.phase === "degraded") &&
    !!result.connection.run_id &&
    Number.isSafeInteger(result.switch_generation) &&
    result.switch_generation >= 0
  )
}

export function runtimeSwitchInventoryMatchesResult(
  result: RuntimeSwitchResult,
  inventory: RuntimeTargetsSnapshot,
  targetId: string
): boolean {
  if (
    !runtimeSwitchResultMatchesTarget(result, targetId) ||
    inventory.switch_generation < result.switch_generation ||
    !Number.isSafeInteger(inventory.switch_generation)
  )
    return false
  const bound = resolveDesktopActiveRuntimeSession(inventory)
  return (
    bound?.targetId === targetId &&
    (inventory.switch_generation !== result.switch_generation ||
      bound.runId === result.connection.run_id)
  )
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
  const activeTarget = snapshot.targets.find(
    (target) => target.target_id === snapshot.active_target_id
  )
  // A component (for example OpenAI Tunnel) becoming temporarily not-ready
  // must not demote an otherwise healthy Desktop control/stream connection.
  // Native protocol degradation and target ownership/diagnostic failures are
  // still represented as actual runtime degradation.
  if (
    snapshot.connection.phase === "degraded" ||
    activeTarget?.ownership_conflict ||
    activeTarget?.diagnostics?.some((diagnostic) => Boolean(diagnostic.code))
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
