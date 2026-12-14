// A host `grid` block drawn with the Dice UI data table (TanStack Table v9). The host sends words and rows; this file adds
// reading aids only (search, filters, sort, columns, pages) over rows the page already holds. It never fetches, never decides
// what a person may do (a row button is the host's button: press() sends exactly what the host described), and never claims
// more rows than it holds: the text says "loaded" because a grid may be only the newest window of a longer history.
//
// State boundary (decided, not left to default): the table state (search, filters, sort, page, page size, hidden columns) lives
// in memory in the component, not in the URL. Dice UI's hook keeps it in the query string with nuqs. A Webview has no address
// of its own (it is a frame the editor owns and restores), history entries and the URL would carry search words, and two tables
// on one page would share one query string. use-data-table.ts therefore keeps the same state shape with useState, one state per
// table instance; nuqs is used only for its pure parsers (nuqs/server), no adapter and no window.location access.
// The state belongs to the table (tableKey: label + column heads): a snapshot with new rows keeps it, another table does not
// inherit it. It is never written to localStorage or the editor's webview state.
//
// Row selection is deliberately absent: the host offers no operation on several rows, so a checkbox column would be decoration.
// "Selected" here is the host's own (GridRow.selected, the row whose details are open); it is drawn and marked aria-current.
import * as React from "react";
import { useDataTable } from "@/hooks/use-data-table";
import { DataTable } from "@/components/data-table/data-table";
import { DataTablePagination } from "@/components/data-table/data-table-pagination";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { tr } from "@/lib/i18n";
import type { ReactTable, Row } from "@tanstack/react-table";
import type { DataTableFeatures } from "@/lib/data-table-features";
import type { Block, GridRow } from "@/ui/presentation/blocks";
import { buildColumns } from "./grid-columns";
import { GridCards } from "./grid-cards";
import { ACTIONS_COLUMN, clampPageIndex, columnIdOf, DEFAULT_PAGE_SIZE, PAGE_SIZES, planGrid, summarizeRows, tableKey } from "./grid-model";
import { GridToolbar } from "./grid-toolbar";
import { useWidthBand } from "./use-width-band";

type GridBlockData = Extract<Block, { t: "grid" }>;

/** Below 28rem (the container's own width) columns cannot stay legible: rows stack as cards. From 40rem the identity and action columns stay in view while the rest scrolls. */
const BANDS = [448, 640] as const;

const markedRow = (row: Row<DataTableFeatures, GridRow>): string | undefined => (row.original.selected === true ? "bg-accent" : undefined);

export function GridBlock({ b }: { b: GridBlockData }) {
  if (b.rows.length === 0) {
    return (
      <Empty className="border" role="status">
        <EmptyHeader>
          <EmptyTitle>{b.empty?.title ?? tr("Nothing to list")}</EmptyTitle>
          <EmptyDescription>{b.empty?.text ?? b.label}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return <GridTable key={tableKey(b)} b={b} />;
}

function RowsSummary({ table, loaded }: { table: ReactTable<DataTableFeatures, GridRow, unknown>; loaded: number }) {
  return (
    <table.Subscribe selector={(s) => ({ pageIndex: s.pagination.pageIndex, pageSize: s.pagination.pageSize, matching: table.getRowCount() })}>
      {({ pageIndex, pageSize, matching }) => {
        const s = summarizeRows(loaded, matching, pageIndex, pageSize);
        const paged = matching > pageSize;
        const text = matching === 0
          ? tr("No loaded row matches")
          : paged
            ? (s.filtered ? tr("Showing {0}-{1} of {2} matching rows ({3} loaded)", s.from, s.to, matching, loaded) : tr("Showing {0}-{1} of {2} loaded rows", s.from, s.to, matching))
            : s.filtered
              ? tr("Showing {0} of {1} loaded rows", matching, loaded)
              : loaded === 1 ? tr("Showing 1 loaded row") : tr("Showing {0} loaded rows", loaded);
        return <span>{text}</span>;
      }}
    </table.Subscribe>
  );
}

function GridTable({ b }: { b: GridBlockData }) {
  const wrap = React.useRef<HTMLDivElement>(null);
  const band = useWidthBand(wrap, BANDS);
  const stacked = band === 0;
  const pinned = band >= 2;

  const plan = planGrid(b);
  const nowrap = b.nowrap === true;
  // The columns are rebuilt only when what they show changes (heads, kinds of filters, options, sizes), not on every snapshot.
  const signature = JSON.stringify([plan.columns, plan.hasActions, plan.actionsSize, nowrap]);
  const columns = React.useMemo(() => buildColumns(plan, nowrap), [signature]);

  const { table } = useDataTable<GridRow>({
    data: b.rows,
    columns,
    getRowId: (_row, index) => plan.ids[index] ?? String(index),
    config: { id: tableKey(b), enableGlobalFilter: plan.search, defaultPageSize: DEFAULT_PAGE_SIZE, pageSizeOptions: [...PAGE_SIZES] },
  });

  React.useEffect(() => {
    table.setColumnPinning(pinned ? { start: [columnIdOf(0)], end: plan.hasActions ? [ACTIONS_COLUMN] : [] } : { start: [], end: [] });
  }, [table, pinned, plan.hasActions]);

  // A filter with no control left to clear it (the rows shrank below what offers filters) must not keep hiding rows.
  const canFilter = plan.search || plan.columns.some((c) => c.filter !== "none");
  React.useEffect(() => {
    if (canFilter) return;
    table.resetColumnFilters(true);
    table.resetGlobalFilter(true);
  }, [table, canFilter]);

  // Rows can shrink between snapshots: never stay on a page that no longer exists.
  const matching = table.getRowCount();
  React.useEffect(() => {
    const { pageIndex, pageSize } = table.atoms.pagination.get();
    const next = clampPageIndex(pageIndex, matching, pageSize);
    if (next !== pageIndex) table.setPageIndex(next);
  });

  const summary = <RowsSummary table={table} loaded={b.rows.length} />;
  const collapsed = stacked;
  return (
    <div ref={wrap} data-slot="grid-block" className={`@container/grid flex w-full min-w-0 flex-col gap-2 ${b.compact === true ? "[&_td]:align-top" : ""}`}>
      {plan.toolbar ? <GridToolbar table={table} plan={plan} collapsed={collapsed} label={b.label} /> : null}
      {stacked ? (
        <>
          <GridCards table={table} label={b.label} emptyText={tr("No loaded row matches")} />
          {plan.pagination ? <DataTablePagination table={table}>{summary}</DataTablePagination> : <div className="p-1 text-xs text-muted-foreground">{summary}</div>}
        </>
      ) : (
        <DataTable table={table} regionLabel={b.label} pagination={plan.pagination} summary={summary} emptyText={tr("No loaded row matches")} rowClassName={markedRow} />
      )}
    </div>
  );
}
