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
    ...(detail.response !== undefined ? { response: detail.response } : {}),
    ...(detail.error !== undefined ? { error: detail.error } : {}),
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
              ? { response: detail.response }
              : {}),
            ...(detail.error !== undefined ? { error: detail.error } : {}),
            ...(detail.diagnostic ? { diagnostic: detail.diagnostic } : {}),
          },
        }
      : {}),
  }
}
