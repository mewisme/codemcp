import { ArrowLeft, RefreshCw, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"

import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import {
  type LifecycleStepState,
  LifecycleTimeline,
} from "@/components/display/lifecycle-timeline"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { formatUserTime } from "@/lib/user-time"
import { DesktopConfirmation } from "@/shell/desktop-confirmation"

import {
  type CanonicalCallDetail,
  publicActivityEvent,
  publicInspectorJson,
  publicToolCallPayload,
  publicToolErrorDetail,
  publicToolResponse,
  safeGuardError,
  toolCallArguments,
  toolErrorResult,
} from "./public-json"
import { type ActivityRecord, activityStatus } from "./records"

export type ActivitySurface =
  "runtime" | "activity" | "tools" | "executions" | "completions"

const surfaceLabels: Record<ActivitySurface, string> = {
  runtime: "Runtime journal entry",
  activity: "Activity stream transition",
  tools: "Tool-call lifecycle",
  executions: "Execution lifecycle",
  completions: "Completion record",
}

type DetailStatus =
  | "loading"
  | "ready"
  | "no_diagnostics"
  | "missing_scope"
  | "not_found"
  | "unavailable"
  | "rejected"
  | "invalid_response"

interface DetailReadState {
  key: string
  scopeKey: string
  retry: number
  status: DetailStatus
  detail?: CanonicalCallDetail
  terminal?: boolean
  cancelEligible?: boolean
}

const detailMessages: Record<
  Exclude<DetailStatus, "loading" | "ready">,
  string
> = {
  missing_scope:
    "This event has no workspace ID. Select a workspace-scoped event to inspect its call detail.",
  no_diagnostics:
    "The runtime returned this call without request arguments, response, or error diagnostics.",
  not_found:
    "The call detail was not found in this workspace. It may have left the bounded history.",
  unavailable: "Canonical call detail is unavailable from the current runtime.",
  rejected:
    "The canonical call detail could not be loaded. Check the runtime connection and retry.",
  invalid_response:
    "The runtime returned an invalid canonical call detail response.",
}

function detailFailureStatus(error: unknown): DetailStatus {
  const value = error as {
    code?: unknown
    error?: { code?: unknown }
    message?: unknown
  } | null
  const code =
    typeof value?.code === "string"
      ? value.code
      : typeof value?.error?.code === "string"
        ? value.error.code
        : ""
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : typeof value?.message === "string"
          ? value.message
          : ""
  if (
    /\b(not[_ -]?found|404)\b/i.test(code) ||
    /\b(tool call not found|not_found)\b/i.test(message)
  )
    return "not_found"
  if (
    /\b(unavailable|unsupported|not[_ -]?implemented|501|503)\b/i.test(code) ||
    /\b(unavailable|unsupported capability|not_implemented)\b/i.test(message)
  )
    return "unavailable"
  return "rejected"
}

function parseCallDetail(
  value: unknown,
  callId: string,
  workspaceId: string
): {
  detail: CanonicalCallDetail
  terminal: boolean
  cancelEligible: boolean
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (
    (item.call_id != null && item.call_id !== callId) ||
    (item.workspace_id != null && item.workspace_id !== workspaceId) ||
    (item.phase != null && typeof item.phase !== "string") ||
    (item.status != null && typeof item.status !== "string") ||
    (item.cancel_eligible != null && typeof item.cancel_eligible !== "boolean")
  )
    return null
  const metadata = item.diagnostic
  if (
    (metadata !== undefined &&
      (!metadata || typeof metadata !== "object" || Array.isArray(metadata))) ||
    (metadata &&
      typeof metadata === "object" &&
      ["redacted", "truncated"].some(
        (key) =>
          key in metadata &&
          typeof (metadata as Record<string, unknown>)[key] !== "boolean"
      ))
  )
    return null
  if (
    ![
      "request",
      "response",
      "error",
      "diagnostic",
      "call_id",
      "kind",
      "workspace_id",
      "phase",
      "status",
      "cancel_eligible",
    ].some((key) => Object.hasOwn(item, key))
  )
    return null
  return {
    detail: {
      request: item.request,
      response: item.response,
      error: item.error,
      diagnostic: metadata as CanonicalCallDetail["diagnostic"],
    },
    terminal:
      item.phase === "finish" ||
      [
        "ok",
        "success",
        "completed",
        "failed",
        "error",
        "cancelled",
        "timeout",
      ].includes(String(item.status ?? "")) ||
      item.response != null ||
      item.error != null,
    cancelEligible: item.cancel_eligible === true,
  }
}

export function ActivityEventDetail({
  record,
  surface,
  onClose,
  readCallDetail,
  cancelCall,
}: {
  record?: ActivityRecord
  surface: ActivitySurface
  onClose: () => void
  readCallDetail?: (callId: string, workspaceId: string) => Promise<unknown>
  cancelCall?: (callId: string, workspaceId: string) => Promise<unknown>
}) {
  const event = record?.latest
  const [tab, setTab] = useState("overview")
  const [jsonSection, setJsonSection] = useState("payload")
  const [detailState, setDetailState] = useState<DetailReadState>()
  const [retry, setRetry] = useState(0)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [cancelState, setCancelState] = useState<{
    scopeKey: string
    state: "pending" | "accepted" | "rejected" | "error"
    message?: string
  }>()

  const callId =
    surface === "tools" ||
    (surface === "activity" && event?.kind === "tool_call")
      ? typeof event?.call_id === "string"
        ? event.call_id.trim()
        : undefined
      : undefined
  const workspaceId =
    typeof event?.workspace_id === "string" ? event.workspace_id.trim() : ""
  const canReadPayload = Boolean(callId)
  const scopeKey = JSON.stringify([
    surface,
    record?.key,
    event?.run_id,
    callId,
    workspaceId,
  ])
  const detailKey = JSON.stringify([scopeKey, event?.sequence])
  const callRunning = Boolean(
    callId &&
    event &&
    event.phase !== "finish" &&
    ![
      "ok",
      "success",
      "completed",
      "failed",
      "error",
      "cancelled",
      "timeout",
    ].includes(activityStatus(event)) &&
    (event.phase === "start" ||
      ["running", "active"].includes(activityStatus(event)))
  )
  const currentState =
    detailState?.key === detailKey && detailState.retry === retry
      ? detailState
      : undefined
  const detailStatus: DetailStatus | undefined = !callId
    ? undefined
    : !workspaceId
      ? "missing_scope"
      : !readCallDetail
        ? "unavailable"
        : (currentState?.status ?? "loading")
  const diagnosticLoading = detailStatus === "loading"
  const storedDetail =
    detailState?.scopeKey === scopeKey ? detailState.detail : undefined
  const diagnostic = storedDetail
  const cancellation =
    cancelState?.scopeKey === scopeKey ? cancelState : undefined
  const canCancel = Boolean(
    callRunning &&
    workspaceId &&
    readCallDetail &&
    cancelCall &&
    currentState?.cancelEligible === true &&
    !currentState.terminal &&
    cancellation?.state !== "pending" &&
    cancellation?.state !== "accepted"
  )
  const guardError =
    safeGuardError(diagnostic?.response) ??
    safeGuardError(toolErrorResult(diagnostic?.error))
  const responsePending = Boolean(
    callRunning &&
    workspaceId &&
    readCallDetail &&
    !(detailState?.scopeKey === scopeKey && detailState.terminal) &&
    diagnostic?.response == null &&
    diagnostic?.error == null
  )
  const diagnosticError =
    detailStatus &&
    detailStatus !== "loading" &&
    detailStatus !== "ready" &&
    !(responsePending && detailStatus === "no_diagnostics")
      ? detailMessages[detailStatus]
      : ""
  useEffect(() => {
    if (!callId || !workspaceId || !readCallDetail) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      setDetailState((previous) => ({
        key: detailKey,
        scopeKey,
        retry,
        status: "loading",
        detail: previous?.scopeKey === scopeKey ? previous.detail : undefined,
        terminal: previous?.scopeKey === scopeKey ? previous.terminal : false,
        cancelEligible:
          previous?.scopeKey === scopeKey ? previous.cancelEligible : false,
      }))
      let pollAgain = callRunning
      try {
        const value = await readCallDetail(callId, workspaceId)
        if (cancelled) return
        const parsed = parseCallDetail(value, callId, workspaceId)
        pollAgain = Boolean(pollAgain && parsed && !parsed.terminal)
        setDetailState((previous) => {
          const old =
            previous?.scopeKey === scopeKey ? previous.detail : undefined
          const detail = parsed
            ? {
                request: parsed.detail.request ?? old?.request,
                response: parsed.detail.response ?? old?.response,
                error: parsed.detail.error ?? old?.error,
                diagnostic: parsed.detail.diagnostic ?? old?.diagnostic,
              }
            : old
          const hasDiagnostics =
            detail &&
            [detail.request, detail.response, detail.error].some(
              (field) => field !== undefined && field !== null
            )
          return {
            key: detailKey,
            scopeKey,
            retry,
            status: !parsed
              ? "invalid_response"
              : hasDiagnostics
                ? "ready"
                : "no_diagnostics",
            detail,
            terminal:
              parsed?.terminal ||
              (previous?.scopeKey === scopeKey && previous.terminal),
            cancelEligible: parsed?.cancelEligible === true,
          }
        })
      } catch (error: unknown) {
        if (cancelled) return
        const status = detailFailureStatus(error)
        pollAgain = pollAgain && status === "rejected"
        setDetailState((previous) => ({
          key: detailKey,
          scopeKey,
          retry,
          status,
          detail: previous?.scopeKey === scopeKey ? previous.detail : undefined,
          terminal: previous?.scopeKey === scopeKey ? previous.terminal : false,
          cancelEligible: false,
        }))
      }
      if (pollAgain && !cancelled) timer = setTimeout(() => void load(), 3000)
    }
    queueMicrotask(() => {
      if (!cancelled) void load()
    })
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    callId,
    workspaceId,
    scopeKey,
    detailKey,
    retry,
    readCallDetail,
    callRunning,
  ])

  const confirmCancellation = async () => {
    if (!canCancel || !callId || !workspaceId || !cancelCall) return
    setConfirmCancel(false)
    setCancelState({ scopeKey, state: "pending" })
    try {
      const value = await cancelCall(callId, workspaceId)
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid cancellation response from the runtime.")
      }
      const result = value as Record<string, unknown>
      if (
        result.call_id !== callId ||
        typeof result.accepted !== "boolean" ||
        typeof result.state !== "string"
      ) {
        throw new Error("Invalid cancellation response from the runtime.")
      }
      setCancelState({
        scopeKey,
        state: result.accepted ? "accepted" : "rejected",
        message: result.accepted
          ? "Cancellation requested. Waiting for runtime state confirmation."
          : `Cancellation not accepted (runtime state: ${result.state}).`,
      })
    } catch (cause) {
      setCancelState({
        scopeKey,
        state: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      })
    } finally {
      setRetry((value) => value + 1)
    }
  }

  const eventJson = useMemo(
    () => (record ? publicInspectorJson(record, diagnostic) : {}),
    [record, diagnostic]
  )
  const raw = useMemo(
    () =>
      canReadPayload && jsonSection === "payload"
        ? diagnostic
          ? publicToolCallPayload(diagnostic)
          : {}
        : eventJson,
    [canReadPayload, jsonSection, diagnostic, eventJson]
  )
  const payloadAvailable = Boolean(
    diagnostic &&
    (diagnostic.request != null ||
      diagnostic.response != null ||
      diagnostic.error != null)
  )
  const heading =
    surface === "tools"
      ? event?.tool || "Tool call"
      : surface === "executions"
        ? event?.execution_id || "Execution"
        : surface === "completions"
          ? event?.completion_id || "Completion"
          : event?.event || "Event detail"
  const fields = event ? (publicActivityEvent(event).fields ?? []) : []

  return (
    <Card
      size="sm"
      data-activity-event-detail
      data-desktop-inspector-pane
      data-activity-detail-surface={surface}
      className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden py-0"
    >
      <CardHeader className="shrink-0 border-b py-4">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back to event logs"
            title="Back to event logs"
            className="@min-[56rem]/activity:hidden"
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <CardTitle className="truncate">
              {event ? heading : "Event detail"}
            </CardTitle>
            <CardDescription>
              {event
                ? surfaceLabels[surface]
                : "The selected event is no longer available."}
            </CardDescription>
          </div>
          {event ? (
            <SemanticStatusBadge
              status={
                surface === "runtime" ? event.level : activityStatus(event)
              }
            />
          ) : null}
          {canCancel ? (
            <Button
              variant="destructive"
              size="sm"
              aria-label="Cancel tool call"
              onClick={() => setConfirmCancel(true)}
            >
              Cancel call
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close event inspector"
            title="Close event inspector"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      </CardHeader>
      {event && cancellation ? (
        <p
          role={cancellation.state === "error" ? "alert" : "status"}
          data-activity-cancel-state={cancellation.state}
          className="shrink-0 border-b px-4 py-3 text-xs break-words"
        >
          {cancellation.state === "pending"
            ? "Requesting cancellation…"
            : cancellation.message}
        </p>
      ) : null}
      {event ? (
        <Tabs
          value={tab}
          onValueChange={setTab}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <DetailTabsList
            aria-label="Event inspector views"
            className="mx-4 shrink-0"
          >
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="json">Raw JSON</TabsTrigger>
          </DetailTabsList>
          <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
            <TabsContent
              value="overview"
              className="m-0 flex flex-col gap-5 p-4"
            >
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{event.kind}</Badge>
                {event.phase ? (
                  <Badge variant="secondary">{event.phase}</Badge>
                ) : null}
                {event.tool ? (
                  <Badge variant="secondary">{event.tool}</Badge>
                ) : null}
                {event.status ? (
                  <SemanticStatusBadge status={event.status} />
                ) : null}
                {record && record.steps.length > 1 ? (
                  <Badge variant="outline">{record.steps.length} updates</Badge>
                ) : null}
              </div>
              <div className="grid gap-3 text-xs sm:grid-cols-2">
                {(
                  [
                    [
                      "Timestamp",
                      formatUserTime(event.time, { variant: "full" }),
                    ],
                    ["Sequence", event.sequence],
                    ["Run", event.run_id],
                    ["Workspace", event.workspace_id],
                    ["Component", event.component],
                    ["Tool", event.tool],
                    ["Call ID", event.call_id],
                    ["Execution ID", event.execution_id],
                    ["Completion ID", event.completion_id],
                    [
                      "Duration",
                      event.duration_ms != null
                        ? `${event.duration_ms} ms`
                        : undefined,
                    ],
                    ["Source", event.source],
                    ["Method", event.method],
                  ] as const
                )
                  .filter(([, value]) => value !== undefined && value !== "")
                  .map(([label, value]) => (
                    <div
                      key={label}
                      className="min-w-0 rounded-md border bg-muted/20 p-3"
                    >
                      <p className="text-muted-foreground">{label}</p>
                      <p className="mt-1 font-mono break-all">
                        {String(value)}
                      </p>
                    </div>
                  ))}
              </div>
              {fields.length > 0 ? (
                <div
                  data-activity-fields
                  className="flex min-w-0 flex-col gap-2"
                >
                  <h3 className="text-sm font-medium">Journal fields</h3>
                  <div className="grid gap-2 text-xs sm:grid-cols-2">
                    {fields.map(({ key, value }) => (
                      <div
                        key={key}
                        className="rounded-md border bg-muted/20 p-3"
                      >
                        <p className="text-muted-foreground">{key}</p>
                        <p className="mt-1 font-mono break-all">
                          {String(value)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {record && record.steps.length > 1 ? (
                <>
                  <Separator />
                  <div className="flex flex-col gap-3" data-activity-lifecycle>
                    <h3 className="text-sm font-medium">Execution timeline</h3>
                    <LifecycleTimeline
                      compact
                      label="Execution timeline events"
                      steps={record.steps.map((step, index) => {
                        const status = activityStatus(step)
                        const state: LifecycleStepState =
                          status === "failed" || status === "error"
                            ? "failed"
                            : status === "warning" || status === "warn"
                              ? "warning"
                              : status === "running" || status === "active"
                                ? "active"
                                : status === "success" || status === "ok"
                                  ? "completed"
                                  : "pending"
                        return {
                          id: `${step.sequence ?? step.time}:${index}`,
                          title: step.event,
                          description: [status, step.message]
                            .filter(Boolean)
                            .join(" · "),
                          dateTime: step.time,
                          time: formatUserTime(step.time, {
                            variant: "dateTimeWithSeconds",
                          }),
                          state,
                        }
                      })}
                    />
                  </div>
                </>
              ) : null}
              <Separator />
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">Message</h3>
                <p className="rounded-lg border bg-muted/20 p-3 text-xs break-words whitespace-pre-wrap">
                  {event.message || "No message recorded."}
                </p>
              </div>
              {event.error ? (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium text-destructive">
                    Error
                  </h3>
                  <p className="rounded-lg border bg-muted/20 p-3 text-xs break-words whitespace-pre-wrap">
                    {event.error}
                  </p>
                </div>
              ) : null}
              {callId ? (
                <div
                  className="flex min-w-0 flex-col gap-3"
                  data-activity-diagnostics
                >
                  <Separator />
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">
                      Canonical tool-call detail
                    </h3>
                    {detailStatus !== "loading" &&
                    detailStatus !== "ready" &&
                    detailStatus !== "missing_scope" &&
                    readCallDetail ? (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label="Retry tool-call detail"
                        onClick={() => setRetry((value) => value + 1)}
                      >
                        <RefreshCw data-icon="inline-start" />
                        Retry
                      </Button>
                    ) : null}
                  </div>
                  {diagnosticLoading && diagnostic?.request == null ? (
                    <Skeleton
                      className="h-16 w-full"
                      aria-label="Loading tool-call detail"
                    />
                  ) : null}
                  {diagnostic?.diagnostic?.redacted ? (
                    <StatusBadge tone="info">
                      Sensitive values redacted
                    </StatusBadge>
                  ) : null}
                  {diagnostic?.diagnostic?.truncated ? (
                    <StatusBadge tone="warn">Response truncated</StatusBadge>
                  ) : null}
                  {guardError ? (
                    <section
                      aria-label="Tool guard diagnostics"
                      data-activity-guard-error
                      className="min-w-0 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs"
                    >
                      <h4 className="mb-2 text-sm font-medium text-destructive">
                        Tool guard denied the operation
                      </h4>
                      <dl className="grid gap-2 break-words">
                        <div>
                          <dt className="text-muted-foreground">Code</dt>
                          <dd className="font-mono">{guardError.code}</dd>
                        </div>
                        {guardError.reason_code ? (
                          <div>
                            <dt className="text-muted-foreground">Reason</dt>
                            <dd className="font-mono">
                              {guardError.reason_code}
                            </dd>
                          </div>
                        ) : null}
                        {guardError.guard ? (
                          <div>
                            <dt className="text-muted-foreground">Guard</dt>
                            <dd>{guardError.guard}</dd>
                          </div>
                        ) : null}
                        {guardError.message ? (
                          <div>
                            <dt className="text-muted-foreground">Message</dt>
                            <dd>{guardError.message}</dd>
                          </div>
                        ) : null}
                        {guardError.recovery?.action ? (
                          <div>
                            <dt className="text-muted-foreground">
                              Recovery action
                            </dt>
                            <dd>{guardError.recovery.action}</dd>
                          </div>
                        ) : null}
                        {guardError.recovery?.suggestion ? (
                          <div>
                            <dt className="text-muted-foreground">
                              Suggestion
                            </dt>
                            <dd>{guardError.recovery.suggestion}</dd>
                          </div>
                        ) : null}
                        {guardError.approvable !== undefined ? (
                          <div>
                            <dt className="text-muted-foreground">
                              Approval available
                            </dt>
                            <dd>{guardError.approvable ? "Yes" : "No"}</dd>
                          </div>
                        ) : null}
                        {guardError.retryable !== undefined ? (
                          <div>
                            <dt className="text-muted-foreground">Retryable</dt>
                            <dd>{guardError.retryable ? "Yes" : "No"}</dd>
                          </div>
                        ) : null}
                      </dl>
                    </section>
                  ) : null}
                  {(
                    [
                      [
                        "Request arguments",
                        diagnostic?.request !== undefined
                          ? toolCallArguments(diagnostic.request)
                          : undefined,
                      ],
                      ["Response", publicToolResponse(diagnostic?.response)],
                      [
                        "Error detail",
                        publicToolErrorDetail(diagnostic?.error),
                      ],
                    ] as const
                  )
                    .filter(
                      ([, value]) => value !== undefined && value !== null
                    )
                    .map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <h4 className="mb-2 text-xs font-medium">{label}</h4>
                        <JsonViewer value={value} />
                      </div>
                    ))}
                  {responsePending ? (
                    <div
                      role="status"
                      data-activity-response-pending
                      className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground"
                    >
                      <p className="font-medium text-foreground">Response</p>
                      <p className="mt-1">
                        Waiting for response. The tool call is still running.
                      </p>
                    </div>
                  ) : diagnosticLoading && diagnostic?.request != null ? (
                    <p role="status" className="text-xs text-muted-foreground">
                      Loading response…
                    </p>
                  ) : null}
                  {responsePending &&
                  !diagnosticLoading &&
                  diagnostic?.request == null &&
                  !diagnosticError ? (
                    <p className="text-xs text-muted-foreground">
                      Request arguments have not been recorded yet.
                    </p>
                  ) : null}
                  {diagnosticError ? (
                    <p
                      data-activity-detail-status={detailStatus}
                      className="text-xs text-muted-foreground"
                    >
                      {diagnosticError}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </TabsContent>
            <TabsContent
              value="json"
              className="m-0 flex min-w-0 flex-col gap-3 p-4"
            >
              {canReadPayload ? (
                <Tabs
                  value={jsonSection}
                  onValueChange={setJsonSection}
                  className="max-w-full min-w-0"
                >
                  <DetailTabsList
                    aria-label="JSON content"
                    className="h-auto min-w-0 flex-wrap gap-y-1"
                  >
                    <TabsTrigger value="payload">
                      Request / Response
                    </TabsTrigger>
                    <TabsTrigger value="event">Event metadata</TabsTrigger>
                  </DetailTabsList>
                </Tabs>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {canReadPayload && jsonSection === "payload"
                  ? "Canonical request arguments and response (redacted and bounded by the runtime)."
                  : "Public event projection and available redacted diagnostics."}
              </p>
              {canReadPayload &&
              jsonSection === "payload" &&
              responsePending ? (
                <p
                  role="status"
                  data-activity-response-pending
                  className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground"
                >
                  Waiting for response. The tool call is still running.
                </p>
              ) : null}
              {canReadPayload &&
              jsonSection === "payload" &&
              diagnosticLoading &&
              !payloadAvailable ? (
                <div
                  className="flex flex-col gap-3"
                  data-activity-payload-loading
                >
                  <p className="text-sm text-muted-foreground">
                    Loading request arguments…
                  </p>
                  <Skeleton className="h-32 w-full" />
                </div>
              ) : canReadPayload &&
                jsonSection === "payload" &&
                responsePending &&
                !payloadAvailable &&
                !diagnosticError ? (
                <p className="text-xs text-muted-foreground">
                  Request arguments have not been recorded yet.
                </p>
              ) : canReadPayload &&
                jsonSection === "payload" &&
                !payloadAvailable ? (
                <div
                  data-activity-payload-unavailable
                  className="rounded-lg border p-4"
                >
                  <p className="text-sm font-medium">
                    {detailStatus === "no_diagnostics"
                      ? "No request / response recorded"
                      : detailStatus === "missing_scope"
                        ? "Workspace scope required"
                        : "Request / response unavailable"}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {diagnosticError ||
                      "No request arguments, response, or error were recorded for this call."}
                  </p>
                  {detailStatus &&
                  detailStatus !== "loading" &&
                  detailStatus !== "ready" &&
                  detailStatus !== "missing_scope" &&
                  readCallDetail ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-3"
                      onClick={() => setRetry((value) => value + 1)}
                    >
                      <RefreshCw data-icon="inline-start" />
                      Retry tool-call detail
                    </Button>
                  ) : null}
                </div>
              ) : (
                <JsonViewer value={raw} />
              )}
            </TabsContent>
          </ScrollArea>
        </Tabs>
      ) : (
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyTitle>Event unavailable</EmptyTitle>
            <EmptyDescription>
              This entry may have left the bounded log history or belongs to
              another runtime. Return to the journal to select an event.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      <DesktopConfirmation
        open={confirmCancel && canCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel running tool call?"
        description={`Request cancellation of ${event?.tool || "this tool"} (${callId || ""}) in workspace ${workspaceId}. Cancellation may not complete immediately.`}
        confirmLabel="Cancel tool call"
        destructive
        disabled={!canCancel}
        onConfirm={() => void confirmCancellation()}
      />
    </Card>
  )
}
