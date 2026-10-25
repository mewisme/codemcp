import { ArrowDown, ArrowUp, ArrowUpDown, Columns3, Rows3 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type {
  KeyboardEvent,
  MouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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

interface OperatorDataTableProps<T> {
  rows: T[]
  columns: OperatorTableColumn<T>[]
  getRowId: (row: T) => string
  ariaLabel: string
  selectedId?: string
  onRowClick?: (row: T) => void
  emptyMessage?: string
  dense?: boolean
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

export function OperatorDataTable<T>({
  rows,
  columns,
  getRowId,
  ariaLabel,
  selectedId,
  onRowClick,
  emptyMessage = "No matching records.",
  dense = false,
}: OperatorDataTableProps<T>) {
  const [sort, setSort] = useState<{ id: string; direction: "asc" | "desc" } | null>(null)
  const [hidden, setHidden] = useState<string[]>([])
  const [compact, setCompact] = useState(dense)
  const [widths, setWidths] = useState<Record<string, number>>({})
  const resizeCleanup = useRef<() => void>(() => {})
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
          {shownRows.length} loaded {shownRows.length === 1 ? "record" : "records"}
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
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        <Table aria-label={ariaLabel} className="min-w-max table-fixed text-xs">
          <TableHeader className="sticky top-0 z-10 bg-muted/60 backdrop-blur-sm">
            <TableRow className="hover:bg-transparent">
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
            {shownRows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={visibleColumns.length} className="h-36 text-center text-sm text-muted-foreground">
                  {emptyMessage}
                </TableCell>
              </TableRow>
            ) : (
              shownRows.map((row) => {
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
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
