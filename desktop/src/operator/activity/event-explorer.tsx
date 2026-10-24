import { cn } from "cn"
import {
  Activity,
  CheckCheck,
  ChevronRight,
  Clock3,
  FileText,
  FilterX,
  LoaderCircle,
  ScrollText,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react"
import { useMemo, useState } from "react"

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
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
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

function EntryRow({
  record,
  surface,
  selected,
  onSelect,
}: {
  record: ActivityRecord
  surface: ActivitySurface
  selected: boolean
  onSelect: () => void
}) {
  const event = record.latest
  const status = activityStatus(event)
  const { Icon } = sections[surface]
  const label =
    surface === "tools"
      ? event.tool || record.first.tool || "Unnamed tool"
      : surface === "executions"
        ? event.execution_id || "Execution"
        : surface === "completions"
          ? event.completion_id || "Completion"
          : surface === "activity"
            ? event.event || event.kind
            : event.event || event.component || event.kind

  return (
    <Item
      asChild
      size="sm"
      variant="default"
      className={cn(
        "w-full max-w-full min-w-0 overflow-hidden rounded-md p-0 hover:bg-muted/60",
        selected && "desktop-selected-surface"
      )}
    >
      <button
        type="button"
        data-activity-row-kind={surface}
        aria-label={`Open event ${event.event || event.kind}`}
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className="flex w-full max-w-full min-w-0 items-center gap-3 px-3 py-3 text-left"
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
          {surface === "tools" && status === "running" ? (
            <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
          ) : surface === "runtime" && /error/i.test(event.level) ? (
            <FileText className="size-4 text-destructive" />
          ) : (
            <Icon className="size-4 text-muted-foreground" />
          )}
        </div>
        <ItemContent className="min-w-0 overflow-hidden">
          {surface === "activity" ? (
            <>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge variant="outline">{event.kind}</Badge>
                {event.phase ? (
                  <Badge variant="secondary">{event.phase}</Badge>
                ) : null}
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {formatUserTime(event.time, {
                    variant: "dateTimeWithSeconds",
                  })}
                </span>
              </div>
              <ItemTitle className="w-full min-w-0">
                <span className="min-w-0 flex-1 truncate">{label}</span>
              </ItemTitle>
              <ItemDescription className="block w-full min-w-0 truncate">
                {[event.method, event.tool, event.source, event.message]
                  .filter(Boolean)
                  .join(" · ") || "Activity transition"}
              </ItemDescription>
            </>
          ) : (
            <>
              <ItemTitle className="w-full min-w-0">
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {surface === "tools" ? <StateBadge value={status} /> : null}
              </ItemTitle>
              <ItemDescription className="block w-full min-w-0 truncate">
                {surface === "tools"
                  ? [event.call_id, event.source, event.method]
                      .filter(Boolean)
                      .join(" · ") || "Tool invocation"
                  : surface === "executions"
                    ? event.event || "Command execution"
                    : surface === "completions"
                      ? event.event || "Agent completion"
                      : event.message || "No message"}
              </ItemDescription>
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Clock3 className="size-3 shrink-0" />
                <span className="truncate">
                  {formatUserTime(event.time, {
                    variant: "dateTimeWithSeconds",
                  })}
                </span>
                {surface !== "tools" ? (
                  <StateBadge value={filterValue(event, surface)} />
                ) : null}
                {surface === "tools" && event.duration_ms != null ? (
                  <span className="font-mono tabular-nums">
                    {event.duration_ms} ms
                  </span>
                ) : null}
                {surface === "runtime" && event.component ? (
                  <span className="truncate font-mono">{event.component}</span>
                ) : null}
              </div>
            </>
          )}
        </ItemContent>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </Item>
  )
}

export function ActivityEventExplorer({
  events,
  visibleLimit,
  loading,
  canLoadMore,
  onLoadMore,
  selectedKey,
  onSelect,
  surface = "runtime",
  readCallDetail,
}: {
  events: ActivityEvent[]
  visibleLimit: number
  loading: boolean
  canLoadMore: boolean
  onLoadMore: () => void
  selectedKey: string | null
  onSelect: (key: string | null) => void
  surface?: ActivitySurface
  readCallDetail?: (callId: string, workspaceId: string) => Promise<unknown>
}) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState("all")
  // General activity is a transition feed; Tool Calls are invocation records.
  const records = useMemo(
    () =>
      activityRecords(events, surface !== "runtime" && surface !== "activity"),
    [events, surface]
  )
  const definition = sections[surface]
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
    return records.slice(0, visibleLimit).filter((record) => {
      if (filter !== "all" && filterValue(record.latest, surface) !== filter)
        return false
      return (
        !query ||
        record.steps.some((event) =>
          [
            event.event,
            event.kind,
            event.message,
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
  }, [records, search, filter, visibleLimit, surface])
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
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <Select value={filter} onValueChange={setFilter}>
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
              {visible.length ? (
                <ItemGroup className="w-full max-w-full min-w-0 gap-1 p-2">
                  {visible.map((record) => (
                    <EntryRow
                      key={record.key}
                      record={record}
                      surface={surface}
                      selected={selectedKey === record.key}
                      onSelect={() => onSelect(record.key)}
                    />
                  ))}
                </ItemGroup>
              ) : (
                <Empty className="min-h-52">
                  <EmptyHeader>
                    <EmptyTitle>
                      {records.length
                        ? "No matching events"
                        : "No recorded events"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {records.length
                        ? "Try a different search or filter."
                        : `New ${definition.title.toLowerCase()} will appear here.`}
                    </EmptyDescription>
                  </EmptyHeader>
                  {records.length && (search || filter !== "all") ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSearch("")
                        setFilter("all")
                      }}
                    >
                      <FilterX data-icon="inline-start" />
                      Clear filters
                    </Button>
                  ) : null}
                </Empty>
              )}
            </ScrollArea>
          )}
        </CardContent>
        <div className="flex shrink-0 items-center justify-between gap-2 border-t px-4 py-3">
          <span className="text-xs text-muted-foreground">
            {visible.length} shown
          </span>
          {canLoadMore ? (
            <Button
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={onLoadMore}
            >
              Show older events
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">Latest first</span>
          )}
        </div>
      </Card>
      {selectedKey ? (
        <ActivityEventDetail
          key={selectedKey}
          record={selected}
          surface={surface}
          onClose={() => onSelect(null)}
          readCallDetail={
            surface === "tools" || surface === "activity"
              ? readCallDetail
              : undefined
          }
        />
      ) : null}
    </div>
  )
}
