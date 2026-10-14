import { DetailSummary } from "@/components/display/detail-row"
import { JsonViewer } from "@/components/display/json-viewer"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { TextViewer } from "@/components/display/text-viewer"
import type {
  ActivityEvent,
  ExecutionFeedEvent,
  ExecutionInfo,
  ExecutionSnapshot as ExecutionDetailSnapshot,
  LogEvent,
  ToolCallDetail,
} from "@/lib/api-types"
import { formatUserTime } from "@/lib/user-time"

import { DetailSection } from "./detail-section"
import { resolveSelected } from "./selectors"
import type { ToolRecord } from "./stream"

export function buildDetailSections(
  detail: NonNullable<ReturnType<typeof resolveSelected>>,
  executionEvents: ExecutionFeedEvent[],
  canonical: ToolCallDetail | ExecutionDetailSnapshot | null = null,
  canonicalError = ""
) {
  if (detail.feed === "runtime") {
    const event = detail.value as LogEvent
    return {
      summary: (
        <DetailSummary
          items={[
            {
              label: "Level",
              value: event.level ? (
                <SemanticStatusBadge status={String(event.level)} />
              ) : (
                "—"
              ),
            },
            {
              label: "Component",
              value: String(event.component || "—"),
              mono: true,
            },
            {
              label: "Workspace",
              value: String(event.workspace_id || "—"),
              mono: true,
            },
            {
              label: "Time",
              value: formatUserTime(
                event.timestamp || String(event.time || ""),
                { variant: "dateTimeWithSeconds" }
              ),
            },
          ]}
        />
      ),
      request: valueOrNull((event as Record<string, unknown>).fields),
      response: compactObject({
        message: event.message,
        error: event.error,
        status: event.status,
        duration_ms: event.duration_ms,
      }),
      metadata: compactObject({
        sequence: event.sequence,
        run_id: event.run_id,
        pid: event.pid,
        kind: event.kind,
        event: event.event || event.name,
        component: event.component,
        workspace_id: event.workspace_id,
        tool: event.tool,
        method: event.method,
        source: event.source,
        service_id: event.service_id,
        service_scope: event.service_scope,
      }),
      raw: event,
    }
  }
  if (detail.feed === "tools") {
    const record = detail.value as ToolRecord
    const first = record.first as ActivityEvent & { raw?: unknown }
    const latest = record.latest as ActivityEvent & { raw?: unknown }
    const resolved =
      canonical && "kind" in canonical ? (canonical as ToolCallDetail) : null
    return {
      summary: (
        <DetailSummary
          items={[
            { label: "Tool", value: latest.tool || "—", mono: true },
            {
              label: "Status",
              value:
                latest.status || latest.phase ? (
                  <SemanticStatusBadge
                    status={String(latest.status || latest.phase)}
                  />
                ) : (
                  "—"
                ),
            },
            {
              label: "Workspace",
              value: latest.workspace_id || "—",
              mono: true,
            },
            {
              label: "Duration",
              value:
                latest.duration_ms === undefined
                  ? "—"
                  : latest.duration_ms + " ms",
            },
          ]}
        />
      ),
      request:
        resolved?.request ??
        (canonicalError ? { error: canonicalError } : toolRequestView(first)),
      response:
        resolved?.error ??
        resolved?.response ??
        (canonicalError ? { error: canonicalError } : toolResponseView(latest)),
      metadata: compactObject({
        call_id: record.call_id,
        kind: latest.kind,
        tool: latest.tool,
        method: latest.method,
        source: latest.source,
        workspace_id: latest.workspace_id,
        first_timestamp: first.timestamp,
        latest_timestamp: latest.timestamp,
        diagnostic: resolved?.diagnostic,
      }),
      raw: resolved ?? record,
    }
  }
  const fallbackExecution = detail.value as ExecutionInfo & {
    requested_command?: string
    effective_command?: string
  }
  const resolved =
    canonical && "execution" in canonical
      ? (canonical as ExecutionDetailSnapshot)
      : null
  const execution = resolved?.execution ?? fallbackExecution
  const related = executionEvents.filter(
    (event) => event.execution_id === execution.id
  )
  const output = related
    .filter((event) => event.type === "output")
    .map((event) => event.data || "")
    .join("")
  const stdout = resolved?.stdout ?? output
  const stderr = resolved?.stderr ?? ""
  const response =
    stdout || stderr ? (
      <div className="space-y-3">
        {stdout ? (
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">
              stdout
            </div>
            <TextViewer value={stdout} maxHeight={null} nativeUnbounded />
          </div>
        ) : null}
        {stderr ? (
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">
              stderr
            </div>
            <TextViewer value={stderr} maxHeight={null} nativeUnbounded />
          </div>
        ) : null}
        <JsonViewer
          value={compactObject({
            status: execution.status,
            exit_code: execution.exit_code,
            timed_out: execution.timed_out,
            finished_at: execution.finished_at,
          })}
          nativeUnbounded
        />
      </div>
    ) : canonicalError ? (
      { error: canonicalError }
    ) : (
      compactObject({
        status: execution.status,
        exit_code: execution.exit_code,
        timed_out: execution.timed_out,
        finished_at: execution.finished_at,
      })
    )
  return {
    summary: (
      <DetailSummary
        items={[
          {
            label: "Status",
            value: <SemanticStatusBadge status={execution.status} />,
          },
          {
            label: "Workspace",
            value: execution.workspace_id,
            mono: true,
          },
          { label: "Tool", value: execution.tool, mono: true },
          {
            label: "Exit code",
            value:
              execution.exit_code == null ? "—" : String(execution.exit_code),
            mono: true,
          },
        ]}
      />
    ),
    request: (
      <div className="space-y-3">
        <TextViewer
          value={execution.command}
          maxHeight={null}
          nativeUnbounded
        />
        <DetailSection
          value={compactObject({
            requested_command: execution.requested_command,
            effective_command: execution.effective_command,
            cwd: execution.cwd,
            source: execution.source,
          })}
          empty=""
        />
      </div>
    ),
    response,
    metadata: compactObject({
      id: execution.id,
      workspace_id: execution.workspace_id,
      tool: execution.tool,
      source: execution.source,
      started_at: execution.started_at,
      finished_at: execution.finished_at,
    }),
    raw: resolved ?? { execution, events: related },
  }
}

