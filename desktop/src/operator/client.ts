import type {
  ApprovalExplainStatus,
  ApprovalExplanationResult,
  ApprovalRequest,
} from "@/lib/api-types"
import type { DesktopAgentSnapshot } from "@/native"
import { invokeDesktopRuntimeOperation } from "@/native"

const MAX_OPERATOR_ROWS = 500
export type OperatorBinding = { generation?: number; runId?: string }

export interface OperatorReasoningEntry {
  agent_id: string
  attempt_generation: number
  turn: number
  sequence: number
  source: string
  content: string
  tool?: string
  call_id?: string
  workspace_id?: string
  time: string
}

export interface OperatorReasoningPage {
  entries: OperatorReasoningEntry[]
  latest_sequence: number
  oldest_sequence?: number
  history_complete: boolean
  terminal: boolean
}

export async function readOperatorAgentReasoning(
  targetId: string,
  agentId: string,
  afterSequence: number,
  binding?: OperatorBinding,
  timeoutMS = 1000
): Promise<OperatorReasoningPage> {
  if (
    !/^agent_[0-9a-f]{16}$/.test(agentId) ||
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0 ||
    !Number.isSafeInteger(timeoutMS) ||
    timeoutMS < 0 ||
    timeoutMS > 10000
  ) {
    throw new Error("Invalid managed-agent reasoning request")
  }
  const response = object(
    await invokeDesktopRuntimeOperation<unknown>(
      "managed-agent.reasoning",
      {
        agent_id: agentId,
        after_sequence: afterSequence,
        timeout_ms: timeoutMS,
      },
      false,
      targetId,
      binding?.generation,
      binding?.runId
    )
  )
  const sequence = response.latest_sequence
  const entries = response.entries
  if (
    !Number.isSafeInteger(sequence) ||
    (sequence as number) < 0 ||
    typeof response.history_complete !== "boolean" ||
    typeof response.terminal !== "boolean" ||
    !Array.isArray(entries) ||
    entries.length > 64 ||
    !entries.every((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return false
      const item = value as Record<string, unknown>
      const toolCall = item.source === "tool_call"
      return (
        item.agent_id === agentId &&
        typeof item.source === "string" &&
        typeof item.content === "string" &&
        (!toolCall ||
          (typeof item.tool === "string" &&
            item.tool.length > 0 &&
            item.tool.length <= 128 &&
            typeof item.call_id === "string" &&
            item.call_id.length > 0 &&
            item.call_id.length <= 128)) &&
        (toolCall || (item.tool === undefined && item.call_id === undefined)) &&
        (item.workspace_id === undefined ||
          typeof item.workspace_id === "string") &&
        new TextEncoder().encode(item.content).length <= 8192 &&
        typeof item.time === "string" &&
        Number.isSafeInteger(item.sequence) &&
        (item.sequence as number) > afterSequence &&
        Number.isSafeInteger(item.turn) &&
        Number.isSafeInteger(item.attempt_generation)
      )
    })
  ) {
    throw new Error("Invalid canonical reasoning response")
  }
  return response as unknown as OperatorReasoningPage
}

export type OperatorAgent = DesktopAgentSnapshot & {
  model?: string
  created_at?: string
  error?: string
  recovery_state?: string
  recovery_reason?: string
  attempt_started_at?: string
  last_activity_at?: string
  provider_active?: boolean
  inflight_tool_calls?: number
}

export type AgentSpawnInput = {
  workspaceId: string
  prompt: string
  backend?: string
  model?: string
}

export function spawnOperatorAgent(
  targetId: string,
  input: AgentSpawnInput,
  binding?: OperatorBinding
) {
  if (
    !input.workspaceId.trim() ||
    !input.prompt.trim() ||
    new TextEncoder().encode(input.prompt).length > 65536
  )
    throw new Error(
      "A registered workspace and prompt of at most 65536 bytes are required"
    )
  return invokeDesktopRuntimeOperation<OperatorAgent>(
    "managed-agent.spawn",
    {
      workspace_id: input.workspaceId.trim(),
      prompt: input.prompt.trim(),
      ...(input.backend?.trim() ? { backend: input.backend.trim() } : {}),
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function waitOperatorAgent(
  targetId: string,
  agentId: string,
  afterRevision: number,
  binding?: OperatorBinding
) {
  if (!agentId || !Number.isSafeInteger(afterRevision) || afterRevision < 0)
    throw new Error("A valid agent ID and revision are required")
  return invokeDesktopRuntimeOperation<OperatorAgent>(
    "managed-agent.wait",
    { agent_id: agentId, after_revision: afterRevision, timeout_ms: 1000 },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export type {
  ApprovalExplainStatus,
  ApprovalExplanationResult,
} from "@/lib/api-types"

export function getApprovalExplainStatus(
  targetId: string,
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<ApprovalExplainStatus>(
    "request.explain.status",
    {},
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function viewApprovalExplanation(
  targetId: string,
  id: string,
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<ApprovalExplanationResult>(
    "request.explanation.view",
    { id },
    false,
    targetId,
    binding?.generation,
    binding?.runId
  )
}

export function triggerApprovalExplanation(
  targetId: string,
  id: string,
  retry: boolean,
  binding?: OperatorBinding
) {
  return invokeDesktopRuntimeOperation<ApprovalExplanationResult>(
    "request.explain",
    { id, retry },
    true,
    targetId,
    binding?.generation,
    binding?.runId
  )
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
      recovery_state,
      recovery_reason,
      attempt_started_at,
      last_activity_at,
      provider_active,
      inflight_tool_calls,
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
      recovery_state,
      recovery_reason,
      attempt_started_at,
      last_activity_at,
      provider_active,
      inflight_tool_calls,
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
    true,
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
      retry_until,
      consumed_at,
    }): ApprovalRequest => ({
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
      retry_until,
      consumed_at,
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
  binding?: OperatorBinding,
  allowSimilar = false
) {
  return invokeDesktopRuntimeOperation<unknown>(
    decision === "approve" ? "request.approve" : "request.deny",
    {
      ID: id,
      Reason: reason,
      AllowSimilar: decision === "approve" && allowSimilar,
    },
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
