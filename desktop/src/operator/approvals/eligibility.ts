import type { ApprovalRequest } from "@/lib/api-types"

export function approvalPendingLive(
  request: ApprovalRequest,
  now = Date.now()
) {
  if (request.status !== "pending") return false
  if (!request.expires_at || request.expires_at.startsWith("0001-01-01"))
    return true
  const deadline = Date.parse(request.expires_at)
  return Number.isFinite(deadline) && deadline > now
}

export function approvalGrantLive(request: ApprovalRequest, now = Date.now()) {
  if (!request.runtime_session_grant) return false
  if (
    !request.grant_expires_at ||
    request.grant_expires_at.startsWith("0001-01-01")
  )
    return true
  const deadline = Date.parse(request.grant_expires_at)
  return Number.isFinite(deadline) && deadline > now
}

export function approvalCanRequestSimilarGrant(request: ApprovalRequest) {
  return (
    approvalPendingLive(request) &&
    (request.target_tool === "run_command" ||
      request.target_tool === "start_process") &&
    Boolean(request.command?.trim())
  )
}
