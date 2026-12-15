"use client";

import { contains } from "@/lib/headless";
import { t } from "@/lib/i18n";
import {
  type Cell,
  type Column,
  type ColumnPinningPosition,
  FlexRender,
  type Header,
  type ReactTable,
  type Row,
  type RowData,
  Subscribe,
  type TableState,
} from "@tanstack/react-table";
import { cn } from "cn";
import * as React from "react";

import type { DataTableFeatures } from "@/lib/data-table-features";

import {
  getAriaSort,
  getColumnPinningStyle,
  getColumnSizingStyle,
  getResultStatusText,
  getVisibleSelectedRows,
} from "@/lib/data-table-utils";
import { DataTablePagination } from "@/components/data-table/data-table-pagination";
import { useDirection } from "@/components/ui/direction";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const RESULT_STATUS_DELAY_MS = 500;

interface DataTableProps<
  TData extends RowData,
> extends React.ComponentProps<"div"> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
  actionBar?: React.ReactNode;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  stickyHeader?: boolean;
  /** Name of the scrollable region around the table (a keyboard-focusable region needs one). */
  regionLabel?: string;
  /** Pagination controls under the table; off for short lists. */
  pagination?: boolean;
  /** Text at the start of the pagination row (what is shown, how many rows). */
  summary?: React.ReactNode;
  /** Shown instead of the rows when no row matches. */
  emptyText?: string;
  /** Extra classes of a body row (a row the host marked, for one). Keep the function's identity stable: rows are memoised. */
  rowClassName?: (row: Row<DataTableFeatures, TData>) => string | undefined;
}

export function DataTable<TData extends RowData>({
  table,
  actionBar,
  onEscapeKeyDown,
  stickyHeader = true,
  regionLabel,
  pagination = true,
  summary,
  emptyText,
  rowClassName,
  children,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  ...props
}: DataTableProps<TData>) {
  const dir = useDirection();

  function onTableKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const nativeEvent = event.nativeEvent;
    if (event.key !== "Escape" || nativeEvent.defaultPrevented) return;
    if (
      !(event.target instanceof Element) ||
      !contains(event.currentTarget, event.target)
    ) {
      return;
    }

    const selectedRowIds = getVisibleSelectedRows(table).map((row) => row.id);
    if (selectedRowIds.length === 0) return;

    onEscapeKeyDown?.(nativeEvent);
    if (nativeEvent.defaultPrevented) return;

    event.preventDefault();
    table.setRowSelection((prev) => {
      const next = { ...prev };
      for (const rowId of selectedRowIds) delete next[rowId];
      return next;
    });
  }

  return (
    <div
      data-slot="data-table"
      dir={dir}
      className={cn("flex w-full min-w-0 flex-col gap-2.5", className)}
      {...props}
    >
      {children}
      <div
        role={regionLabel !== undefined ? "region" : undefined}
        aria-label={regionLabel}
        tabIndex={regionLabel !== undefined ? 0 : undefined}
        className={cn(
          "isolate max-w-full min-w-0 rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
          stickyHeader
            ? "max-h-[min(80vh,56rem)] min-h-0 scroll-pt-10 overflow-auto [&>[data-slot=table-container]]:overflow-visible"
            : "overflow-x-auto",
        )}
        onKeyDown={onTableKeyDown}
      >
        <DataTableLayout
          table={table}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
        >
          <DataTableHeader table={table} stickyHeader={stickyHeader} />
          <DataTableBody table={table} emptyText={emptyText} rowClassName={rowClassName} />
        </DataTableLayout>
      </div>
      <DataTableResultStatus table={table} />
      <div className="flex flex-col gap-2.5">
        {pagination ? (
          <DataTablePagination table={table}>{summary}</DataTablePagination>
        ) : summary ? (
          <div className="p-1 text-xs text-muted-foreground">{summary}</div>
        ) : null}
        {actionBar ? (
          <DataTableActionBar table={table} actionBar={actionBar} />
        ) : null}
      </div>
    </div>
  );
}

