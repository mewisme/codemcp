import type { Dispatch, RefObject, SetStateAction } from "react"
import { useEffect, useRef, useState } from "react"

import type { ApprovalRequest } from "@/lib/api-types"

import { viewOperatorRequest } from "../client"
import type { DesktopApprovalsPageProps } from "./index"

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

// One inspector tied to the active target/generation/run; older reads never
// become actionable or visible after the runtime identity changes.
export function useApprovalInspection({
  props,
  requests,
  epoch,
  active,
  setError,
}: {
  props: DesktopApprovalsPageProps
  requests: readonly ApprovalRequest[]
  epoch: RefObject<number>
  active: boolean
  setError: Dispatch<SetStateAction<string>>
}) {
  const binding = `${props.targetId ?? ""}:${props.generation ?? ""}:${props.runId ?? ""}:${props.switchGeneration}`
  const [entry, setEntry] = useState<{
    binding: string
    request: ApprovalRequest
  } | null>(null)
  const detail = entry?.binding === binding ? entry.request : null
  const lastFocusedRequest = useRef("")
  const [focusRetry, setFocusRetry] = useState(0)
  const focusRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const timer = focusRetryTimer
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  useEffect(() => {
    const focusKey = `${binding}:${props.focusId ?? ""}`
    if (!props.focusId || !active || lastFocusedRequest.current === focusKey)
      return
    const found = (props.requests ?? requests).find(
      (item) =>
        item.id === props.focusId &&
        (!props.workspaceId || item.workspace_id === props.workspaceId)
    )
    if (!found || !props.targetId) return
    lastFocusedRequest.current = focusKey
    const current = epoch.current
    void viewOperatorRequest(props.targetId, found.id, {
      generation: props.generation,
      runId: props.runId,
    })
      .then((value) => {
        if (epoch.current === current) setEntry({ binding, request: value })
      })
      .catch((cause) => {
        if (
          epoch.current !== current ||
          lastFocusedRequest.current !== focusKey
        )
          return
        setError(errorText(cause))
        // A failed detail lookup must not permanently consume the deep link.
        // Retry with the same runtime binding while its request is pending.
        lastFocusedRequest.current = ""
        if (focusRetryTimer.current) clearTimeout(focusRetryTimer.current)
        focusRetryTimer.current = setTimeout(
          () => setFocusRetry((attempt) => attempt + 1),
          2000
        )
      })
    // Follows the canonical request list, never initiates approval or denial.
  }, [
    props.focusId,
    props.requests,
    props.workspaceId,
    props.targetId,
    props.generation,
    props.runId,
    requests,
    active,
    binding,
    epoch,
    focusRetry,
    setError,
  ])

  async function review(request: ApprovalRequest) {
    if (props.onReview) {
      props.onReview(request)
      return
    }
    if (!props.targetId || !active) return
    const current = epoch.current
    try {
      const details = await viewOperatorRequest(props.targetId, request.id, {
        generation: props.generation,
        runId: props.runId,
      })
      if (epoch.current === current) setEntry({ binding, request: details })
    } catch (cause) {
      if (epoch.current === current) setError(errorText(cause))
    }
  }

  return { detail, closeDetail: () => setEntry(null), review }
}
