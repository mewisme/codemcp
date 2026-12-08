import type { Dispatch, RefObject, SetStateAction } from "react"
import { useState } from "react"
import { toast } from "sonner"

import { toastRuntimeError } from "@/lib/runtime-error"

import {
  cancelOperatorAgent,
  type OperatorAgent,
  sendOperatorAgent,
} from "../client"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

// Dispatches only canonical Go-managed-agent actions through the bound client.
// No retries, watchdog or parallel AgentManager state.
export function useAgentActions({
  targetId,
  generation,
  runId,
  active,
  selected,
  setSelected,
  details,
  setDetails,
  detailsBusy,
  detailsError,
  message,
  setMessage,
  epoch,
  setRefreshCount,
}: {
  targetId?: string
  generation?: number
  runId?: string
  active: boolean
  selected: OperatorAgent | null
  setSelected: Dispatch<SetStateAction<OperatorAgent | null>>
  details: Record<string, unknown> | null
  setDetails: Dispatch<SetStateAction<Record<string, unknown> | null>>
  detailsBusy: boolean
  detailsError: string
  message: string
  setMessage: Dispatch<SetStateAction<string>>
  epoch: RefObject<number>
  setRefreshCount: Dispatch<SetStateAction<number>>
}) {
  const binding = `${targetId ?? ""}:${generation ?? ""}:${runId ?? ""}:${active}`
  const [pendingSendBinding, setPendingSendBinding] = useState("")
  const sending = pendingSendBinding === binding
  const [pendingCancel, setPendingCancel] = useState<{
    agent: OperatorAgent
    binding: string
  } | null>(null)
  const cancelTarget =
    pendingCancel?.binding === binding ? pendingCancel.agent : null
  const setCancelTarget = (agent: OperatorAgent | null) =>
    setPendingCancel(agent ? { agent, binding } : null)
  async function send() {
    if (
      !targetId ||
      !selected ||
      !active ||
      !details ||
      detailsBusy ||
      detailsError ||
      String(details?.state ?? selected.state) !== "idle" ||
      !message.trim() ||
      sending
    )
      return
    setPendingSendBinding(binding)
    const current = epoch.current
    try {
      await sendOperatorAgent(targetId, selected.id, message, {
        generation,
        runId,
      })
      if (epoch.current !== current) return
      setMessage("")
      setDetails(null)
      setSelected(null)
      setRefreshCount((value) => value + 1)
      toast.success("Follow-up sent to agent")
    } catch (cause) {
      if (epoch.current === current) toastRuntimeError(errorText(cause))
    } finally {
      if (epoch.current === current) setPendingSendBinding("")
    }
  }

  async function cancelAgent() {
    const agent = cancelTarget
    setCancelTarget(null)
    if (!targetId || !agent || !active) return
    const current = epoch.current
    try {
      await cancelOperatorAgent(targetId, agent.id, { generation, runId })
      if (epoch.current === current) {
        setRefreshCount((value) => value + 1)
        toast.success("Agent cancellation requested")
      }
    } catch (cause) {
      if (epoch.current === current) toastRuntimeError(errorText(cause))
    }
  }

  return { sending, cancelTarget, setCancelTarget, send, cancelAgent }
}