interface DataTableLayoutProps<TData extends RowData> extends Pick<
  React.ComponentProps<"table">,
  "aria-label" | "aria-labelledby"
> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
  children: React.ReactNode;
}

function DataTableLayout<TData extends RowData>({
  table,
  children,
  ...props
}: DataTableLayoutProps<TData>) {
  return (
    <table.Subscribe selector={selectLayoutState}>
      {() => (
        <Table
          className="table-fixed whitespace-nowrap"
          style={getColumnSizingStyle(table)}
          {...props}
        >
          {children}
        </Table>
      )}
    </table.Subscribe>
  );
}

interface DataTableHeaderProps<TData extends RowData> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
  stickyHeader: boolean;
}

function DataTableHeader<TData extends RowData>({
  table,
  stickyHeader,
}: DataTableHeaderProps<TData>) {
  return (
    <table.Subscribe selector={selectHeaderState}>
      {() => (
        <TableHeader
          className={cn(
            stickyHeader &&
              "sticky top-0 z-30 bg-background [&_th]:shadow-[inset_0_-1px_0_var(--border)] [&_tr]:border-b-0",
          )}
        >
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id} className="group/row">
              {headerGroup.headers.map((header) => (
                <DataTableHeadCell
                  key={header.id}
                  header={header}
                  pinned={header.column.getIsPinned()}
                />
              ))}
            </TableRow>
          ))}
        </TableHeader>
      )}
    </table.Subscribe>
  );
}

interface DataTableHeadCellProps<TData extends RowData> {
  header: Header<DataTableFeatures, TData>;
  pinned: ColumnPinningPosition;
}

function DataTableHeadCell<TData extends RowData>({
  header,
  pinned,
}: DataTableHeadCellProps<TData>) {
  return (
    <Subscribe
      source={header.column.table.atoms.sorting}
      selector={(sorting) => getAriaSort(sorting, header.column.id)}
    >
      {(ariaSort) => (
        <TableHead
          aria-sort={ariaSort}
          colSpan={header.colSpan}
          className={getCellClassName(pinned)}
          style={getColumnPinningStyle(header.column, pinned)}
        >
          {header.isPlaceholder ? null : <FlexRender header={header} />}
        </TableHead>
      )}
    </Subscribe>
  );
}

function getCellClassName(pinned: ColumnPinningPosition) {
  return pinned
    ? "overflow-hidden bg-background transition-colors group-hover/row:bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))] group-has-aria-expanded/row:bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))] group-data-[state=selected]/row:bg-muted"
    : "overflow-hidden";
}

interface DataTableBodyProps<TData extends RowData> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
  emptyText?: string;
  rowClassName?: (row: Row<DataTableFeatures, TData>) => string | undefined;
}

function DataTableBody<TData extends RowData>({
  table,
  emptyText,
  rowClassName,
}: DataTableBodyProps<TData>) {
  const rows = table.getRowModel().rows;
  const leafColumns = table.getAllLeafColumns();

  if (!rows.length) {
    return (
      <Subscribe source={table.atoms.columnVisibility}>
        {() => (
          <TableBody>
            <TableRow>
              <TableCell
                colSpan={table.getVisibleLeafColumns().length || 1}
                className="h-24 text-center"
              >
                {emptyText ?? t("web.common.no_results")}
              </TableCell>
            </TableRow>
          </TableBody>
        )}
      </Subscribe>
    );
  }

  return (
    <TableBody>
      {rows.map((row) => (
        <DataTableRow key={row.id} row={row} leafColumns={leafColumns} className={rowClassName?.(row)} />
      ))}
    </TableBody>
  );
}

interface DataTableResultStatusProps<TData extends RowData> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
}

function DataTableResultStatus<TData extends RowData>({
  table,
}: DataTableResultStatusProps<TData>) {
  return (
    <table.Subscribe
      selector={(state) =>
        getResultStatusText(table, state.pagination.pageIndex)
      }
    >
      {(text) => <DataTableResultStatusText text={text} />}
    </table.Subscribe>
  );
}

