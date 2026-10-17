import type { ApprovalRequest } from "@/lib/api-types"

import { useStatusToast } from "../../shell/use-status-toast"
import { ApprovalConfirmation } from "./confirmation"
import { useApprovalData } from "./data"
import { useApprovalDecisions } from "./decisions"
import { ApprovalGrants } from "./grants"
import { useApprovalInspection } from "./inspection-state"
import { ApprovalInspector } from "./inspector"
import { ApprovalQueue } from "./queue"

export interface DesktopApprovalsPageProps {
  requests?: readonly ApprovalRequest[]
  workspaceId?: string
  focusId?: string
  targetId?: string
  generation?: number
  runId?: string
  switchGeneration: number
  connected?: boolean
  loading?: boolean
  error?: string
  onReview?: (request: ApprovalRequest) => void
  onResolve?: (
    request: ApprovalRequest,
    decision: "approve" | "deny"
  ) => Promise<void>
  onRevoke?: (request: ApprovalRequest) => Promise<void>
}

export function DesktopApprovalsPage(props: DesktopApprovalsPageProps) {
  const {
    requests,
    grants,
    loading,
    error,
    setError,
    setRevision,
    epoch,
    active,
    scoped,
  } = useApprovalData(props)
  const { detail, closeDetail, review } = useApprovalInspection({
    props,
    requests,
    epoch,
    active,
    setError,
  })
  const {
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
  } = useApprovalDecisions({
    props,
    active,
    scoped,
    grants,
    epoch,
    setError,
    setRevision,
  })
  useStatusToast({
    id: "desktop-approvals-list-error",
    message: props.error || error,
  })

  const canModify = Boolean(active || props.onResolve || props.onRevoke)
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={
          detail
            ? "grid min-h-0 min-w-0 flex-1 items-stretch gap-4 @min-[56rem]/panes:grid-cols-[minmax(0,1fr)_minmax(22rem,0.9fr)]"
            : "flex min-h-0 min-w-0 flex-1 flex-col"
        }
      >
        <div
          className={
            detail
              ? "hidden min-h-0 min-w-0 flex-col gap-4 @min-[56rem]/panes:flex"
              : "flex min-h-0 min-w-0 flex-1 flex-col gap-4"
          }
        >
          <ApprovalQueue
            detail={detail}
            requests={scoped}
            loading={loading}
            externalLoading={props.loading}
            active={active}
            canModify={canModify}
            canReview={Boolean(active || props.onReview)}
            onRefresh={() => setRevision((value) => value + 1)}
            onReview={(request) => void review(request)}
            onDecision={(request, decision) => ask(request, decision)}
          />
          <ApprovalGrants
            grants={grants}
            active={active}
            onRevoke={(grant) => ask(grant, "revoke")}
          />
        </div>
        {detail ? (
          <ApprovalInspector
            key={`${props.targetId}:${props.generation}:${props.runId}:${detail.id}`}
            detail={detail}
            onClose={closeDetail}
            targetId={props.targetId}
            binding={{ generation: props.generation, runId: props.runId }}
            active={active}
          />
        ) : null}
      </div>
      <ApprovalConfirmation
        confirmation={confirmation}
        selectedRequest={selectedRequest}
        valid={valid}
        pending={pending}
        reason={reason}
        setReason={setReason}
        allowSimilar={allowSimilar}
        setAllowSimilar={setAllowSimilar}
        onCancel={() => setConfirmation(null)}
        onConfirm={() => void execute()}
      />
    </section>
  )
}
