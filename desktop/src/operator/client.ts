import type { ApprovalRequest } from "@/lib/api-types"
import type { DesktopAgentSnapshot } from "@/native"
import { invokeDesktopRuntimeOperation } from "@/native"

const MAX_OPERATOR_ROWS = 500
export type OperatorBinding = { generation?: number; runId?: string }

export type OperatorAgent = DesktopAgentSnapshot & {
  model?: string
  created_at?: string
  error?: string
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid canonical operator response")
  }
  return value as Record<string, unknown>
}

function list<T>(
  response: unknown,
  check: (value: Record<string, unknown>) => boolean
): T[] {
  if (!Array.isArray(response) || response.length > MAX_OPERATOR_ROWS) {
    throw new Error("Canonical operator result exceeds the list limit")
  }
  return response.map((value) => {
    const row = object(value)
    if (!check(row)) throw new Error("Invalid canonical operator row")
    return value as T
  })
}

export async function listOperatorAgents(
  targetId: string,
  workspaceId = "",
  binding?: OperatorBinding
) {
  const result = await invokeDesktopRuntimeOperation<unknown>(
    "managed-agent.list",
    workspaceId ? { workspace_id: workspaceId } : {},
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
  // Avoid projecting result contents from the backend list into the
  // overview; explicit detail requires a canonical get operation.
  return list<OperatorAgent>(
    result,
    (row) =>
      typeof row.id === "string" &&
      typeof row.state === "string" &&
      typeof row.workspace_id === "string"
  ).map(
    ({
      id,
      backend,
      title,
      workspace_id,
      state,
      depth,
      parent_id,
      model,
      turn,
      revision,
      attempt_generation,
      updated_at,
      created_at,
      error,
    }): OperatorAgent => ({
      id,
      backend,
      title: typeof title === "string" ? title : undefined,
      workspace_id,
      state,
      depth,
      parent_id,
      model,
      turn,
      revision,
      attempt_generation,
      updated_at,
      created_at,
      error,
    })
  )
}

export async function getOperatorAgent(
  targetId: string,
  agentId: string,
  binding?: OperatorBinding
) {
  return object(
    await invokeDesktopRuntimeOperation<unknown>(
      "managed-agent.get",
      { agent_id: agentId },
      false,
      targetId,
      binding?.generation,
      binding?.runId
    )
  )
}

/** Reject details from a different agent, execution attempt or stale revision.
 * Runtime target/run/generation are independently bound by the native invoke. */
export function assertMatchingAgentDetail(
  details: Record<string, unknown>,
  agent: Pick<
    DesktopAgentSnapshot,
    "id" | "workspace_id" | "backend" | "revision" | "attempt_generation"
  >
) {
  if (
    details.id !== agent.id ||
    details.workspace_id !== agent.workspace_id ||
    details.backend !== agent.backend ||
    typeof details.revision !== "number" ||
    !Number.isFinite(details.revision) ||
    details.revision < agent.revision ||
    (agent.attempt_generation != null &&
      details.attempt_generation !== agent.attempt_generation)
  ) {
    throw new Error("Agent result no longer matches the selected execution.")
  }
  return details
}

export async function sendOperatorAgent(
  targetId: string,
  agentId: string,
  message: string,
  binding?: OperatorBinding
) {
  if (!message.trim()) throw new Error("Agent message is required")
  return invokeDesktopRuntimeOperation<unknown>(
    "managed-agent.send",
    { agent_id: agentId, message: message.trim() },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export async function cancelOperatorAgent(
  targetId: string,
  agentId: string,
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<unknown>(
    "managed-agent.cancel",
    { agent_id: agentId },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export async function listOperatorRequests(
  targetId: string,
  binding?: OperatorBinding
) {
  const result = await invokeDesktopRuntimeOperation<unknown>(
    "request.list",
    {},
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
  return list<ApprovalRequest>(
    result,
    (row) =>
      typeof row.id === "string" &&
      typeof row.status === "string" &&
      typeof row.workspace_id === "string"
  ).map(
    ({
      id,
      title,
      status,
      workspace_id,
      source,
      target_tool,
      arguments: requestArguments,
      guard_code,
      guard_reason,
      command,
      created_at,
      expires_at,
      resolved_at,
      resolved_by,
      reason,
      runtime_session_grant,
      grant_expires_at,
    }) => ({
      id,
      title,
      status,
      workspace_id,
      source,
      target_tool,
      arguments: requestArguments,
      guard_code,
      guard_reason,
      command,
      created_at,
      expires_at,
      resolved_at,
      resolved_by,
      reason,
      runtime_session_grant,
      grant_expires_at,
    })
  )
}

export function viewOperatorRequest(
  targetId: string,
  id: string,
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<ApprovalRequest>(
    "request.view",
    { ID: id },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function resolveOperatorRequest(
  targetId: string,
  id: string,
  decision: "approve" | "deny",
  reason = "",
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<unknown>(
    decision === "approve" ? "request.approve" : "request.deny",
    { ID: id, Reason: reason, AllowSimilar: false },
    true,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function revokeOperatorGrant(
  targetId: string,
  id: string,
  workspaceId = "",
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<unknown>(
    "request.grant.revoke",
    { id, workspace_id: workspaceId },
    true,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function listOperatorGrants(
  targetId: string,
  workspaceId = "",
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<ApprovalRequest[]>(
    "request.grant.list",
    { workspace_id: workspaceId },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}