interface DataTableResultStatusTextProps {
  text: string;
}

function DataTableResultStatusText({ text }: DataTableResultStatusTextProps) {
  const [settledText, setSettledText] = React.useState(text);

  React.useEffect(() => {
    const timer = setTimeout(
      () => setSettledText(text),
      RESULT_STATUS_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [text]);

  return (
    <div role="status" className="sr-only">
      {settledText}
    </div>
  );
}

interface DataTableActionBarProps<TData extends RowData> {
  table: ReactTable<DataTableFeatures, TData, unknown>;
  actionBar: React.ReactNode;
}

function DataTableActionBar<TData extends RowData>({
  table,
  actionBar,
}: DataTableActionBarProps<TData>) {
  return (
    <table.Subscribe selector={() => getVisibleSelectedRows(table).length > 0}>
      {(hasVisibleSelectedRows) => (hasVisibleSelectedRows ? actionBar : null)}
    </table.Subscribe>
  );
}

interface DataTableRowProps<TData extends RowData> {
  className?: string;
  row: Row<DataTableFeatures, TData>;
  leafColumns: Column<DataTableFeatures, TData>[];
}

const DataTableRow = React.memo(DataTableRowImpl) as typeof DataTableRowImpl;

function DataTableRowImpl<TData extends RowData>({
  row,
  className,
  leafColumns: _leafColumns,
}: DataTableRowProps<TData>) {
  // Re-renders on `leafColumns` changes; React Compiler would otherwise skip the unused prop.
  "use no memo";
  return (
    <Subscribe
      source={row.table.store}
      selector={(state) => ({
        columnOrder: state.columnOrder,
        columnPinning: state.columnPinning,
        columnVisibility: state.columnVisibility,
        isSelected: state.rowSelection[row.id] === true,
      })}
    >
      {({ isSelected }) => {
        const cells = row.getVisibleCells();
        const rowHeaderId = (
          cells.find((cell) => cell.column.accessorFn) ?? cells[0]
        )?.id;

        return (
          <TableRow
            data-state={isSelected ? "selected" : undefined}
            className={cn("group/row", className)}
          >
            {cells.map((cell) => (
              <DataTableCell
                key={cell.id}
                cell={cell}
                pinned={cell.column.getIsPinned()}
                isRowHeader={cell.id === rowHeaderId}
              />
            ))}
          </TableRow>
        );
      }}
    </Subscribe>
  );
}

interface DataTableCellProps<TData extends RowData> {
  cell: Cell<DataTableFeatures, TData>;
  pinned: ColumnPinningPosition;
  isRowHeader: boolean;
}

const DataTableCell = React.memo(DataTableCellImpl) as typeof DataTableCellImpl;

function DataTableCellImpl<TData extends RowData>({
  cell,
  pinned,
  isRowHeader,
}: DataTableCellProps<TData>) {
  if (isRowHeader) {
    return (
      <th
        data-slot="table-cell"
        scope="row"
        className={cn(
          "p-2 text-start align-middle font-normal whitespace-nowrap [&:has([role=checkbox])]:pe-0",
          getCellClassName(pinned),
        )}
        style={getColumnPinningStyle(cell.column, pinned)}
      >
        <FlexRender cell={cell} />
      </th>
    );
  }

  return (
    <TableCell
      className={getCellClassName(pinned)}
      style={getColumnPinningStyle(cell.column, pinned)}
    >
      <FlexRender cell={cell} />
    </TableCell>
  );
}

function selectLayoutState(state: TableState<DataTableFeatures>) {
  return {
    columnOrder: state.columnOrder,
    columnPinning: state.columnPinning,
    columnSizing: state.columnSizing,
    columnVisibility: state.columnVisibility,
  };
}

function selectHeaderState(state: TableState<DataTableFeatures>) {
  return {
    columnOrder: state.columnOrder,
    columnPinning: state.columnPinning,
    columnVisibility: state.columnVisibility,
  };
}