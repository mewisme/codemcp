import type { Dispatch, RefObject, SetStateAction } from "react"
import { useRef, useState } from "react"
import { toast } from "sonner"

import type { ApprovalRequest } from "@/lib/api-types"
import { toastRuntimeError } from "@/lib/runtime-error"

import {
  resolveOperatorRequest,
  revokeOperatorGrant,
  viewOperatorRequest,
} from "../client"
import type { Confirmation, Decision } from "./confirmation"
import {
  approvalCanRequestSimilarGrant,
  approvalGrantLive,
  approvalPendingLive,
} from "./eligibility"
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
  const [allowSimilar, setAllowSimilar] = useState(false)
  const binding = JSON.stringify([
    props.targetId,
    props.generation,
    props.runId,
    props.switchGeneration,
    props.workspaceId,
  ])
  const [pendingBinding, setPendingBinding] = useState<string | null>(null)
  const pending = pendingBinding === binding
  const inFlight = useRef<string | null>(null)
  const valid =
    confirmation?.generation === props.switchGeneration &&
    confirmation?.targetId === props.targetId &&
    confirmation?.runtimeGeneration === props.generation &&
    confirmation?.runId === props.runId &&
    confirmation?.workspaceId === props.workspaceId &&
    ((confirmation?.action === "revoke"
      ? Boolean(props.onRevoke)
      : Boolean(props.onResolve)) ||
      (Boolean(active && props.runId) &&
        Number.isSafeInteger(props.generation)))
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
      (selected.action !== "revoke" && !approvalPendingLive(request))
    ) {
      setConfirmation(null)
      return
    }
    if (selected.action === "revoke" && !approvalGrantLive(request)) {
      setConfirmation(null)
      return
    }
    if (
      allowSimilar &&
      (selected.action !== "approve" ||
        !approvalCanRequestSimilarGrant(request))
    ) {
      setConfirmation(null)
      return
    }
    inFlight.current = binding
    setPendingBinding(binding)
    setError("")
    const current = epoch.current
    try {
      if (
        props.targetId &&
        active &&
        !(selected.action === "revoke" ? props.onRevoke : props.onResolve)
      ) {
        const fresh = await viewOperatorRequest(props.targetId, request.id, {
          generation: props.generation,
          runId: props.runId,
        })
        if (epoch.current !== current) return
        if (
          fresh.id !== request.id ||
          fresh.workspace_id !== request.workspace_id ||
          fresh.target_tool !== request.target_tool ||
          (selected.action === "revoke"
            ? !approvalGrantLive(fresh)
            : !approvalPendingLive(fresh))
        ) {
          throw new Error(
            "Approval state changed. Refresh the Go request before deciding."
          )
        }
      }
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
            { generation: props.generation, runId: props.runId },
            allowSimilar
          )
        else throw new Error("Runtime is not connected")
      }
      if (epoch.current !== current) return
      setConfirmation(null)
      setReason("")
      setAllowSimilar(false)
      setRevision((value) => value + 1)
      toast.success(
        selected.action === "revoke"
          ? "Grant revoked"
          : selected.action === "approve"
            ? "Request approved"
            : "Request denied"
      )
    } catch (cause) {
      if (epoch.current === current) toastRuntimeError(errorText(cause))
    } finally {
      if (inFlight.current === binding) inFlight.current = null
      if (epoch.current === current) setPendingBinding(null)
    }
  }

  function ask(request: ApprovalRequest, action: Decision) {
    setReason("")
    setAllowSimilar(false)
    setConfirmation({
      id: request.id,
      action,
      generation: props.switchGeneration,
      targetId: props.targetId,
      runtimeGeneration: props.generation,
      runId: props.runId,
      workspaceId: props.workspaceId,
    })
  }

  return {
    confirmation,
    setConfirmation,
    reason,
    setReason,
    allowSimilar,
    setAllowSimilar,
    pending,
    valid,
    selectedRequest,
    ask,
    execute,
  }
}
