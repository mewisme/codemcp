import { useMemo } from "react"

import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"

import {
  DesktopApprovalAttention,
  type DesktopApprovalAttentionProps,
} from "./attention"

export function DesktopApprovalAttentionWithStatus(
  props: DesktopApprovalAttentionProps
) {
  const snapshot = useRuntimeStatusSnapshot()
  const statusSignal = useMemo(() => {
    if (snapshot.phase !== "ready") return snapshot.phase
    return Object.values(snapshot.targets)
      .filter((target) => target.kind === "approval")
      .map(
        (target) =>
          `${target.id}:${target.revision}:${target.phase}:${target.health}`
      )
      .sort()
      .join("|")
  }, [snapshot])

  return <DesktopApprovalAttention {...props} statusSignal={statusSignal} />
}
