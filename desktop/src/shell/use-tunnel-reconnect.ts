import { useCallback, useEffect, useRef, useState } from "react"

import type { RuntimeClient } from "@/lib/runtime-client"
import type { StatusOverview } from "@/lib/runtime-domain"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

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
  reconnect: () => Promise<void>
}

const STATUS_POLL_MS = 2_500
const VERIFY_TIMEOUT_MS = 90_000
const ACK_TIMEOUT_MS = 35_000

function isUncertainTransportFailure(reason: string) {
  return /timeout|timed out|deadline|transport|connection closed|disconnected|session lost|network/i.test(
    reason
  )
}

/** The backend acknowledges a new generation, not a successful OpenAI poll. */
export function useDesktopTunnelReconnect(
  client: RuntimeClient,
  binding: DesktopRuntimeBinding | null,
  invokeRestart: typeof invokeDesktopRuntimeOperation = invokeDesktopRuntimeOperation
): TunnelReconnectModel {
  const [status, setStatus] = useState<StatusOverview | null>(null)
  const [stage, setStage] = useState<TunnelReconnectStage | null>(null)
  const [events, setEvents] = useState<TunnelReconnectEvent[]>([])
  const [error, setError] = useState("")
  const [awaitingAck, setAwaitingAck] = useState(false)
  const stageRef = useRef<TunnelReconnectStage | null>(null)
  const leaseRef = useRef(0)
  const pollSequence = useRef(0)
  const inFlight = useRef(false)
  const verifyingSince = useRef(0)
  const requestingSince = useRef(0)
  const previousSuccessfulPoll = useRef("")
  const acknowledged = useRef(false)
  const targetId = binding?.targetId ?? ""
  const generation = binding?.generation
  const runId = binding?.runId ?? ""
  const available = Boolean(targetId && generation !== undefined && runId)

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

  const hasFreshPoll = useCallback((next: StatusOverview) => {
    const last = next.tunnel_poll_last_success
    if (!last) return false
    const baseline = previousSuccessfulPoll.current
    return !baseline || Date.parse(last) > Date.parse(baseline)
  }, [])

  const check = useCallback(
    async (lease: number) => {
      if (!available) return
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
    },
    [available, client, transition, expire, hasFreshPoll]
  )

  useEffect(() => {
    const leaseGuard = leaseRef
    const lease = ++leaseGuard.current
    ++pollSequence.current
    inFlight.current = false
    stageRef.current = null
    verifyingSince.current = 0
    requestingSince.current = 0
    previousSuccessfulPoll.current = ""
    acknowledged.current = false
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
    void check(lease)
    const interval = window.setInterval(() => void check(lease), STATUS_POLL_MS)
    return () => {
      ++leaseGuard.current
      window.clearInterval(interval)
    }
  }, [available, targetId, generation, runId, check])

  const reconnect = useCallback(async () => {
    if (
      !available ||
      inFlight.current ||
      !status?.tunnel_enabled ||
      !status.tunnel_configured
    )
      return
    const lease = leaseRef.current
    inFlight.current = true
    setAwaitingAck(true)
    verifyingSince.current = 0
    requestingSince.current = Date.now()
    previousSuccessfulPoll.current = status.tunnel_poll_last_success ?? ""
    acknowledged.current = false
    setError("")
    setEvents([])
    stageRef.current = null
    transition("requesting", "Requesting an isolated OpenAI tunnel restart.")
    try {
      const result = await invokeRestart<{
        ok: boolean
        name: string
        pid: number
      }>(
        "runtime.service.restart",
        { Name: "tunnel" },
        false,
        targetId,
        generation,
        runId
      )
      if (lease !== leaseRef.current) return
      setAwaitingAck(false)
      if (!result.ok || result.name !== "tunnel") {
        throw new Error("Tunnel restart was not acknowledged.")
      }
      acknowledged.current = true
      transition(
        "started",
        "New tunnel generation started without restarting CodeMCP."
      )
      verifyingSince.current = Date.now()
      transition("verifying", "Waiting for a successful control-plane poll.")
      await check(lease)
    } catch (reason) {
      if (lease !== leaseRef.current) return
      inFlight.current = false
      setAwaitingAck(false)
      const detail = reason instanceof Error ? reason.message : String(reason)
      setError(detail)
      if (isUncertainTransportFailure(detail)) {
        verifyingSince.current = Date.now()
        transition(
          "timed_out",
          "No restart acknowledgment received; the backend may still be reconnecting."
        )
      } else {
        transition("failed", "Tunnel restart request failed.")
      }
    }
  }, [
    available,
    status,
    targetId,
    generation,
    runId,
    invokeRestart,
    transition,
    check,
  ])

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
