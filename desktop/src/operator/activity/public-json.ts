import type { ActivityEvent } from "./model"
import type { ActivityRecord } from "./records"

// Never pass unrecognized canonical journal fields to the raw JSON viewer.
// Desktop operator streams are already allowlisted in Rust; this additional
// projection protects the journal's flexible fields[] shape.
const visibleFields = new Set([
  "call_id",
  "result_type",
  "source",
  "status",
  "method",
])

export function publicActivityEvent(event: ActivityEvent) {
  const fields = event.fields
    ?.filter(
      ({ key, value, visibility }) =>
        visibleFields.has(key) &&
        visibility !== "debug" &&
        (typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean")
    )
    .map(({ key, value }) => ({ key, value }))
  return {
    version: event.version,
    ...(event.sequence != null ? { sequence: event.sequence } : {}),
    time: event.time,
    ...(event.run_id ? { run_id: event.run_id } : {}),
    level: event.level,
    kind: event.kind,
    event: event.event,
    ...(event.component ? { component: event.component } : {}),
    message: event.message,
    ...(event.workspace_id ? { workspace_id: event.workspace_id } : {}),
    ...(event.tool ? { tool: event.tool } : {}),
    ...(event.status ? { status: event.status } : {}),
    ...(event.error ? { error: event.error } : {}),
    ...(event.call_id ? { call_id: event.call_id } : {}),
    ...(event.execution_id ? { execution_id: event.execution_id } : {}),
    ...(event.completion_id ? { completion_id: event.completion_id } : {}),
    ...(event.phase ? { phase: event.phase } : {}),
    ...(event.source ? { source: event.source } : {}),
    ...(event.method ? { method: event.method } : {}),
    ...(event.duration_ms != null ? { duration_ms: event.duration_ms } : {}),
    ...(fields?.length ? { fields } : {}),
  }
}

export interface CanonicalCallDetail {
  request?: unknown
  response?: unknown
  error?: unknown
  diagnostic?: { redacted?: boolean; truncated?: boolean }
}

export interface SafeGuardError {
  code: string
  reason_code?: string
  guard?: string
  message?: string
  approvable?: boolean
  retryable?: boolean
  recovery?: { action?: string; suggestion?: string }
}

export function safeGuardError(response: unknown): SafeGuardError | null {
  if (!response || typeof response !== "object" || Array.isArray(response))
    return null
  const result = response as Record<string, unknown>
  if (result.isError !== true) return null
  const structured = result.structuredContent
  if (
    !structured ||
    typeof structured !== "object" ||
    Array.isArray(structured)
  )
    return null
  const error = (structured as Record<string, unknown>).error
  if (!error || typeof error !== "object" || Array.isArray(error)) return null
  const value = error as Record<string, unknown>
  if (typeof value.code !== "string" || !value.code.trim()) return null
  const optionalText = (key: string) =>
    typeof value[key] === "string"
      ? (value[key] as string).slice(0, 1024)
      : undefined
  const recovery = value.recovery
  const safeRecovery =
    recovery && typeof recovery === "object" && !Array.isArray(recovery)
      ? (recovery as Record<string, unknown>)
      : null
  return {
    code: value.code.slice(0, 128),
    reason_code: optionalText("reason_code"),
    guard: optionalText("guard"),
    message: optionalText("message"),
    approvable:
      typeof value.approvable === "boolean" ? value.approvable : undefined,
    retryable:
      typeof value.retryable === "boolean" ? value.retryable : undefined,
    recovery: safeRecovery
      ? {
          action:
            typeof safeRecovery.action === "string"
              ? safeRecovery.action.slice(0, 1024)
              : undefined,
          suggestion:
            typeof safeRecovery.suggestion === "string"
              ? safeRecovery.suggestion.slice(0, 1024)
              : undefined,
        }
      : undefined,
  }
}

export function publicToolResponse(response: unknown): unknown {
  const error = safeGuardError(response)
  return error ? { isError: true, structuredContent: { error } } : response
}

export function toolErrorResult(error: unknown): unknown {
  if (!error || typeof error !== "object" || Array.isArray(error))
    return undefined
  return (error as Record<string, unknown>).result
}

export function publicToolErrorDetail(error: unknown): unknown {
  const guard = safeGuardError(toolErrorResult(error))
  if (!guard) return error
  return {
    classification: "error",
    result: { isError: true, structuredContent: { error: guard } },
  }
}

/** Match the TUI request projection while preserving the enclosing request. */
export function toolCallArguments(request: unknown): unknown {
  if (request === null || typeof request !== "object" || Array.isArray(request))
    return request
  const root = request as Record<string, unknown>
  if (Object.hasOwn(root, "arguments")) return root.arguments
  if (
    root.params &&
    typeof root.params === "object" &&
    !Array.isArray(root.params)
  ) {
    const params = root.params as Record<string, unknown>
    if (Object.hasOwn(params, "arguments")) return params.arguments
  }
  if (root.request && typeof root.request === "object")
    return toolCallArguments(root.request)
  return request
}

/**
 * Raw JSON for a tool call means its canonical request and response,
 * not a synthetic summary assembled from the public activity stream.
 */
export function publicToolCallPayload(
  detail: CanonicalCallDetail
): Record<string, unknown> {
  return {
    ...(detail.request !== undefined
      ? {
          arguments: toolCallArguments(detail.request),
        }
      : {}),
    ...(detail.response !== undefined
      ? { response: publicToolResponse(detail.response) }
      : {}),
    ...(detail.error !== undefined
      ? { error: publicToolErrorDetail(detail.error) }
      : {}),
    ...(detail.request !== undefined ? { request: detail.request } : {}),
    ...(detail.diagnostic ? { diagnostic: detail.diagnostic } : {}),
  }
}

export function publicInspectorJson(
  record: ActivityRecord,
  detail?: CanonicalCallDetail
): Record<string, unknown> {
  return {
    event: publicActivityEvent(record.latest),
    ...(record.steps.length > 1
      ? { lifecycle: record.steps.map(publicActivityEvent) }
      : {}),
    ...(detail
      ? {
          canonical_tool_detail: {
            ...(detail.request !== undefined
              ? { request: detail.request }
              : {}),
            ...(detail.response !== undefined
              ? { response: publicToolResponse(detail.response) }
              : {}),
            ...(detail.error !== undefined
              ? { error: publicToolErrorDetail(detail.error) }
              : {}),
            ...(detail.diagnostic ? { diagnostic: detail.diagnostic } : {}),
          },
        }
      : {}),
  }
}