function valueOrNull(value: unknown) {
  if (value == null) return null
  if (Array.isArray(value) && value.length === 0) return null
  if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  )
    return null
  return value
}

function compactObject(value: Record<string, unknown>) {
  const entries = Object.entries(value).filter(
    ([, item]) => item !== undefined && item !== null && item !== ""
  )
  return entries.length ? Object.fromEntries(entries) : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toolRequestView(event: ActivityEvent & { raw?: unknown }) {
  const raw = asRecord(event.raw)
  if (!raw) return null
  return (
    valueOrNull(raw.request) ||
    (valueOrNull(raw.params)
      ? compactObject({
          method: raw.method ?? event.method,
          params: raw.params,
        })
      : null) ||
    (valueOrNull(raw.arguments)
      ? compactObject({
          tool: raw.tool ?? event.tool,
          arguments: raw.arguments,
        })
      : null) ||
    null
  )
}

function toolResponseView(event: ActivityEvent & { raw?: unknown }) {
  const raw = asRecord(event.raw)
  return (
    compactObject({
      status: raw?.status ?? event.status,
      result_type: raw?.result_type,
      result: raw?.result,
      error:
        raw?.error ??
        (event.status && event.status !== "ok" ? event.message : undefined),
    }) ||
    compactObject({
      status: event.status || event.phase,
      message: event.message,
      duration_ms: event.duration_ms,
    })
  )
}
