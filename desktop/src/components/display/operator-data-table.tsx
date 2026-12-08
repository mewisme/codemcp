"use no memo"

import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowDown, ArrowUp, ArrowUpDown, Columns3, Rows3 } from "lucide-react"
import type {
  KeyboardEvent,
  MouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { cn } from "@/lib/utils"

export interface OperatorTableColumn<T> {
  id: string
  header: string
  cell: (row: T) => ReactNode
  sortValue?: (row: T) => string | number | undefined
  className?: string
  width?: string
}

export interface OperatorTablePagination {
  mode: "infinite" | "pages"
  onModeChange: (mode: "infinite" | "pages") => void
  pageSize: number
  onPageSizeChange: (size: number) => void
  page: number
  onPageChange: (page: number) => void
  totalLoaded: number
  hasMore: boolean
  loading: boolean
  onLoadMore: () => void
  historyNotice?: string
}

interface OperatorDataTableProps<T> {
  rows: T[]
  columns: OperatorTableColumn<T>[]
  getRowId: (row: T) => string
  ariaLabel: string
  selectedId?: string
  onRowClick?: (row: T) => void
  emptyMessage?: string
  dense?: boolean
  pagination?: OperatorTablePagination
}

function valueComparison(
  left: string | number | undefined,
  right: string | number | undefined
) {
  if (left === undefined) return right === undefined ? 0 : 1
  if (right === undefined) return -1
  if (typeof left === "number" && typeof right === "number") return left - right
  return String(left).localeCompare(String(right), undefined, {
    numeric: true,
    sensitivity: "base",
  })
}

/** ScrollArea viewports enclosing the table, innermost first. */
function scrollViewports(start: HTMLElement | null): HTMLElement[] {
  const viewports: HTMLElement[] = []
  let viewport = start?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
  while (viewport) {
    viewports.push(viewport)
    viewport = viewport.parentElement?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
  }
  return viewports
}

export function OperatorDataTable<T>({
  rows,
  columns,
  getRowId,
  ariaLabel,
  selectedId,
  onRowClick,
  emptyMessage = "No matching records.",
  dense = false,
  pagination,
}: OperatorDataTableProps<T>) {
  const [sort, setSort] = useState<{ id: string; direction: "asc" | "desc" } | null>(null)
  const [hidden, setHidden] = useState<string[]>([])
  const [compact, setCompact] = useState(dense)
  const [widths, setWidths] = useState<Record<string, number>>({})
  const resizeCleanup = useRef<() => void>(() => {})
  const scrollElement = useRef<HTMLDivElement | null>(null)
  const requestedAtCount = useRef<number | null>(null)
  const observedLoading = useRef(false)
  const pendingPage = useRef<number | null>(null)
  useEffect(() => () => resizeCleanup.current(), [])
  const visibleColumns = columns.filter((column) => !hidden.includes(column.id))
  const shownRows = useMemo(() => {
    if (!sort) return rows
    const column = columns.find((candidate) => candidate.id === sort.id)
    if (!column?.sortValue) return rows
    return [...rows].sort((left, right) => {
      const result = valueComparison(column.sortValue!(left), column.sortValue!(right))
      return sort.direction === "asc" ? result : -result
    })
  }, [rows, columns, sort])
  const pageSize = pagination?.pageSize && pagination.pageSize > 0 ? pagination.pageSize : 25
  const currentPage = Math.max(1, pagination?.page ?? 1)
  const pageCount = Math.max(1, Math.ceil(shownRows.length / pageSize))
  const renderedRows = pagination?.mode === "pages"
    ? shownRows.slice((currentPage - 1) * pageSize, currentPage * pageSize)
    : shownRows
  // React Compiler is opted out above; TanStack Virtual returns non-memoizable functions.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: renderedRows.length,
    getScrollElement: () => {
      const viewports = scrollViewports(scrollElement.current)
      return viewports.find((viewport) => viewport.scrollHeight > viewport.clientHeight) ??
        viewports[0] ?? scrollElement.current
    },
    estimateSize: () => compact ? 32 : 44,
    overscan: 12,
    enabled: pagination?.mode === "infinite" && renderedRows.length > 300,
  })
  const virtualRows = rowVirtualizer.getVirtualItems()
  const virtualized = pagination?.mode === "infinite" &&
    renderedRows.length > 300 && virtualRows.length > 0
  const displayedRows = virtualized
    ? virtualRows.map((row) => renderedRows[row.index])
    : renderedRows
  const topGap = virtualized ? virtualRows[0].start : 0
  const bottomGap = virtualized
    ? Math.max(0, rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end)
    : 0

  useEffect(() => {
    if (!pagination) return
    if (pagination.loading) observedLoading.current = true
    else if (observedLoading.current) {
      observedLoading.current = false
      requestedAtCount.current = null
    }
    if (requestedAtCount.current !== null && pagination.totalLoaded > requestedAtCount.current) {
      requestedAtCount.current = null
    }
    if (pendingPage.current !== null && shownRows.length >= (pendingPage.current - 1) * pageSize + 1) {
      pagination.onPageChange(pendingPage.current)
      pendingPage.current = null
    }
  }, [pagination, shownRows.length, pageSize])

  const loadMore = useCallback(() => {
    if (!pagination || pagination.loading || !pagination.hasMore || requestedAtCount.current === pagination.totalLoaded) return
    requestedAtCount.current = pagination.totalLoaded
    pagination.onLoadMore()
  }, [pagination])

  useEffect(() => {
    const viewports = scrollViewports(scrollElement.current)
    const onScroll = (event: Event) => {
      if (pagination?.mode !== "infinite") return
      const viewport = event.currentTarget as HTMLElement
      if (viewport.scrollHeight <= 0 || viewport.clientHeight <= 0) return
      if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 160) loadMore()
    }
    for (const viewport of viewports) viewport.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      for (const viewport of viewports) viewport.removeEventListener("scroll", onScroll)
    }
  }, [loadMore, pagination?.mode])

  function nextPage() {
    if (!pagination) return
    const next = currentPage + 1
    if ((next - 1) * pageSize < shownRows.length) {
      pendingPage.current = null
      pagination.onPageChange(next)
    } else if (pagination.hasMore) {
      pendingPage.current = next
      loadMore()
    }
  }

  function updateSort(id: string) {
    setSort((current) =>
      current?.id !== id
        ? { id, direction: "asc" }
        : current.direction === "asc"
          ? { id, direction: "desc" }
          : null
    )
  }

  function beginResize(event: ReactPointerEvent<HTMLElement>, id: string) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    resizeCleanup.current()
    const header = event.currentTarget.closest("th")
    const initial = header?.getBoundingClientRect().width ?? 140
    const start = event.clientX
    const doc = event.currentTarget.ownerDocument
    const resize = (next: globalThis.PointerEvent) => {
      setWidths((current) => ({
        ...current,
        [id]: Math.max(88, Math.min(800, Math.round(initial + next.clientX - start))),
      }))
    }
    const stop = () => {
      doc.removeEventListener("pointermove", resize)
      doc.removeEventListener("pointerup", stop)
      doc.removeEventListener("pointercancel", stop)
      resizeCleanup.current = () => {}
    }
    doc.addEventListener("pointermove", resize)
    doc.addEventListener("pointerup", stop)
    doc.addEventListener("pointercancel", stop)
    resizeCleanup.current = stop
  }

  function actionTarget(target: EventTarget | null) {
    return (
      target instanceof Element &&
      Boolean(target.closest("button, a, input, select, textarea, [role='button']"))
    )
  }

  function selectFromMouse(event: MouseEvent<HTMLTableRowElement>, row: T) {
    if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return
    if (!actionTarget(event.target)) onRowClick?.(row)
  }

  function selectFromKeyboard(event: KeyboardEvent<HTMLTableRowElement>, row: T) {
    if (!onRowClick || actionTarget(event.target)) return
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      onRowClick(row)
    }
  }

  return (
    <div data-operator-data-table className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="text-xs text-muted-foreground tabular-nums">
          {pagination?.totalLoaded ?? shownRows.length} loaded {(pagination?.totalLoaded ?? shownRows.length) === 1 ? "record" : "records"}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={compact ? "Comfortable rows" : "Dense rows"}
            title={compact ? "Comfortable rows" : "Dense rows"}
            onClick={() => setCompact((value) => !value)}
          >
            <Rows3 />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label="Visible columns" title="Visible columns">
                <Columns3 />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Visible columns</DropdownMenuLabel>
              {columns.map((column) => (
                <DropdownMenuCheckboxItem
                  key={column.id}
                  checked={!hidden.includes(column.id)}
                  disabled={!hidden.includes(column.id) && visibleColumns.length === 1}
                  onCheckedChange={(checked) =>
                    setHidden((current) =>
                      checked
                        ? current.filter((id) => id !== column.id)
                        : [...current, column.id]
                    )
                  }
                >
                  {column.header}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <ScrollArea
        scrollbarOrientation="both"
        data-operator-table-scroll
        className="min-h-0 min-w-0 flex-1 [&_[data-slot=table-container]]:overflow-visible"
      >
      <div ref={scrollElement}>
        <Table aria-label={ariaLabel} className="min-w-max table-fixed text-xs">
          <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--border)]">
            <TableRow className="bg-muted/60 hover:bg-muted/60">
              {visibleColumns.map((column) => (
                <TableHead
                  key={column.id}
                  scope="col"
                  style={{ width: widths[column.id] ?? column.width }}
                  className={cn("relative h-9 min-w-24 px-3 text-xs text-muted-foreground", column.className)}
                  aria-sort={
                    sort?.id === column.id
                      ? sort.direction === "asc"
                        ? "ascending"
                        : "descending"
                      : undefined
                  }
                >
                  {column.sortValue ? (
                    <button
                      type="button"
                      className="inline-flex w-full items-center gap-1 text-left hover:text-foreground focus-visible:outline-ring"
                      onClick={() => updateSort(column.id)}
                      aria-label={`Sort by ${column.header}`}
                    >
                      <span className="truncate">{column.header}</span>
                      {sort?.id === column.id
                        ? sort.direction === "asc"
                          ? <ArrowUp className="size-3 shrink-0" />
                          : <ArrowDown className="size-3 shrink-0" />
                        : <ArrowUpDown className="size-3 shrink-0 opacity-40" />}
                    </button>
                  ) : (
                    column.header
                  )}
                  <span
                    role="separator"
                    aria-label={`Resize ${column.header} column`}
                    aria-orientation="vertical"
                    tabIndex={0}
                    className="absolute inset-y-1 right-0 w-1.5 cursor-col-resize rounded-sm hover:bg-border focus-visible:bg-ring"
                    onPointerDown={(event) => beginResize(event, column.id)}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                      event.preventDefault()
                      const initial = event.currentTarget.closest("th")?.getBoundingClientRect().width ?? 140
                      setWidths((current) => ({
                        ...current,
                        [column.id]: Math.max(
                          88,
                          Math.min(800, Math.round(initial + (event.key === "ArrowRight" ? 16 : -16)))
                        ),
                      }))
                    }}
                  />
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {topGap > 0 && (
              <TableRow aria-hidden="true" className="hover:bg-transparent">
                <TableCell colSpan={visibleColumns.length} style={{ height: topGap, padding: 0, border: 0 }} />
              </TableRow>
            )}
            {renderedRows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={visibleColumns.length} className="h-36 text-center text-sm text-muted-foreground">
                  {emptyMessage}
                </TableCell>
              </TableRow>
            ) : (
              displayedRows.map((row) => {
                const rowId = getRowId(row)
                return (
                  <TableRow
                    key={rowId}
                    data-operator-row-id={rowId}
                    data-state={selectedId === rowId ? "selected" : undefined}
                    aria-selected={selectedId === rowId}
                    tabIndex={onRowClick ? 0 : undefined}
                    onClick={(event) => selectFromMouse(event, row)}
                    onKeyDown={(event) => selectFromKeyboard(event, row)}
                    className={cn(
                      "group/row",
                      onRowClick && "cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      selectedId === rowId && "bg-accent/60"
                    )}
                  >
                    {visibleColumns.map((column) => (
                      <TableCell
                        key={column.id}
                        className={cn(
                          "max-w-96 min-w-24 overflow-hidden px-3 text-xs",
                          compact ? "h-8 py-1" : "h-11 py-2",
                          column.className
                        )}
                      >
                        <div className="min-w-0 truncate">{column.cell(row)}</div>
                      </TableCell>
                    ))}
                  </TableRow>
                )
              })
            )}
            {bottomGap > 0 && (
              <TableRow aria-hidden="true" className="hover:bg-transparent">
                <TableCell colSpan={visibleColumns.length} style={{ height: bottomGap, padding: 0, border: 0 }} />
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      </ScrollArea>
      {pagination && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-2">
            <Select value={pagination.mode} onValueChange={(value) => {
              pendingPage.current = null
              requestedAtCount.current = null
              pagination.onModeChange(value as "infinite" | "pages")
            }}>
              <SelectTrigger size="sm" aria-label="Pagination mode" className="w-36"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="infinite">Infinite scroll</SelectItem>
                <SelectItem value="pages">Pages</SelectItem>
              </SelectContent>
            </Select>
            {pagination.historyNotice && <span role="status">{pagination.historyNotice}</span>}
          </div>
          {pagination.mode === "pages" ? (
            <div className="flex items-center gap-2">
              <Select value={String(pageSize)} onValueChange={(value) => pagination.onPageSizeChange(Number(value))}>
                <SelectTrigger size="sm" aria-label="Rows per page" className="w-20"><SelectValue /></SelectTrigger>
                <SelectContent>{[25, 50, 100].map((size) => <SelectItem key={size} value={String(size)}>{size}</SelectItem>)}</SelectContent>
              </Select>
              <span className="tabular-nums">Page {currentPage} of {pageCount}{pagination.hasMore ? "+" : ""}</span>
              <Button size="sm" variant="outline" disabled={currentPage <= 1} onClick={() => { pendingPage.current = null; pagination.onPageChange(currentPage - 1) }}>Previous</Button>
              <Button size="sm" variant="outline" disabled={pagination.loading || (currentPage >= pageCount && !pagination.hasMore)} onClick={nextPage}>Next</Button>
            </div>
          ) : (
            <Button size="sm" variant="outline" onClick={loadMore} disabled={!pagination.hasMore || pagination.loading}>
              {pagination.loading ? "Loading…" : pagination.hasMore ? "Load older" : "All loaded"}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
