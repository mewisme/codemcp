// Search, filters, sort and column menu of a grid. Wide: search and filter chips in one row, the column menu at the end.
// Narrow container (collapsed): search stays, everything else moves into one "Filters" disclosure.
import { type Column, type ReactTable, Subscribe } from "@tanstack/react-table";
import { ListFilter, X } from "lucide-react";
import * as React from "react";
import { DataTableFacetedFilter } from "@/components/data-table/data-table-faceted-filter";
import { DataTableViewOptions } from "@/components/data-table/data-table-view-options";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { DataTableFeatures } from "@/lib/data-table-features";
import { t } from "@/lib/i18n";
import type { GridRow } from "@/ui/presentation/blocks";
import type { GridPlan } from "./grid-model";

type GridTable = ReactTable<DataTableFeatures, GridRow, unknown>;
type GridColumn = Column<DataTableFeatures, GridRow>;

const HOST_ORDER = "__host_order__";

const filterValueText = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : Array.isArray(v) ? v.join(",") : "");

function TextFilter({ column }: { column: GridColumn }) {
  const id = React.useId();
  const label = column.columnDef.meta?.label ?? column.id;
  return (
    <Subscribe source={column.table.atoms.columnFilters} selector={() => column.getFilterValue()}>
      {(value) => (
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={id} className="text-xs text-muted-foreground">{t("web.tables.grid_toolbar.contains", { label })}</Label>
          <Input id={id} value={filterValueText(value)} onChange={(e) => column.setFilterValue(e.target.value || undefined)} className="w-full" />
        </div>
      )}
    </Subscribe>
  );
}

function SelectFilter({ column }: { column: GridColumn }) {
  const meta = column.columnDef.meta;
  return <DataTableFacetedFilter column={column} title={meta?.label ?? column.id} options={meta?.options ?? []} multiple />;
}

/** Sort by one column when the narrow layout has no column headers to open a menu from. */
function SortControl({ table }: { table: GridTable }) {
  const sortable = table.getAllLeafColumns().filter((c) => c.getCanSort());
  if (sortable.length === 0) return null;
  return (
    <table.Subscribe selector={(s) => s.sorting}>
      {(sorting) => {
        const first = sorting[0];
        return (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t("web.tables.grid_toolbar.sort_by")}</span>
            <div className="flex flex-wrap items-center gap-2">
              <Select value={first?.id ?? HOST_ORDER} onValueChange={(v) => table.setSorting(v === HOST_ORDER ? [] : [{ id: v, desc: first?.desc ?? false }])}>
                <SelectTrigger aria-label={t("web.tables.grid_toolbar.sort_by")} className="min-w-0 flex-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={HOST_ORDER}>{t("web.tables.grid_toolbar.order_given")}</SelectItem>
                  {sortable.map((c) => <SelectItem key={c.id} value={c.id}>{c.columnDef.meta?.label ?? c.id}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button type="button" variant="outline" size="sm" aria-pressed={first?.desc === true} disabled={first === undefined} onClick={() => first !== undefined && table.setSorting([{ id: first.id, desc: !first.desc }])}>
                {first?.desc === true ? t("web.data_table.column_header.descending") : t("web.data_table.column_header.ascending")}
              </Button>
            </div>
          </div>
        );
      }}
    </table.Subscribe>
  );
}

export function GridToolbar({ table, plan, collapsed, label }: { table: GridTable; plan: GridPlan; collapsed: boolean; label: string }) {
  const columns = table.getAllLeafColumns().filter((c) => c.getCanFilter());
  const selects = columns.filter((c) => c.columnDef.meta?.variant === "select");
  const texts = columns.filter((c) => c.columnDef.meta?.variant === "text");
  // Wide: chips inline, text boxes (long lists only) in the disclosure. Narrow: all of it in the disclosure.
  const showDisclosure = collapsed ? columns.length > 0 || plan.sort || plan.view : texts.length > 0;

  const reset = (): void => { table.resetColumnFilters(true); table.resetGlobalFilter(true); };

  return (
    <div data-slot="grid-toolbar" role="group" aria-label={t("web.tables.grid_toolbar.table_tools_for", { label })} className="flex w-full min-w-0 flex-wrap items-center gap-2">
      {plan.search ? (
        <Subscribe source={table.atoms.globalFilter} selector={(g) => filterValueText(g)}>
          {(value) => (
            <Input
              type="search"
              aria-label={t("web.tables.grid_toolbar.search_the_loaded_rows_of", { label })}
              placeholder={t("web.tables.grid_toolbar.search_loaded_rows")}
              value={value}
              onChange={(e) => table.setGlobalFilter(e.target.value)}
              className="min-w-0 flex-1 basis-40 @md:max-w-64"
            />
          )}
        </Subscribe>
      ) : null}
      {!collapsed ? selects.map((c) => <SelectFilter key={c.id} column={c} />) : null}
      {showDisclosure ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline">
              <ListFilter aria-hidden="true" />
              {t("web.tables.grid_toolbar.filters")}
              <table.Subscribe selector={(s) => s.columnFilters.length + (collapsed && s.sorting.length > 0 ? 1 : 0)}>
                {(n) => (n > 0 ? <Badge variant="secondary">{n}</Badge> : null)}
              </table.Subscribe>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="max-h-[min(32rem,var(--radix-popover-content-available-height))] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto">
            {collapsed ? <SortControl table={table} /> : null}
            {collapsed ? selects.map((c) => <div key={c.id} className="flex min-w-0"><SelectFilter column={c} /></div>) : null}
            {texts.map((c) => <TextFilter key={c.id} column={c} />)}
            {collapsed && plan.view ? <DataTableViewOptions table={table} /> : null}
          </PopoverContent>
        </Popover>
      ) : null}
      <table.Subscribe selector={(s) => s.columnFilters.length > 0 || Boolean(s.globalFilter)}>
        {(filtered) => (filtered ? (
          <Button type="button" variant="ghost" onClick={reset}>
            <X aria-hidden="true" />
            {t("web.tables.grid_toolbar.reset_filters")}
          </Button>
        ) : null)}
      </table.Subscribe>
      {!collapsed && plan.view ? <div className="ms-auto"><DataTableViewOptions table={table} /></div> : null}
    </div>
  );
}
