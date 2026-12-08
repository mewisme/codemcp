import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview } from "@/lib/runtime-domain"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import {
  componentRestartAllowed,
  componentRestartRequest,
  goRunGeneration,
  newComponentActionKey,
  restartOperationReceipt,
  type RestartReceiptStep,
  restartTerminalOutcome,
} from "@/operator/runtime-components-model"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"
import type {
  RuntimeStatusSnapshot,
  RuntimeStatusStore,
} from "@/runtime/status-store"
import {
  type StatusSyncResponse,
  validateStatusSyncResponse,
} from "@/runtime/status-sync"

const absentStatus: RuntimeStatusSnapshot = {
  source: "go-status-sync",
  targetId: "",
  switchGeneration: 0,
  phase: "idle",
  runId: "",
  revision: 0,
  cursor: "",
  targets: {},
  error: "",
  sequence: 0,
}
const noStatusSubscribe = () => () => {}
const noStatusSnapshot = () => absentStatus

export type TunnelReconnectStage =
  | "requesting"
  | "restarting"
  | "started"
  | "verifying"
  | "connected"
  | "failed"
  | "timed_out"

export interface TunnelReconnectEvent {
  stage: TunnelReconnectStage
  at: string
  message: string
}

export interface TunnelReconnectModel {
  status: StatusOverview | null
  stage: TunnelReconnectStage | null
  events: TunnelReconnectEvent[]
  error: string
  available: boolean
  busy: boolean
  reconnect: (confirmed: boolean) => Promise<void>
}

const STATUS_POLL_MS = 2_500
const RECONNECT_FAST_POLL_MS = 500
const RECONNECT_SLOW_POLL_MS = 1_500
const RECONNECT_FAST_WINDOW_MS = 10_000
const VERIFY_TIMEOUT_MS = 90_000
const ACK_TIMEOUT_MS = 35_000

export function tunnelStatusPollDelay(
  stage: TunnelReconnectStage | null,
  startedAt: number,
  now = Date.now()
): number {
  if (
    stage !== "requesting" &&
    stage !== "restarting" &&
    stage !== "started" &&
    stage !== "verifying"
  )
    return STATUS_POLL_MS
  return startedAt > 0 && now - startedAt < RECONNECT_FAST_WINDOW_MS
    ? RECONNECT_FAST_POLL_MS
    : RECONNECT_SLOW_POLL_MS
}

function isUncertainTransportFailure(reason: string) {
  return /timeout|timed out|deadline|transport|connection closed|disconnected|session lost|network/i.test(
    reason
  )
}

