import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { JsonViewer } from "@/components/display/json-viewer"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"
import { DesktopConfirmation } from "@/shell/desktop-confirmation"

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

export function ActivityDomainPanel({
  type,
  binding,
}: {
  type: DomainType
  binding: DomainBinding
}) {
  const [rows, setRows] = useState<DomainRecord[]>([])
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
  const listLease = useRef(0)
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
  const key = JSON.stringify([
    binding.targetId,
    binding.generation,
    binding.runId,
    binding.workspaceId,
    binding.connected,
    type,
  ])
  const statusSignal = useMemo(
    () =>
      canonical.phase === "ready" && canonical.runId === binding.runId
        ? Object.values(canonical.targets)
            .filter(
              (target) =>
                target.kind ===
                (type === "executions"
                  ? "execution"
                  : type === "processes"
                    ? "process"
                    : "completion")
            )
            .map((target) => `${target.id}:${target.revision}:${target.phase}`)
            .sort()
            .join("|")
        : "",
    [canonical, type, binding.runId]
  )
  const ready = Boolean(
    binding.connected &&
    binding.workspaceId &&
    binding.targetId &&
    binding.runId &&
    Number.isSafeInteger(binding.generation)
  )

  const refresh = useCallback(
    async (current: number, count: number) => {
      if (!ready) return
      const read = ++listLease.current
      setLoading(true)
      try {
        const values = await listDomain(bound, type, count)
        if (epoch.current !== current || listLease.current !== read) return
        setRows(values)
        setError("")
      } catch (cause) {
        if (epoch.current === current && listLease.current === read) {
          setRows([])
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        if (epoch.current === current && listLease.current === read)
          setLoading(false)
      }
    },
    [ready, bound, type]
  )

  useEffect(() => {
    const revisionRef = epoch
    const current = ++revisionRef.current
    queueMicrotask(() => {
      if (revisionRef.current !== current) return
      setRows([])
      setSelected("")
      setDetail(null)
      setFeed(null)
      setDoctor(null)
      setPendingClear(null)
      setError("")
      setLimit(100)
      setFilter("")
      if (ready) void refresh(current, 100)
    })
    return () => {
      ++revisionRef.current
    }
  }, [key, ready, refresh])

  useEffect(() => {
    if (!ready || !statusSignal) return
    const current = epoch.current
    void refresh(current, limit)
  }, [statusSignal, ready, refresh, limit])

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
      await refresh(current, limit)
    } catch (cause) {
      if (epoch.current === current) {
        setError(cause instanceof Error ? cause.message : String(cause))
        await refresh(current, limit)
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
  const output =
    detail &&
    type === "executions" &&
    typeof detail === "object" &&
    "execution" in detail
      ? (detail as unknown as { stdout: string; stderr: string })
      : null
  const MAX_OUTPUT = 100000
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label={`${type} Go records`}
    >
      <p className="text-xs text-muted-foreground">
        Canonical Go {type} records. Live events below remain separate from
        retained history and process state.
      </p>
      {!ready && (
        <p role="status" className="text-xs text-muted-foreground">
          Select a registered workspace and connected runtime to inspect {type}.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || loading || working}
          onClick={() => void refresh(epoch.current, limit)}
        >
          Refresh {type}
        </Button>
        {type !== "processes" && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || loading || working}
            onClick={() => void inspect("feed")}
          >
            Inspect Go feed snapshot
          </Button>
        )}
        {type === "completions" && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || loading || working}
            onClick={() => void inspect("health")}
          >
            Current / Doctor
          </Button>
        )}
      </div>
      {loading && (
        <p role="status" className="text-xs">
          Loading {type}…
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs break-words text-destructive">
          {error}
        </p>
      )}
      {ready && !loading && rows.length === 0 && !error && (
        <p className="text-xs text-muted-foreground">
          No retained {type} for this workspace.
        </p>
      )}
      {rows.length > 0 && (
        <>
          <Input
            aria-label={`Search ${type}`}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Search ${type}`}
          />
          <p className="text-xs text-muted-foreground">
            Showing {visible.length} of {rows.length} returned records
            {type !== "processes" && rows.length >= limit
              ? " · history may contain older entries"
              : ""}
          </p>
          <ScrollArea className="h-56 w-full min-w-0 rounded-md border">
            <div className="flex min-w-0 flex-col p-1">
              {visible.map((row) => (
                <button
                  type="button"
                  key={row.id}
                  aria-label={`Inspect ${type === "processes" ? "process" : type.slice(0, -1)} ${row.id}`}
                  onClick={() => void show(row.id)}
                  className="flex min-w-0 items-center justify-between gap-3 rounded p-2 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-xs font-medium">
                      {labelFor(row)}
                    </span>
                    <span className="font-mono text-[11px] break-all text-muted-foreground">
                      {row.id}
                    </span>
                  </span>
                  <SemanticStatusBadge status={stateFor(row)} />
                </button>
              ))}
            </div>
          </ScrollArea>
          {type !== "processes" && rows.length >= limit && limit < 500 && (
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
          {type !== "processes" && limit === 500 && rows.length >= 500 && (
            <p role="status" className="text-xs text-muted-foreground">
              History capped at 500 recent records; older pages are unavailable
              through this Go operation.
            </p>
          )}
        </>
      )}
      {selected && (
        <div
          className="flex min-w-0 flex-col gap-2 rounded-md border p-3"
          data-domain-detail
        >
          <div className="flex items-center justify-between gap-2 text-sm font-medium">
            <span className="min-w-0 break-all">Detail · {selected}</span>
            {type === "processes" &&
              activeRow &&
              !("status" in activeRow) &&
              !activeRow.running && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={working || !ready}
                  onClick={() => setPendingClear(activeRow as ProcessRecord)}
                >
                  Clear finished
                </Button>
              )}
          </div>
          {working && (
            <p role="status" className="text-xs">
              Checking Go detail…
            </p>
          )}
          {detail !== null && (
            <ScrollArea className="h-64 w-full min-w-0 rounded-md border p-2">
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
            </ScrollArea>
          )}
          {output && (
            <>
              {(["stdout", "stderr"] as const).map(
                (channel) =>
                  output[channel] && (
                    <div key={channel} className="min-w-0">
                      <p className="text-xs font-medium">
                        {channel} ·{" "}
                        {output[channel].length > MAX_OUTPUT
                          ? "preview truncated"
                          : "retained Go output"}
                      </p>
                      <ScrollArea className="h-32 w-full min-w-0 rounded-md border">
                        <pre className="p-2 text-xs break-all whitespace-pre-wrap">
                          {output[channel].slice(0, MAX_OUTPUT)}
                        </pre>
                      </ScrollArea>
                    </div>
                  )
              )}
            </>
          )}
        </div>
      )}
      {doctor !== null && (
        <div className="min-w-0 rounded-md border p-3 text-xs">
          <p className="font-medium">Completion current and doctor snapshot</p>
          <JsonViewer value={doctor} />
        </div>
      )}
      {feed !== null && (
        <div className="min-w-0 rounded-md border p-3 text-xs">
          <p className="font-medium">
            Feed snapshot · sequence {feed.latest_sequence ?? "unknown"}
          </p>
          <p className="text-muted-foreground">
            Point-in-time Go snapshot; not a subscription. Live event stream
            remains below.
          </p>
          <ScrollArea className="h-40 w-full min-w-0">
            <JsonViewer value={feed} />
          </ScrollArea>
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
