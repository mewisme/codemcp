import { cn } from "cn"
import {
  Activity,
  CheckCheck,
  FilterX,
  ScrollText,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react"
import { useMemo, useState } from "react"

import {
  OperatorDataTable,
  type OperatorTableColumn,
} from "@/components/display/operator-data-table"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { formatUserTime } from "@/lib/user-time"

import { ActivityEventDetail, type ActivitySurface } from "./event-detail"
import { activityMessage } from "./message"
import type { ActivityEvent } from "./model"
import { type ActivityRecord, activityRecords, activityStatus } from "./records"

const sections = {
  runtime: {
    title: "Runtime logs",
    description: "Canonical server journal · log level, component and message.",
    Icon: ScrollText,
    filterTitle: "level",
  },
  activity: {
    title: "Activity stream",
    description:
      "Individual activity transitions · requests, sessions, tools and system.",
    Icon: Activity,
    filterTitle: "kind",
  },
  tools: {
    title: "Tool calls",
    description: "One record per tool invocation · final state and duration.",
    Icon: Wrench,
    filterTitle: "status",
  },
  executions: {
    title: "Executions",
    description: "Command execution lifecycle grouped by execution ID.",
    Icon: SquareTerminal,
    filterTitle: "status",
  },
  completions: {
    title: "Completions",
    description: "Agent completion lifecycle grouped by completion ID.",
    Icon: CheckCheck,
    filterTitle: "status",
  },
} as const

function filterValue(event: ActivityEvent, surface: ActivitySurface) {
  if (surface === "runtime") return event.level
  if (surface === "activity") return event.kind
  return activityStatus(event)
}

function StateBadge({ value }: { value: string }) {
  return <SemanticStatusBadge status={value || "unknown"} />
}

export function ActivityEventExplorer({
  events,
  loading,
  canLoadMore,
  onLoadMore,
  historyNotice,
  selectedKey,
  onSelect,
  surface = "runtime",
  readCallDetail,
  cancelCall,
  runtimeBindingKey,
}: {
  events: ActivityEvent[]
  visibleLimit: number
  loading: boolean
  canLoadMore: boolean
  onLoadMore: () => void
  historyNotice?: string
  selectedKey: string | null
  onSelect: (key: string | null) => void
  surface?: ActivitySurface
  readCallDetail?: (callId: string, workspaceId: string) => Promise<unknown>
  cancelCall?: (callId: string, workspaceId: string) => Promise<unknown>
  runtimeBindingKey?: string
}) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState("all")
  const [paginationMode, setPaginationMode] = useState<"infinite" | "pages">("infinite")
  const [pageSize, setPageSize] = useState(50)
  const [page, setPage] = useState(1)
  // General activity is a transition feed; Tool Calls are invocation records.
  const records = useMemo(
    () =>
      activityRecords(events, surface !== "runtime" && surface !== "activity"),
    [events, surface]
  )
  const definition = sections[surface]
  const columns: OperatorTableColumn<ActivityRecord>[] = [
    {
      id: "name",
      header: "Record",
      cell: (record) => (
        <button
          type="button"
          data-activity-row-kind={surface}
          aria-label={`Open event ${record.latest.event || record.latest.kind}`}
          onClick={() => onSelect(record.key)}
          className="text-left font-medium hover:underline focus-visible:outline-ring"
        >
          {record.latest.tool ||
            record.latest.event ||
            record.latest.message ||
            record.latest.kind}
        </button>
      ),
      sortValue: (record) =>
        record.latest.tool || record.latest.event || record.latest.kind,
    },
    {
      id: "message",
      header: "Message",
      cell: (record) => {
        const message = activityMessage(record.latest)
        return (
          <span
            className="block max-w-lg truncate text-muted-foreground"
            title={message}
          >
            {message}
          </span>
        )
      },
    },
    {
      id: surface === "activity" ? "type" : "status",
      header: surface === "runtime" ? "Level" : surface === "activity" ? "Type" : "Status",
      cell: (record) => (
        <StateBadge value={filterValue(record.latest, surface)} />
      ),
      sortValue: (record) => filterValue(record.latest, surface),
    },
    ...(surface === "activity"
      ? [{
          id: "status",
          header: "Status",
          cell: (record: ActivityRecord) => (
            <StateBadge value={activityStatus(record.latest)} />
          ),
          sortValue: (record: ActivityRecord) => activityStatus(record.latest),
        }]
      : []),
    {
      id: "time",
      header: "Time",
      cell: (record) => (
        <span className="text-xs whitespace-nowrap text-muted-foreground">
          {formatUserTime(record.latest.time, {
            variant: "dateTimeWithSeconds",
          })}
        </span>
      ),
      sortValue: (record) => record.latest.time,
    },
  ]
  const filters = useMemo(
    () =>
      [
        ...new Set(
          records
            .map((record) => filterValue(record.latest, surface))
            .filter(Boolean)
        ),
      ].sort(),
    [records, surface]
  )
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase()
    return records
      .filter((record) => {
        if (filter !== "all" && filterValue(record.latest, surface) !== filter)
          return false
        return (
          !query ||
          record.steps.some((event) =>
            [
              event.event,
              event.kind,
              event.message,
              activityMessage(event),
              event.tool,
              event.call_id,
              event.execution_id,
              event.completion_id,
              event.source,
              event.method,
              event.workspace_id,
            ].some((field) => field?.toLowerCase().includes(query))
          )
        )
      })
  }, [records, search, filter, surface])
  const selected = selectedKey
    ? records.find((record) => record.key === selectedKey)
    : undefined

  return (
    <div
      data-activity-explorer
      data-activity-surface={surface}
      className={cn(
        "grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] gap-4 overflow-hidden",
        selectedKey &&
          "@min-[56rem]/activity:grid-cols-[minmax(0,1.2fr)_minmax(24rem,0.8fr)]"
      )}
    >
      <Card
        data-activity-event-list
        data-desktop-list-pane
        size="sm"
        className={cn(
          "flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden py-0",
          selectedKey && "hidden @min-[56rem]/activity:flex"
        )}
      >
        <CardHeader className="shrink-0 gap-3 border-b py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
              <definition.Icon className="size-4 text-muted-foreground" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <CardTitle>{definition.title}</CardTitle>
              <CardDescription>{definition.description}</CardDescription>
            </div>
            <Badge variant="outline">{records.length} entries</Badge>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="relative min-w-36 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search event logs"
                placeholder="Search events…"
                className="pl-9"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value)
                  setPage(1)
                }}
              />
            </div>
            <Select value={filter} onValueChange={(value) => {
              setFilter(value)
              setPage(1)
            }}>
              <SelectTrigger
                aria-label={`Filter event ${definition.filterTitle}`}
                className="w-32"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">
                    All {definition.filterTitle}s
                  </SelectItem>
                  {filters.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="flex min-h-0 flex-1 flex-col p-0">
          {loading && events.length === 0 ? (
            <div className="flex flex-col gap-3 p-4">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : (
            <ScrollArea
              data-activity-event-scroll
              className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
            >
              <OperatorDataTable
                rows={visible}
                columns={columns}
                getRowId={(record) => record.key}
                selectedId={selectedKey ?? undefined}
                onRowClick={(record) => onSelect(record.key)}
                ariaLabel={`${definition.title} records`}
                emptyMessage={
                  records.length ? "No matching events" : "No recorded events"
                }
                pagination={{
                  mode: paginationMode,
                  onModeChange: (mode) => {
                    setPaginationMode(mode)
                    setPage(1)
                  },
                  pageSize,
                  onPageSizeChange: (size) => {
                    setPageSize(size)
                    setPage(1)
                  },
                  page,
                  onPageChange: setPage,
                  totalLoaded: visible.length,
                  hasMore: canLoadMore,
                  loading,
                  onLoadMore,
                  historyNotice,
                }}
                dense
              />
              {visible.length === 0 &&
                records.length > 0 &&
                (search || filter !== "all") && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearch("")
                      setFilter("all")
                      setPage(1)
                    }}
                  >
                    <FilterX data-icon="inline-start" /> Clear filters
                  </Button>
                )}
            </ScrollArea>
          )}
        </CardContent>
      </Card>
      {selectedKey ? (
        <ActivityEventDetail
          key={JSON.stringify([selectedKey, runtimeBindingKey])}
          record={selected}
          surface={surface}
          onClose={() => onSelect(null)}
          readCallDetail={
            surface === "tools" || surface === "activity"
              ? readCallDetail
              : undefined
          }
          cancelCall={
            surface === "tools" || surface === "activity"
              ? cancelCall
              : undefined
          }
        />
      ) : null}
    </div>
  )
}
