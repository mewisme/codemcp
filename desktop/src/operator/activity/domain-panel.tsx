import { RadioTower, RefreshCw, Stethoscope, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { JsonViewer } from "@/components/display/json-viewer"
import {
  OperatorDataTable,
  type OperatorTableColumn,
} from "@/components/display/operator-data-table"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { statusTargetsSignal } from "@/runtime/status-signal"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"
import { DesktopConfirmation } from "@/shell/desktop-confirmation"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import {
  clearFinishedProcess,
  type DomainBinding,
  type DomainFeed,
  type DomainRecord,
  type DomainType,
  inspectCompletionHealth,
  inspectDomainFeed,
  listDomain,
  type ProcessRecord,
  viewDomain,
} from "./domain-client"

function labelFor(record: DomainRecord) {
  if ("title" in record) return record.title
  if ("tool" in record) return record.tool
  return record.command
}
function stateFor(record: DomainRecord) {
  return "status" in record
    ? record.status
    : record.running
      ? "running"
      : "finished"
}

const POLL_INTERVAL_MS = 5000
const STATUS_FALLBACK_INTERVAL_MS = 30000

export function ActivityDomainPanel({
  type,
  binding,
  compactWhenEmpty = false,
}: {
  type: DomainType
  binding: DomainBinding
  compactWhenEmpty?: boolean
}) {
  const [recordSet, setRecordSet] = useState<{
    key: string
    rows: DomainRecord[]
  } | null>(null)
  const [limit, setLimit] = useState(100)
  const [detail, setDetail] = useState<unknown>(null)
  const [selected, setSelected] = useState("")
  const [feed, setFeed] = useState<DomainFeed | null>(null)
  const [doctor, setDoctor] = useState<unknown>(null)
  const [filter, setFilter] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [working, setWorking] = useState(false)
  const [pendingClear, setPendingClear] = useState<ProcessRecord | null>(null)
  const epoch = useRef(0)
  const inFlight = useRef<{ epoch: number; pending: number | null } | null>(
    null
  )
  const bound = useMemo(
    () => ({
      targetId: binding.targetId,
      generation: binding.generation,
      runId: binding.runId,
      workspaceId: binding.workspaceId,
      connected: binding.connected,
    }),
    [
      binding.targetId,
      binding.generation,
      binding.runId,
      binding.workspaceId,
      binding.connected,
    ]
  )
  const canonical = useRuntimeStatusSnapshot()
  const limitRef = useRef(limit)
  useEffect(() => {
    limitRef.current = limit
  }, [limit])
  const lastSignal = useRef({ key: "", signal: "" })
  const key = JSON.stringify([
    binding.targetId,
    binding.generation,
    binding.runId,
    binding.workspaceId,
    binding.connected,
    type,
  ])
  const rows = recordSet?.key === key ? recordSet.rows : []
  const statusSignal = useMemo(
    () =>
      statusTargetsSignal(
        canonical,
        {
          targetId: binding.targetId,
          runId: binding.runId,
          generation: binding.generation,
        },
        (target) =>
          target.kind ===
          (type === "executions"
            ? "execution"
            : type === "processes"
              ? "process"
              : "completion")
      ),
    [canonical, type, binding.targetId, binding.runId, binding.generation]
  )
  const signalBound = statusSignal !== ""
  const ready = Boolean(
    binding.connected &&
    binding.workspaceId &&
    binding.targetId &&
    binding.runId &&
    Number.isSafeInteger(binding.generation) &&
    (binding.generation ?? -1) >= 0
  )

  const refresh = useCallback(
    async (current: number, count: number, afterAction = false) => {
      if (!ready || epoch.current !== current) return
      if (inFlight.current?.epoch === current) {
        if (afterAction) inFlight.current.pending = count
        return
      }
      const request = { epoch: current, pending: null as number | null }
      inFlight.current = request
      setLoading(true)
      try {
        const values = await listDomain(bound, type, count)
        if (epoch.current !== current || inFlight.current !== request) return
        setRecordSet({ key, rows: values })
        setError("")
      } catch (cause) {
        if (epoch.current === current && inFlight.current === request) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        if (inFlight.current === request) {
          inFlight.current = null
        }
        if (epoch.current === current && inFlight.current === null) {
          setLoading(false)
          if (request.pending !== null) void refresh(current, request.pending)
        }
      }
    },
    [ready, bound, type, key]
  )

  useEffect(() => {
    const revisionRef = epoch
    const current = ++revisionRef.current
    inFlight.current = null
    queueMicrotask(() => {
      if (revisionRef.current !== current) return
      setRecordSet(null)
      setSelected("")
      setDetail(null)
      setFeed(null)
      setDoctor(null)
      setPendingClear(null)
      setError("")
      setLoading(false)
      setWorking(false)
      setLimit(100)
      setFilter("")
      if (ready) void refresh(current, 100)
    })
    return () => {
      ++revisionRef.current
    }
  }, [key, ready, refresh])

  useEffect(() => {
    const last = lastSignal.current
    lastSignal.current = { key, signal: statusSignal }
    // The key effect owns hydration; later signal changes (including
    // empty->nonempty and removed targets) refresh through the same
    // single-flight path, queuing one follow-up if a request is running.
    if (
      !ready ||
      !statusSignal ||
      last.key !== key ||
      last.signal === statusSignal
    )
      return
    const current = epoch.current
    queueMicrotask(() => {
      if (epoch.current === current)
        void refresh(current, limitRef.current, true)
    })
  }, [statusSignal, key, ready, refresh])

  useEffect(() => {
    if (!ready) return
    // With a matching ready status store, signals drive refreshes and the
    // timer only covers lost events; otherwise keep the short poll.
    const timer = window.setInterval(
      () => {
        void refresh(epoch.current, limit)
      },
      signalBound ? STATUS_FALLBACK_INTERVAL_MS : POLL_INTERVAL_MS
    )
    return () => window.clearInterval(timer)
  }, [ready, refresh, limit, signalBound])

  const show = async (id: string) => {
    if (loading || working) return
    const current = epoch.current
    setSelected(id)
    setDetail(null)
    setWorking(true)
    try {
      const value = await viewDomain(bound, type, id)
      if (epoch.current === current) {
        setDetail(value)
        setError("")
      }
    } catch (cause) {
      if (epoch.current === current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === current) setWorking(false)
    }
  }
  const inspect = async (kind: "feed" | "health") => {
    if (working || loading || type === "processes") return
    const current = epoch.current
    setWorking(true)
    try {
      if (kind === "feed") {
        const value = await inspectDomainFeed(bound, type, limit)
        if (epoch.current === current)
          setFeed({
            ...value,
            events: value.events?.slice(-100).map((event) => {
              if (!event || typeof event !== "object") return event
              const data = (event as { data?: unknown }).data
              return {
                ...event,
                ...(typeof data === "string"
                  ? {
                      data: data.slice(0, 4096),
                      output_truncated: data.length > 4096,
                    }
                  : {}),
              }
            }),
            executions: value.executions?.slice(0, 100),
            records: value.records?.slice(0, 100),
          })
      } else if (type === "completions") {
        const value = await inspectCompletionHealth(bound)
        if (epoch.current === current) setDoctor(value)
      }
      if (epoch.current === current) setError("")
    } catch (cause) {
      if (epoch.current === current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === current) setWorking(false)
    }
  }
  const clear = async () => {
    const process = pendingClear
    if (!process || working || !ready) return
    const current = epoch.current
    setPendingClear(null)
    setWorking(true)
    try {
      await clearFinishedProcess(bound, process)
      if (epoch.current !== current) return
      setDetail(null)
      setSelected("")
      await refresh(current, limit, true)
    } catch (cause) {
      if (epoch.current === current) {
        setError(cause instanceof Error ? cause.message : String(cause))
        await refresh(current, limit, true)
      }
    } finally {
      if (epoch.current === current) setWorking(false)
    }
  }
  const visible = rows.filter((row) =>
    [row.id, labelFor(row), stateFor(row)].some((value) =>
      value?.toLowerCase().includes(filter.trim().toLowerCase())
    )
  )
  const activeRow = rows.find((row) => row.id === selected)
  const columns: OperatorTableColumn<DomainRecord>[] = [
    {
      id: "name",
      header: type === "processes" ? "Command" : "Record",
      cell: (row) => (
        <button
          type="button"
          aria-label={`Inspect ${type === "processes" ? "process" : type.slice(0, -1)} ${row.id}`}
          onClick={() => void show(row.id)}
          className="block max-w-md truncate text-left font-medium hover:underline focus-visible:outline-ring"
          title={labelFor(row)}
        >
          {labelFor(row)}
        </button>
      ),
      sortValue: labelFor,
    },
    {
      id: "id",
      header: "ID",
      cell: (row) => (
        <span
          className="block max-w-sm truncate font-mono text-xs text-muted-foreground"
          title={row.id}
        >
          {row.id}
        </span>
      ),
      sortValue: (row) => row.id,
    },
    {
      id: "status",
      header: "Status",
      cell: (row) => <SemanticStatusBadge status={stateFor(row)} />,
      sortValue: stateFor,
    },
  ]
  const output =
    detail &&
    type === "executions" &&
    typeof detail === "object" &&
    "execution" in detail
      ? (detail as unknown as { stdout: string; stderr: string })
      : null
  const MAX_OUTPUT = 100000
  const inspectorOpen = Boolean(selected || doctor !== null || feed !== null)
  const showPanes = !compactWhenEmpty || rows.length > 0 || inspectorOpen
  const closeInspector = () => {
    setSelected("")
    setDetail(null)
    setDoctor(null)
    setFeed(null)
  }
  return (
    <section
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-3",
        showPanes ? "flex-1" : "shrink-0"
      )}
      aria-label={`${type} Go records`}
      aria-busy={loading}
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label={`Refresh ${type}`}>
          <DesktopPageActionButton
            size="sm"
            variant="outline"
            aria-label={`Refresh ${type}`}
            title={`Refresh ${type}`}
            disabled={!ready || loading || working}
            onClick={() => void refresh(epoch.current, limit)}
          >
            <RefreshCw data-icon="inline-start" />
            <span data-desktop-action-label>Refresh {type}</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
        {type !== "processes" && (
          <DesktopPageActionTooltip label="Inspect Go feed snapshot">
            <DesktopPageActionButton
              size="sm"
              variant="outline"
              aria-label="Inspect Go feed snapshot"
              title="Inspect Go feed snapshot"
              disabled={!ready || loading || working}
              onClick={() => void inspect("feed")}
            >
              <RadioTower data-icon="inline-start" />
              <span data-desktop-action-label>Inspect Go feed snapshot</span>
            </DesktopPageActionButton>
          </DesktopPageActionTooltip>
        )}
        {type === "completions" && (
          <DesktopPageActionTooltip label="Current / Doctor">
            <DesktopPageActionButton
              size="sm"
              variant="outline"
              aria-label="Current / Doctor"
              title="Current / Doctor"
              disabled={!ready || loading || working}
              onClick={() => void inspect("health")}
            >
              <Stethoscope data-icon="inline-start" />
              <span data-desktop-action-label>Current / Doctor</span>
            </DesktopPageActionButton>
          </DesktopPageActionTooltip>
        )}
      </DesktopPageHeaderActions>
      {!ready && (
        <p role="status" className="text-xs text-muted-foreground">
          {!binding.workspaceId
            ? `Select a registered workspace to inspect ${type}.`
            : `Connect to a valid Go runtime session to inspect ${type}.`}
        </p>
      )}
      {loading && (
        <p role="status" aria-live="polite" className="text-xs">
          {rows.length ? "Refreshing" : "Loading"} {type}…
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs break-words text-destructive">
          {error}
        </p>
      )}
      {ready && !loading && rows.length === 0 && !error && (
        <p role="status" className="text-xs text-muted-foreground">
          No retained {type} for this workspace.
        </p>
      )}
      {showPanes && (
        <div
          data-activity-domain-panes
          className={cn(
            "grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] gap-3 overflow-hidden",
            inspectorOpen &&
              "@min-[56rem]/activity:grid-cols-[minmax(0,1fr)_minmax(22rem,1fr)]"
          )}
        >
          <div
            data-activity-domain-list
            className={cn(
              "flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden",
              inspectorOpen && "hidden @min-[56rem]/activity:flex"
            )}
          >
            {rows.length > 0 && (
              <>
                <Input
                  aria-label={`Search ${type}`}
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={`Search ${type}`}
                />
                <p className="text-xs text-muted-foreground">
                  Showing {visible.length} of {rows.length} returned records
                  {type !== "processes" && rows.length >= limit
                    ? " · history may contain older entries"
                    : ""}
                </p>
                {visible.length === 0 && (
                  <p role="status" className="text-xs text-muted-foreground">
                    No {type} match this search.
                  </p>
                )}
                <ScrollArea
                  data-activity-domain-scroll
                  className="min-h-0 min-w-0 flex-1 rounded-md border [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
                >
                  <OperatorDataTable
                    rows={visible}
                    columns={columns}
                    getRowId={(row) => row.id}
                    selectedId={selected || undefined}
                    onRowClick={(row) => void show(row.id)}
                    ariaLabel={`${type} Go records table`}
                    emptyMessage={`No ${type} match this search.`}
                    dense
                  />
                </ScrollArea>
                {type !== "processes" &&
                  rows.length >= limit &&
                  limit < 500 && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={loading || working}
                      onClick={() => {
                        const next = Math.min(500, limit + 100)
                        setLimit(next)
                        void refresh(epoch.current, next)
                      }}
                    >
                      Load older records
                    </Button>
                  )}
                {type !== "processes" &&
                  limit === 500 &&
                  rows.length >= 500 && (
                    <p role="status" className="text-xs text-muted-foreground">
                      History capped at 500 recent records; older pages are
                      unavailable through this Go operation.
                    </p>
                  )}
              </>
            )}
          </div>
          {inspectorOpen && (
            <div
              data-domain-detail
              className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2 text-sm font-medium">
                <span className="min-w-0 truncate">
                  {selected ? `Detail · ${selected}` : "Go diagnostics"}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {type === "processes" &&
                    activeRow &&
                    !("status" in activeRow) &&
                    !activeRow.running && (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={working || !ready}
                        onClick={() =>
                          setPendingClear(activeRow as ProcessRecord)
                        }
                      >
                        Clear finished
                      </Button>
                    )}
                  <Button
                    aria-label="Close Go inspector"
                    size="icon-sm"
                    variant="ghost"
                    onClick={closeInspector}
                  >
                    <X />
                  </Button>
                </div>
              </div>
              <ScrollArea
                data-activity-domain-inspector-scroll
                className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
              >
                <div className="flex min-w-0 flex-col gap-3 p-3">
                  {working && (
                    <p role="status" className="text-xs">
                      Checking Go detail…
                    </p>
                  )}
                  {detail !== null && (
                    <div className="min-w-0 rounded-md border p-2">
                      <JsonViewer
                        value={
                          type === "executions" &&
                          detail &&
                          typeof detail === "object" &&
                          "execution" in detail
                            ? (detail as { execution: unknown }).execution
                            : detail
                        }
                      />
                    </div>
                  )}
                  {output &&
                    (["stdout", "stderr"] as const).map(
                      (channel) =>
                        output[channel] && (
                          <div key={channel} className="min-w-0">
                            <p className="text-xs font-medium">
                              {channel} ·{" "}
                              {output[channel].length > MAX_OUTPUT
                                ? "preview truncated"
                                : "retained Go output"}
                            </p>
                            <pre className="rounded-md border p-2 text-xs break-all whitespace-pre-wrap">
                              {output[channel].slice(0, MAX_OUTPUT)}
                            </pre>
                          </div>
                        )
                    )}
                  {doctor !== null && (
                    <div className="min-w-0 rounded-md border p-3 text-xs">
                      <p className="font-medium">
                        Completion current and doctor snapshot
                      </p>
                      <JsonViewer value={doctor} />
                    </div>
                  )}
                  {feed !== null && (
                    <div className="min-w-0 rounded-md border p-3 text-xs">
                      <p className="font-medium">
                        Feed snapshot · sequence{" "}
                        {feed.latest_sequence ?? "unknown"}
                      </p>
                      <p className="text-muted-foreground">
                        Point-in-time Go snapshot; not a subscription. Live
                        event stream remains below.
                      </p>
                      <JsonViewer value={feed} />
                    </div>
                  )}
                </div>
              </ScrollArea>
            </div>
          )}
        </div>
      )}
      <DesktopConfirmation
        open={pendingClear !== null}
        onOpenChange={(open) => {
          if (!open) setPendingClear(null)
        }}
        title="Clear finished process?"
        description={`Remove retained Go process ${pendingClear?.id ?? ""} after rechecking it is still finished in the selected workspace. Running processes cannot be cleared.`}
        confirmLabel="Clear finished process"
        destructive
        disabled={working || !ready}
        onConfirm={() => void clear()}
      />
    </section>
  )
}