/** The backend acknowledges a new generation, not a successful OpenAI poll. */
export function useDesktopTunnelReconnect(
  client: RuntimeClient,
  binding: DesktopRuntimeBinding | null,
  invokeRestart: typeof invokeDesktopRuntimeOperation = invokeDesktopRuntimeOperation,
  statusStore: RuntimeStatusStore | null = null
): TunnelReconnectModel {
  const canonical = useSyncExternalStore(
    statusStore?.subscribe ?? noStatusSubscribe,
    statusStore?.getSnapshot ?? noStatusSnapshot
  )
  const canonicalRef = useRef(canonical)
  useEffect(() => {
    canonicalRef.current = canonical
  }, [canonical])
  const [legacyStatus, setStatus] = useState<StatusOverview | null>(null)
  const [stage, setStage] = useState<TunnelReconnectStage | null>(null)
  const [events, setEvents] = useState<TunnelReconnectEvent[]>([])
  const [error, setError] = useState("")
  const [awaitingAck, setAwaitingAck] = useState(false)
  const stageRef = useRef<TunnelReconnectStage | null>(null)
  const leaseRef = useRef(0)
  const pollSequence = useRef(0)
  const pendingCheck = useRef<Promise<void> | null>(null)
  const inFlight = useRef(false)
  const verifyingSince = useRef(0)
  const requestingSince = useRef(0)
  const previousSuccessfulPoll = useRef("")
  const previousStatusRevision = useRef(0)
  const acknowledged = useRef(false)
  const operation = useRef<{
    id: string
    step: RestartReceiptStep
    runGeneration: number
    revision: number
    generation: number
  } | null>(null)
  const targetId = binding?.targetId ?? ""
  const generation = binding?.generation
  const runId = binding?.runId ?? ""
  const available = Boolean(targetId && generation !== undefined && runId)
  const status = useMemo(() => {
    if (!statusStore) return legacyStatus
    const current = canonical.targets["service:tunnel"]
    if (canonical.phase !== "ready" || canonical.runId !== runId || !current)
      return null
    return {
      runtime_running: true,
      tunnel_enabled: current.enabled === true,
      tunnel_configured: current.configured === true,
      tunnel_running: current.phase === "running" || current.phase === "ready",
      tunnel_ready:
        current.ready &&
        current.phase === "ready" &&
        current.health === "healthy" &&
        !current.stale,
      tunnel_restarting:
        current.phase === "starting" || current.phase === "stopping",
      tunnel_poll_failures: current.details?.poll_failures ?? 0,
      tunnel_poll_last_success: current.observed_at,
    } as StatusOverview
  }, [statusStore, legacyStatus, canonical, runId])

  const transition = useCallback(
    (next: TunnelReconnectStage, message: string) => {
      if (stageRef.current === next) return
      stageRef.current = next
      setStage(next)
      setEvents((previous) => [
        ...previous,
        { stage: next, at: new Date().toISOString(), message },
      ])
    },
    []
  )

  const expire = useCallback(() => {
    if (
      stageRef.current === "verifying" &&
      verifyingSince.current > 0 &&
      Date.now() - verifyingSince.current >= VERIFY_TIMEOUT_MS
    ) {
      inFlight.current = false
      transition(
        "timed_out",
        "No new successful OpenAI poll was verified within 90 seconds; SDK retries may continue."
      )
    } else if (
      (stageRef.current === "requesting" ||
        stageRef.current === "restarting") &&
      !acknowledged.current &&
      requestingSince.current > 0 &&
      Date.now() - requestingSince.current >= ACK_TIMEOUT_MS
    ) {
      transition(
        "timed_out",
        "Restart acknowledgment has not arrived. The outcome is uncertain."
      )
    }
  }, [transition])

  const hasFreshPoll = useCallback(
    (next: StatusOverview) => {
      if (statusStore) {
        const target = canonicalRef.current.targets["service:tunnel"]
        return Boolean(
          target && target.revision > previousStatusRevision.current
        )
      }
      const last = next.tunnel_poll_last_success
      if (!last) return false
      const baseline = previousSuccessfulPoll.current
      return !baseline || Date.parse(last) > Date.parse(baseline)
    },
    [statusStore]
  )

  useEffect(() => {
    if (!statusStore) return
    const current = canonical.targets["service:tunnel"]
    if (
      canonical.phase !== "ready" ||
      canonical.runId !== runId ||
      !current ||
      !status
    )
      return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      const running = status.tunnel_running
      const restarting =
        current.phase === "starting" || current.phase === "stopping"
      const ready = status.tunnel_ready
      const operationState = operation.current
      const outcome = operationState
        ? restartTerminalOutcome(canonical, {
            targetId: canonical.targetId,
            componentId: "service:tunnel",
            runId,
            switchGeneration: generation ?? 0,
            revision: operationState.revision,
            componentGeneration: operationState.generation,
            operationId: operationState.id,
            runGeneration: operationState.runGeneration,
            receiptStep:
              operationState.step === "failed" ||
              operationState.step === "cancelled"
                ? operationState.step
                : null,
          })
        : null
      if (
        stageRef.current === "requesting" ||
        stageRef.current === "restarting"
      ) {
        if (restarting || !running)
          transition(
            "restarting",
            "Previous tunnel connection is being replaced."
          )
      }
      // Only THIS operation's terminal result plus fresh owner readiness is
      // success; an unrelated newer healthy revision is not.
      if (
        stageRef.current === "verifying" &&
        acknowledged.current &&
        hasFreshPoll(status)
      ) {
        if (outcome === "ready" && ready) {
          inFlight.current = false
          setError("")
          transition(
            "connected",
            "This operation reached ready and the tunnel owner is healthy."
          )
        } else if (outcome === "failed" || outcome === "cancelled") {
          inFlight.current = false
          setError(`The Go tunnel restart operation ${outcome}.`)
          transition("failed", "New tunnel generation did not become healthy.")
        }
      }
      if (
        stageRef.current === "timed_out" &&
        acknowledged.current &&
        outcome === "ready" &&
        ready &&
        hasFreshPoll(status)
      )
        transition(
          "connected",
          "This operation reached ready after the verification window."
        )
    })
    return () => {
      cancelled = true
    }
  }, [
    statusStore,
    canonical,
    runId,
    generation,
    transition,
    hasFreshPoll,
    status,
  ])

  const check = useCallback(
    (lease: number): Promise<void> => {
      if (statusStore) return Promise.resolve()
      if (!available || lease !== leaseRef.current) return Promise.resolve()
      // Keep one status request in flight per bound runtime. A slow request
      // must not cause newer polls to invalidate its only valid response.
      if (pendingCheck.current) return pendingCheck.current
      const request = (async () => {
        if (lease === leaseRef.current) expire()
        const sequence = ++pollSequence.current
        try {
          const next = await client.status()
          if (lease !== leaseRef.current || sequence !== pollSequence.current)
            return
          setStatus(next)
          if (
            stageRef.current === "verifying" ||
            stageRef.current === "connected"
          ) {
            setError("")
          }
          if (
            stageRef.current === "requesting" ||
            stageRef.current === "restarting"
          ) {
            if (next.tunnel_restarting || !next.tunnel_running) {
              transition(
                "restarting",
                "Previous tunnel connection is being replaced."
              )
            }
          }
          if (stageRef.current === "verifying") {
            if (
              next.tunnel_ready &&
              next.tunnel_running &&
              !next.tunnel_restarting &&
              acknowledged.current &&
              operation.current?.step === "ready" &&
              hasFreshPoll(next)
            ) {
              inFlight.current = false
              transition("connected", "OpenAI control-plane polling is ready.")
            } else if (
              !next.tunnel_running &&
              !next.tunnel_restarting &&
              next.tunnel_last_error
            ) {
              inFlight.current = false
              setError(next.tunnel_last_error)
              transition(
                "failed",
                "New tunnel connection terminated before becoming ready."
              )
            }
          }
          if (
            stageRef.current === "timed_out" &&
            acknowledged.current &&
            operation.current?.step === "ready" &&
            hasFreshPoll(next) &&
            next.tunnel_ready &&
            next.tunnel_running &&
            !next.tunnel_restarting
          ) {
            transition(
              "connected",
              "Polling recovered after the verification window."
            )
          }
        } catch (reason) {
          if (lease !== leaseRef.current || sequence !== pollSequence.current)
            return
          setError(reason instanceof Error ? reason.message : String(reason))
          expire()
        }
      })()
      pendingCheck.current = request
      void request.finally(() => {
        if (pendingCheck.current === request) pendingCheck.current = null
      })
      return request
    },
    [available, client, transition, expire, hasFreshPoll, statusStore]
  )

  useEffect(() => {
    const leaseGuard = leaseRef
    const lease = ++leaseGuard.current
    ++pollSequence.current
    pendingCheck.current = null
    inFlight.current = false
    stageRef.current = null
    verifyingSince.current = 0
    requestingSince.current = 0
    previousSuccessfulPoll.current = ""
    previousStatusRevision.current = 0
    acknowledged.current = false
    operation.current = null
    // Reset the presentation on the next microtask, keeping effect setup
    // synchronous and fencing stale target callbacks before they can publish.
    queueMicrotask(() => {
      if (lease !== leaseGuard.current) return
      setStatus(null)
      setStage(null)
      setEvents([])
      setError("")
      setAwaitingAck(false)
    })
    if (!available) return
    if (!statusStore) void check(lease)
    return () => {
      ++leaseGuard.current
      pendingCheck.current = null
    }
  }, [available, targetId, generation, runId, check, statusStore])

  // A temporary faster cadence is enough until the shared revisioned status
  // hub lands; never poll at reconnect speed while idle or after completion.
  useEffect(() => {
    if (!available || statusStore) return
    const lease = leaseRef.current
    let cancelled = false
    let timer: number
    const tick = async () => {
      await check(lease)
      if (cancelled || lease !== leaseRef.current) return
      timer = window.setTimeout(
        () => void tick(),
        tunnelStatusPollDelay(stageRef.current, requestingSince.current)
      )
    }
    timer = window.setTimeout(
      () => void tick(),
      tunnelStatusPollDelay(stageRef.current, requestingSince.current)
    )
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [available, targetId, generation, runId, stage, check, statusStore])

  // UI deadlines remain authoritative even if a status request is still
  // awaiting a native reply. This timer performs no network operations.
  useEffect(() => {
    if (
      !available ||
      (stage !== "requesting" &&
        stage !== "restarting" &&
        stage !== "started" &&
        stage !== "verifying")
    )
      return
    const timer = window.setInterval(expire, 1_000)
    return () => window.clearInterval(timer)
  }, [available, stage, expire])

  const preflightSnapshot = useCallback(
    async (bound: {
      targetId: string
      generation: number
      runId: string
    }): Promise<RuntimeStatusSnapshot> => {
      if (statusStore) {
        const current = canonicalRef.current
        if (
          current.phase !== "ready" ||
          current.targetId !== bound.targetId ||
          current.switchGeneration !== bound.generation ||
          current.runId !== bound.runId
        )
          throw new Error(
            "Canonical runtime status does not match the bound session."
          )
        return current
      }
      // One bound read through the existing gateway; no polling loop.
      const response = validateStatusSyncResponse(
        await invokeRestart<StatusSyncResponse>(
          "runtime.status.sync",
          { targets: ["runtime", "service:tunnel"] },
          false,
          bound.targetId,
          bound.generation,
          bound.runId
        ),
        bound.runId
      )
      if (
        response.mode !== "full" ||
        response.resync_required ||
        response.targets.length !== 2
      )
        throw new Error(
          "Go status preflight is stale. Review the current status."
        )
      return {
        ...absentStatus,
        phase: "ready",
        targetId: bound.targetId,
        switchGeneration: bound.generation,
        runId: bound.runId,
        revision: response.revision,
        cursor: response.cursor,
        targets: Object.fromEntries(
          response.targets.map((item) => [item.id, item])
        ),
      }
    },
    [statusStore, invokeRestart]
  )

  const reconnect = useCallback(
    async (confirmed: boolean) => {
      if (!confirmed)
        throw new Error(
          "Reconnecting the OpenAI Tunnel requires explicit confirmation."
        )
      if (
        !available ||
        generation === undefined ||
        inFlight.current ||
        !status?.tunnel_enabled ||
        !status.tunnel_configured
      )
        return
      const lease = leaseRef.current
      // The exact binding is captured once; a later target/run/switch change
      // invalidates this attempt through the lease and the native fences.
      const bound = { targetId, generation, runId }
      inFlight.current = true
      setAwaitingAck(true)
      verifyingSince.current = 0
      requestingSince.current = Date.now()
      previousSuccessfulPoll.current = status.tunnel_poll_last_success ?? ""
      previousStatusRevision.current =
        canonical.targets["service:tunnel"]?.revision ?? 0
      acknowledged.current = false
      operation.current = null
      setError("")
      setEvents([])
      stageRef.current = null
      transition("requesting", "Requesting an isolated OpenAI tunnel restart.")
      let requestSent = false
      try {
        const snapshot = await preflightSnapshot(bound)
        if (lease !== leaseRef.current) return
        const tunnel = snapshot.targets["service:tunnel"]
        const goRun = goRunGeneration(snapshot)
        if (
          !tunnel ||
          goRun === null ||
          !componentRestartAllowed(snapshot, tunnel)
        )
          throw new Error(
            "OpenAI Tunnel restart is not currently allowed by the Go runtime. Review the current status."
          )
        previousStatusRevision.current = tunnel.revision
        const request = componentRestartRequest(
          snapshot,
          tunnel,
          newComponentActionKey()
        )
        requestSent = true
        const response = await invokeRestart<unknown>(
          "runtime.service.restart",
          request,
          true,
          bound.targetId,
          bound.generation,
          bound.runId
        )
        if (lease !== leaseRef.current) return
        setAwaitingAck(false)
        const receipt = restartOperationReceipt(response, {
          runId: bound.runId,
          runGeneration: goRun,
          targetId: "service:tunnel",
          targetGeneration: tunnel.generation,
        })
        acknowledged.current = true
        operation.current = {
          id: receipt.id,
          step: receipt.step,
          runGeneration: receipt.runGeneration,
          revision: tunnel.revision,
          generation: tunnel.generation,
        }
        if (receipt.step === "failed" || receipt.step === "cancelled") {
          inFlight.current = false
          setError(`The Go tunnel restart operation ${receipt.step}.`)
          transition(
            "failed",
            "Go reported the tunnel restart as unsuccessful."
          )
          return
        }
        transition(
          "started",
          "Go accepted the isolated tunnel restart operation without restarting CodeMCP."
        )
        verifyingSince.current = Date.now()
        transition(
          "verifying",
          "Waiting for this operation's terminal result and owner readiness."
        )
        await check(lease)
      } catch (reason) {
        if (lease !== leaseRef.current) return
        inFlight.current = false
        setAwaitingAck(false)
        const detail = reason instanceof Error ? reason.message : String(reason)
        setError(detail)
        // After the request left the shell the tunnel may already be
        // disrupted: report it as unverified, never as a clean failure.
        if (requestSent || isUncertainTransportFailure(detail)) {
          verifyingSince.current = Date.now()
          transition(
            "timed_out",
            "No matching operation receipt was verified; the backend may still be reconnecting."
          )
        } else {
          transition("failed", "Tunnel restart request failed.")
        }
      }
    },
    [
      available,
      status,
      targetId,
      generation,
      runId,
      invokeRestart,
      transition,
      check,
      canonical,
      preflightSnapshot,
    ]
  )

  return {
    status,
    stage,
    events,
    error,
    available,
    busy:
      stage === "requesting" ||
      stage === "restarting" ||
      stage === "started" ||
      stage === "verifying" ||
      (stage === "timed_out" && awaitingAck),
    reconnect,
  }
}
