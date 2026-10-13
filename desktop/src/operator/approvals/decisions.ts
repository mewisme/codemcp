import type { Dispatch, RefObject, SetStateAction } from "react"
import { useRef, useState } from "react"
import { toast } from "sonner"

import type { ApprovalRequest } from "@/lib/api-types"

import { resolveOperatorRequest, revokeOperatorGrant } from "../client"
import type { Confirmation, Decision } from "./confirmation"
import type { DesktopApprovalsPageProps } from "./index"

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function useApprovalDecisions({
  props,
  active,
  scoped,
  grants,
  epoch,
  setError,
  setRevision,
}: {
  props: DesktopApprovalsPageProps
  active: boolean
  scoped: readonly ApprovalRequest[]
  grants: readonly ApprovalRequest[]
  epoch: RefObject<number>
  setError: Dispatch<SetStateAction<string>>
  setRevision: Dispatch<SetStateAction<number>>
}) {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [reason, setReason] = useState("")
  const binding = JSON.stringify([
    props.targetId,
    props.generation,
    props.runId,
    props.switchGeneration,
  ])
  const [pendingBinding, setPendingBinding] = useState<string | null>(null)
  const pending = pendingBinding === binding
  const inFlight = useRef<string | null>(null)
  const valid =
    confirmation?.generation === props.switchGeneration &&
    confirmation?.targetId === props.targetId &&
    confirmation?.runtimeGeneration === props.generation &&
    confirmation?.runId === props.runId
  const selectedRequest = [...scoped, ...grants].find(
    (item) => item.id === confirmation?.id
  )

  async function execute() {
    const selected = confirmation
    if (!selected || !valid || inFlight.current === binding) return
    const request = [...scoped, ...grants].find(
      (item) => item.id === selected.id
    )
    if (
      !request ||
      (selected.action !== "revoke" && request.status !== "pending")
    ) {
      setConfirmation(null)
      return
    }
    if (selected.action === "revoke" && !request.runtime_session_grant) {
      setConfirmation(null)
      return
    }
    inFlight.current = binding
    setPendingBinding(binding)
    setError("")
    const current = epoch.current
    try {
      if (selected.action === "revoke") {
        if (props.onRevoke) await props.onRevoke(request)
        else if (props.targetId && active)
          await revokeOperatorGrant(
            props.targetId,
            request.id,
            request.workspace_id,
            { generation: props.generation, runId: props.runId }
          )
        else throw new Error("Runtime is not connected")
      } else {
        if (props.onResolve) await props.onResolve(request, selected.action)
        else if (props.targetId && active)
          await resolveOperatorRequest(
            props.targetId,
            request.id,
            selected.action,
            reason,
            { generation: props.generation, runId: props.runId }
          )
        else throw new Error("Runtime is not connected")
      }
      if (epoch.current !== current) return
      setConfirmation(null)
      setReason("")
      setRevision((value) => value + 1)
      toast.success(
        selected.action === "revoke"
          ? "Grant revoked"
          : selected.action === "approve"
            ? "Request approved"
            : "Request denied"
      )
    } catch (cause) {
      if (epoch.current === current) toast.error(errorText(cause))
    } finally {
      if (inFlight.current === binding) inFlight.current = null
      if (epoch.current === current) setPendingBinding(null)
    }
  }

  function ask(request: ApprovalRequest, action: Decision) {
    setReason("")
    setConfirmation({
      id: request.id,
      action,
      generation: props.switchGeneration,
      targetId: props.targetId,
      runtimeGeneration: props.generation,
      runId: props.runId,
    })
  }

  return {
    confirmation,
    setConfirmation,
    reason,
    setReason,
    pending,
    valid,
    selectedRequest,
    ask,
    execute,
  }
}
