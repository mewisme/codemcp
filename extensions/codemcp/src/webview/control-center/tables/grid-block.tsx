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
import { t } from "@/lib/i18n";
import type { ReactTable, Row } from "@tanstack/react-table";
import type { DataTableFeatures } from "@/lib/data-table-features";
import type { Button } from "@/ui/presentation/actions";
import { Button as UiButton } from "@/components/ui/button";
import type { Block, GridRow } from "@/ui/presentation/blocks";
import { press } from "@/components/app/press";
import { GridCards } from "./grid-cards";
import { buildColumns } from "./grid-columns";
import { clampPageIndex, DEFAULT_PAGE_SIZE, PAGE_SIZES, placeRow, planGrid, REMOTE_MAX_ROWS, summarizeRows, tableKey } from "./grid-model";
import { GridToolbar } from "./grid-toolbar";
import { focusRow, WantedRow } from "../row-focus";
import { useWidthBand } from "./use-width-band";

type GridBlockData = Extract<Block, { t: "grid" }>;

/** The toolbar folds its filters below this container width. */
const BANDS = [640] as const;

const markedRow = (row: Row<DataTableFeatures, GridRow>): string | undefined => (row.original.selected === true ? "bg-accent" : undefined);

export function GridBlock({ b }: { b: GridBlockData }) {
  if (b.rows.length === 0) {
    return (
      <Empty className="border" role="status">
        <EmptyHeader>
          <EmptyTitle>{b.empty?.title ?? t("web.tables.grid_block.nothing_to_list")}</EmptyTitle>
          <EmptyDescription>{b.empty?.text ?? b.label}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return <GridTable key={tableKey(b)} b={b} />;
}

const PENDING = "__pending:";

/** Asks the host for more rows while the page on screen reaches past the rows it has; asks again as each batch arrives. */
function LazyRows({ table, loaded, total, more }: { table: ReactTable<DataTableFeatures, GridRow, unknown>; loaded: number; total: number; more: Button }) {
  return (
    <table.Subscribe selector={(s) => (s.pagination.pageIndex + 1) * s.pagination.pageSize > loaded && loaded < total}>
      {(needed) => <AskForRows needed={needed} loaded={loaded} more={more} />}
    </table.Subscribe>
  );
}

function AskForRows({ needed, loaded, more }: { needed: boolean; loaded: number; more: Button }) {
  React.useEffect(() => { if (needed) press(more); }, [needed, loaded]);
  return null;
}

function RowsSummary({ table, loaded, remote }: { table: ReactTable<DataTableFeatures, GridRow, unknown>; loaded: number; remote: boolean }) {
  return (
    <table.Subscribe selector={(s) => ({ pageIndex: s.pagination.pageIndex, pageSize: s.pagination.pageSize, matching: table.getRowCount() })}>
      {({ pageIndex, pageSize, matching }) => {
        const s = summarizeRows(loaded, matching, pageIndex, pageSize);
        if (remote) return <span>{t("web.tables.grid_block.showing_range_of_total", { from: s.from, value: s.to, total: matching })}</span>;
        const paged = matching > pageSize;
        // Every row shown, nothing filtered: there is nothing to say.
        if (matching > 0 && !paged && !s.filtered) return null;
        const text = matching === 0
          ? t("web.tables.grid_block.no_loaded_row_matches")
          : paged
            ? (s.filtered ? t("web.tables.grid_block.showing_of_matching_rows_loaded", { from: s.from, value: s.to, matching, loaded }) : t("web.tables.grid_block.showing_of_loaded_rows_2", { from: s.from, value: s.to, matching }))
            : t("web.tables.grid_block.showing_of_loaded_rows", { matching, loaded });
        return <span>{text}</span>;
      }}
    </table.Subscribe>
  );
}

function GridTable({ b }: { b: GridBlockData }) {
  const wrap = React.useRef<HTMLDivElement>(null);
  const collapsed = useWidthBand(wrap, BANDS) === 0;

  const plan = planGrid(b);
  // Columns are never squeezed past reading or scrolled sideways: a container too narrow for them gets cards.
  const floors = React.useMemo(() => [plan.floor], [plan.floor]);
  const cards = useWidthBand(wrap, floors) === 0;
  const loaded = b.rows.length;
  // The columns are rebuilt only when what they show changes (heads, kinds of filters, options, sizes), not on every snapshot.
  const signature = JSON.stringify([plan.columns, plan.hasActions, plan.actionsSize]);
  const columns = React.useMemo(() => buildColumns(plan), [signature]);

  // A remote list is drawn with an empty row for each call not loaded yet, so the pager counts every page that exists.
  const remote = b.remote;
  const data = React.useMemo(() => {
    if (remote === undefined) return b.rows;
    const missing = Math.max(0, Math.min(remote.total, REMOTE_MAX_ROWS) - b.rows.length);
    return [...b.rows, ...Array.from({ length: missing }, (_, i): GridRow => ({ id: `${PENDING}${i}`, cells: [{ text: "…" }] }))];
  }, [b.rows, remote?.total]);

  const { table } = useDataTable<GridRow>({
    data,
    columns,
    getRowId: (_row, index) => plan.ids[index] ?? `${PENDING}${index}`,
    config: { id: tableKey(b), enableGlobalFilter: plan.search, defaultPageSize: b.pagination === false ? Math.max(DEFAULT_PAGE_SIZE, b.rows.length) : DEFAULT_PAGE_SIZE, pageSizeOptions: [...PAGE_SIZES] },
  });

  // Rows the host hides by default start filtered out; once the person changes the filter it is theirs.
  const startedFilter = React.useRef(false);
  React.useEffect(() => {
    if (startedFilter.current || plan.defaultFilter === undefined) return;
    startedFilter.current = true;
    table.getColumn(plan.defaultFilter.id)?.setFilterValue(plan.defaultFilter.values);
  }, [table, plan.defaultFilter]);

  // A filter with no control left to clear it (the rows shrank below what offers filters) must not keep hiding rows.
  const canFilter = plan.search || plan.columns.some((c) => c.filter !== "none");
  React.useEffect(() => {
    if (canFilter) return;
    // Reset only what is set: an unconditional reset sets state on every mount and re-renders the table into a loop.
    if (table.atoms.columnFilters.get().length > 0) table.resetColumnFilters(true);
    const search = table.atoms.globalFilter.get();
    if (search !== undefined && search !== "") table.resetGlobalFilter(true);
  }, [table, canFilter]);

  // Inventories without pagination show every host-supplied row, including rows
  // added by a live snapshot after the table initially mounted.
  React.useEffect(() => {
    if (b.pagination !== false) return;
    const size = Math.max(DEFAULT_PAGE_SIZE, b.rows.length);
    if (table.atoms.pagination.get().pageSize !== size) table.setPageSize(size);
  }, [table, b.pagination, b.rows.length]);

  // The row the host asks for is brought onto the page being shown; filters stay as the person set them.
  // A row the filters hide is announced, with one press that clears them.
  const wanted = React.useContext(WantedRow);
  const [hidden, setHidden] = React.useState<string>();
  const place = (id: string) => placeRow(table.getCoreRowModel().rows, table.getPrePaginatedRowModel().rows, id, table.atoms.pagination.get().pageSize);
  React.useEffect(() => {
    if (wanted === undefined) return;
    const at = place(wanted.row);
    setHidden(at === "filtered" ? wanted.row : undefined);
    if (typeof at === "object") table.setPageIndex(at.page);
  }, [table, wanted?.seq]);
  const reveal = (id: string): void => {
    setHidden(undefined);
    table.resetColumnFilters(true);
    table.resetGlobalFilter(true);
    const at = place(id);
    if (typeof at !== "object") return;
    table.setPageIndex(at.page);
    requestAnimationFrame(() => focusRow(document, id));
  };

  // Rows can shrink between snapshots: never stay on a page that no longer exists.
  const matching = table.getRowCount();
  React.useEffect(() => {
    const { pageIndex, pageSize } = table.atoms.pagination.get();
    const next = clampPageIndex(pageIndex, matching, pageSize);
    if (next !== pageIndex) table.setPageIndex(next);
  });

  const summary = <RowsSummary table={table} loaded={b.rows.length} remote={remote !== undefined} />;
  return (
    <div ref={wrap} data-slot="grid-block" className={`cc-grid-block @container/grid flex w-full min-w-0 flex-col gap-2 ${b.compact === true ? "[&_td]:align-top" : ""}`}>
      {hidden !== undefined && place(hidden) === "filtered" ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t("web.tables.grid_block.saved_row_hidden")}</span>
          <UiButton type="button" size="sm" variant="outline" onClick={() => reveal(hidden)}>{t("web.tables.grid_block.show_saved_row")}</UiButton>
        </div>
      ) : null}
      {plan.toolbar ? <GridToolbar table={table} plan={plan} collapsed={collapsed || cards} label={b.label} /> : null}
      {remote !== undefined ? <LazyRows table={table} loaded={loaded} total={Math.min(remote.total, REMOTE_MAX_ROWS)} more={remote.more} /> : null}
      {cards ? (
        <>
          <GridCards table={table} label={b.label} emptyText={t("web.tables.grid_block.no_loaded_row_matches")} />
          {b.pagination ?? plan.pagination
            ? <DataTablePagination table={table}>{summary}</DataTablePagination>
            : <div className="p-1 text-xs text-muted-foreground">{summary}</div>}
        </>
      ) : (
        <DataTable table={table} regionLabel={b.label} pagination={b.pagination ?? plan.pagination} summary={summary}
          emptyText={t("web.tables.grid_block.no_loaded_row_matches")} rowClassName={markedRow} />
      )}
    </div>
  );
}