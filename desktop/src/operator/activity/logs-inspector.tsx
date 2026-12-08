import { useEffect, useRef, useState } from "react"

import {
  OperatorDataTable,
  type OperatorTableColumn,
} from "@/components/display/operator-data-table"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"

import {
  clearRuntimeLogs,
  type LogsPathInfo,
  type LogsReadBinding,
  type LogsReadEvent,
  readRuntimeLogPath,
  readRuntimeLogs,
} from "./logs-read-client"

const logColumns: OperatorTableColumn<LogsReadEvent>[] = [
  {
    id: "time",
    header: "Time",
    cell: (event) => (
      <span className="whitespace-nowrap text-muted-foreground">
        {event.time}
      </span>
    ),
    sortValue: (event) => event.time,
  },
  {
    id: "level",
    header: "Level",
    cell: (event) => event.level,
    sortValue: (event) => event.level,
  },
  {
    id: "component",
    header: "Component",
    cell: (event) => event.component ?? "runtime",
    sortValue: (event) => event.component ?? "runtime",
  },
  {
    id: "message",
    header: "Message",
    cell: (event) => (
      <span className="block max-w-lg break-words">{event.message}</span>
    ),
    sortValue: (event) => event.message,
  },
]

export function RuntimeLogsInspector({
  binding,
}: {
  binding: LogsReadBinding
}) {
  const [info, setInfo] = useState<LogsPathInfo | null>(null)
  const [events, setEvents] = useState<LogsReadEvent[]>([])
  const [cursor, setCursor] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [omitted, setOmitted] = useState(0)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [notice, setNotice] = useState("")
  const lease = useRef(0)
  const busy = useRef(false)
  const key = JSON.stringify([
    binding.targetId,
    binding.generation,
    binding.runId,
    binding.connected,
  ])
  const ready = Boolean(
    binding.connected &&
    binding.targetId &&
    binding.runId &&
    Number.isSafeInteger(binding.generation) &&
    (binding.generation ?? -1) >= 0
  )

  useEffect(() => {
    const revision = ++lease.current
    queueMicrotask(() => {
      if (revision !== lease.current) return
      setEvents([])
      setInfo(null)
      setCursor("")
      setOmitted(0)
      setError("")
      setNotice("")
      setConfirmingClear(false)
      setLoading(false)
      busy.current = false
    })
    const currentLease = lease
    return () => {
      ++currentLease.current
    }
  }, [key])

  async function load(older: boolean) {
    if (!ready || busy.current) return
    busy.current = true
    const revision = ++lease.current
    setLoading(true)
    try {
      const [page, path] = await Promise.all([
        readRuntimeLogs(binding, older ? cursor : undefined),
        older && info ? Promise.resolve(info) : readRuntimeLogPath(binding),
      ])
      if (revision !== lease.current) return
      setInfo(path)
      setEvents((current) =>
        older ? [...current, ...page.events].slice(0, 500) : page.events
      )
      setCursor(page.has_more ? (page.next_cursor ?? "") : "")
      setOmitted((count) =>
        older
          ? count + (page.oversized_omitted ?? 0)
          : (page.oversized_omitted ?? 0)
      )
      setError("")
    } catch (cause) {
      if (revision === lease.current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (revision === lease.current) {
        busy.current = false
        setLoading(false)
      }
    }
  }

  async function clearLogs() {
    setConfirmingClear(false)
    if (!ready || busy.current) return
    busy.current = true
    const revision = ++lease.current
    setLoading(true)
    try {
      const path = await clearRuntimeLogs(binding)
      if (revision !== lease.current) return
      setInfo(path)
      setEvents([])
      setCursor("")
      setOmitted(0)
      setError("")
      setNotice("Go cleared the runtime journal.")
    } catch (cause) {
      if (revision === lease.current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (revision === lease.current) {
        busy.current = false
        setLoading(false)
      }
    }
  }

  return (
    <section
      aria-label="Go runtime log inspector"
      className="flex min-h-0 flex-col gap-3 rounded-md border p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          Authenticated Go journal · current run{" "}
          {binding.runId ?? "unavailable"}
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || loading}
          onClick={() => void load(false)}
        >
          Inspect Go logs
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={!ready || loading}
          onClick={() => setConfirmingClear(true)}
        >
          Clear Go logs
        </Button>
      </div>
      {!ready && (
        <p role="status" className="text-xs text-muted-foreground">
          Connect to a Go runtime to inspect its logs.
        </p>
      )}
      {info && (
        <div
          className="min-w-0 text-xs break-all text-muted-foreground"
          data-log-path
        >
          {info.path} · {info.files} files · {info.bytes} bytes
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {omitted > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {omitted} oversized log entries omitted.
        </p>
      )}
      {events.length > 0 && (
        <ScrollArea data-log-read-scroll className="max-h-64 min-h-0">
          <OperatorDataTable
            rows={events}
            columns={logColumns}
            getRowId={(event) => event.run_id + ":" + event.sequence}
            ariaLabel="Go runtime journal entries"
            dense
          />
        </ScrollArea>
      )}
      {cursor && (
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || loading}
          onClick={() => void load(true)}
        >
          Older Go logs
        </Button>
      )}
      <AlertDialog open={confirmingClear} onOpenChange={setConfirmingClear}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear Go runtime logs?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes the persisted runtime journal for this
              Go runtime. Running processes and agents are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void clearLogs()}>
              Clear logs
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
