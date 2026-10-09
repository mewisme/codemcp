import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { ArrowLeft, X } from "lucide-react"
import { cn } from "cn"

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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { activityStatus, type ActivityRecord } from "./records"
import {
  publicActivityEvent,
  publicInspectorJson,
  publicToolCallPayload,
  toolCallArguments,
  type CanonicalCallDetail,
} from "./public-json"

const JsonTree = lazy(() => import("./json-tree"))
const height = "h-[max(16rem,calc(100dvh-22rem))] max-h-[72rem]"

function StatusBadge({ status }: { status: string }) {
  return (
    <Badge
      variant={
        /error|failed|fatal/i.test(status)
          ? "destructive"
          : /warn|cancelled/i.test(status)
            ? "secondary"
            : "outline"
      }
    >
      {status || "unknown"}
    </Badge>
  )
}

function JsonValue({ value }: { value: unknown }) {
  return (
    <pre className="max-w-full min-w-0 overflow-x-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  )
}

export type ActivitySurface =
  "runtime" | "activity" | "tools" | "executions" | "completions"

const surfaceLabels: Record<ActivitySurface, string> = {
  runtime: "Runtime journal entry",
  activity: "Activity stream transition",
  tools: "Tool-call lifecycle",
  executions: "Execution lifecycle",
  completions: "Completion record",
}

export function ActivityEventDetail({
  record,
  surface,
  onClose,
  readCallDetail,
}: {
  record?: ActivityRecord
  surface: ActivitySurface
  onClose: () => void
  readCallDetail?: (callId: string) => Promise<unknown>
}) {
  const event = record?.latest
  const [tab, setTab] = useState("overview")
  const [jsonSection, setJsonSection] = useState("payload")
  const [jsonMode, setJsonMode] = useState("tree")
  const [diagnostic, setDiagnostic] = useState<CanonicalCallDetail>()
  const [diagnosticError, setDiagnosticError] = useState("")
  const [diagnosticLoading, setDiagnosticLoading] = useState(false)

  const callId =
    surface === "tools" ||
    (surface === "activity" && event?.kind === "tool_call")
      ? event?.call_id
      : undefined
  const canReadPayload = Boolean(callId && readCallDetail)
  useEffect(() => {
    if (!callId || !readCallDetail) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setDiagnostic(undefined)
      setDiagnosticError("")
      setDiagnosticLoading(true)
      void readCallDetail(callId)
        .then((value) => {
          if (cancelled || !value || typeof value !== "object") return
          const item = value as Record<string, unknown>
          const metadata = item.diagnostic
          setDiagnostic({
            request: item.request,
            response: item.response,
            error: item.error,
            diagnostic:
              metadata && typeof metadata === "object"
                ? (metadata as CanonicalCallDetail["diagnostic"])
                : undefined,
          })
        })
        .catch(() => {
          if (!cancelled)
            setDiagnosticError(
              "Additional canonical diagnostics are unavailable."
            )
        })
        .finally(() => {
          if (!cancelled) setDiagnosticLoading(false)
        })
    })
    return () => {
      cancelled = true
    }
  }, [callId, event?.sequence, readCallDetail])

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
    (diagnostic.request !== undefined ||
      diagnostic.response !== undefined ||
      diagnostic.error !== undefined)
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
      data-activity-detail-surface={surface}
      className={cn("flex min-w-0 flex-col gap-0 overflow-hidden py-0", height)}
    >
      <CardHeader className="shrink-0 border-b py-4">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back to event logs"
            title="Back to event logs"
            className="min-[1800px]:hidden"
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
            <StatusBadge
              status={
                surface === "runtime" ? event.level : activityStatus(event)
              }
            />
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
      {event ? (
        <Tabs
          value={tab}
          onValueChange={setTab}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <TabsList
            variant="line"
            aria-label="Event inspector views"
            className="mx-4 h-10 shrink-0 justify-start"
          >
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="json">Raw JSON</TabsTrigger>
          </TabsList>
          <ScrollArea className="min-h-0 flex-1">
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
                {event.status ? <StatusBadge status={event.status} /> : null}
                {record && record.steps.length > 1 ? (
                  <Badge variant="outline">{record.steps.length} updates</Badge>
                ) : null}
              </div>
              <div className="grid gap-3 text-xs sm:grid-cols-2">
                {(
                  [
                    ["Timestamp", event.time],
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
                    {record.steps.map((step, index) => (
                      <div
                        key={`${step.sequence ?? step.time}:${index}`}
                        className="flex min-w-0 gap-3 rounded-md border bg-muted/20 p-3"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge status={activityStatus(step)} />
                            <span className="text-xs text-muted-foreground">
                              {step.time}
                            </span>
                          </div>
                          <p className="font-mono text-xs break-all">
                            {step.event}
                          </p>
                          {step.message ? (
                            <p className="text-xs break-words text-muted-foreground">
                              {step.message}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
              <Separator />
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">Message</h3>
                <JsonValue value={event.message || "No message recorded."} />
              </div>
              {event.error ? (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium text-destructive">
                    Error
                  </h3>
                  <JsonValue value={event.error} />
                </div>
              ) : null}
              {callId && readCallDetail ? (
                <div
                  className="flex min-w-0 flex-col gap-3"
                  data-activity-diagnostics
                >
                  <Separator />
                  <h3 className="text-sm font-medium">
                    Canonical tool-call detail
                  </h3>
                  {diagnosticLoading ? (
                    <Skeleton
                      className="h-16 w-full"
                      aria-label="Loading tool-call detail"
                    />
                  ) : null}
                  {diagnostic?.diagnostic?.redacted ||
                  diagnostic?.diagnostic?.truncated ? (
                    <Badge variant="outline">
                      {diagnostic.diagnostic.redacted
                        ? "Sensitive values redacted"
                        : "Response truncated"}
                    </Badge>
                  ) : null}
                  {(
                    [
                      [
                        "Request arguments",
                        diagnostic?.request !== undefined
                          ? toolCallArguments(diagnostic.request)
                          : undefined,
                      ],
                      ["Response", diagnostic?.response],
                      ["Error detail", diagnostic?.error],
                    ] as const
                  )
                    .filter(
                      ([, value]) => value !== undefined && value !== null
                    )
                    .map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <h4 className="mb-2 text-xs font-medium">{label}</h4>
                        <JsonValue value={value} />
                      </div>
                    ))}
                  {diagnosticError ? (
                    <p className="text-xs text-muted-foreground">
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
                  className="min-w-0 max-w-full"
                >
                  <TabsList variant="line" aria-label="JSON content" className="h-auto min-w-0 flex-wrap gap-y-1">
                    <TabsTrigger value="payload">
                      Request / Response
                    </TabsTrigger>
                    <TabsTrigger value="event">Event metadata</TabsTrigger>
                  </TabsList>
                </Tabs>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {canReadPayload && jsonSection === "payload"
                    ? "Canonical request arguments and response (redacted and bounded by the runtime)."
                    : "Public event projection and available redacted diagnostics."}
                </p>
                <Tabs
                  value={jsonMode}
                  onValueChange={setJsonMode}
                  className="w-auto"
                >
                  <TabsList variant="line" aria-label="JSON representation" className="h-auto min-w-0 flex-wrap gap-y-1">
                    <TabsTrigger value="tree">Tree</TabsTrigger>
                    <TabsTrigger value="source">Source</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              {canReadPayload &&
              jsonSection === "payload" &&
              diagnosticLoading &&
              !payloadAvailable ? (
                <div
                  className="flex flex-col gap-3"
                  data-activity-payload-loading
                >
                  <p className="text-sm text-muted-foreground">
                    Loading request arguments and response…
                  </p>
                  <Skeleton className="h-32 w-full" />
                </div>
              ) : canReadPayload &&
                jsonSection === "payload" &&
                !payloadAvailable ? (
                <div
                  data-activity-payload-unavailable
                  className="rounded-lg border p-4"
                >
                  <p className="text-sm font-medium">
                    Request / response unavailable
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {diagnosticError ||
                      "The runtime did not provide request arguments or a response for this call."}
                  </p>
                </div>
              ) : jsonMode === "tree" ? (
                <Suspense fallback={<Skeleton className="h-36 w-full" />}>
                  <JsonTree value={raw} />
                </Suspense>
              ) : (
                <div data-activity-json-source>
                  <JsonValue value={raw} />
                </div>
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
    </Card>
  )
}
