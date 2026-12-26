// The stacked form of a grid, for containers too narrow for its columns (GridPlan.floor): one card per row, each cell under its column
// name. It reads the same table (same filters, sort, page, visible columns) as the wide form, so nothing is lost by resizing.
import { FlexRender, type ReactTable } from "@tanstack/react-table";
import { cn } from "cn";
import { ActionGroup } from "@/components/app/action-button";
import type { DataTableFeatures } from "@/lib/data-table-features";
import { t } from "@/lib/i18n";
import type { GridRow } from "@/ui/presentation/blocks";
import { ACTIONS_COLUMN, columnIdOf } from "./grid-model";

export function GridCards({ table, label, emptyText }: { table: ReactTable<DataTableFeatures, GridRow, unknown>; label: string; emptyText?: string }) {
  return (
    <table.Subscribe selector={(s) => s}>
      {() => {
        const rows = table.getRowModel().rows;
        if (rows.length === 0) return <p role="status" className="rounded-md border p-4 text-center text-xs text-muted-foreground">{emptyText ?? t("web.common.no_results")}</p>;
        const head = columnIdOf(0);
        return (
          <ul aria-label={label} className="m-0 flex list-none flex-col gap-2 p-0">
            {rows.map((row) => {
              const cells = row.getVisibleCells();
              const first = cells.find((c) => c.column.id === head);
              const rest = cells.filter((c) => c.column.id !== head && c.column.id !== ACTIONS_COLUMN && (c.getValue() !== "" || row.original.cells[Number(c.column.id.slice(1))]?.icon !== undefined));
              const actions = row.original.actions ?? [];
              return (
                <li key={row.id} data-id={row.id} className={cn("flex min-w-0 flex-col gap-3 rounded-lg border border-border/70 bg-card p-4 text-sm shadow-sm", row.original.selected === true && "border-ring bg-accent")}>
                  {first !== undefined ? <div className="min-w-0 text-sm"><FlexRender cell={first} /></div> : null}
                  {rest.length > 0 ? (
                    <dl className="m-0 grid gap-x-3 gap-y-1 [grid-template-columns:minmax(0,max-content)_minmax(0,1fr)]">
                      {rest.map((c) => (
                        <div key={c.id} className="col-span-2 grid grid-cols-subgrid items-baseline">
                          <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{c.column.columnDef.meta?.label ?? c.column.id}</dt>
                          <dd className="m-0 min-w-0"><FlexRender cell={c} /></dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {actions.length > 0 ? <ActionGroup items={actions} label={t("web.tables.grid_cards.actions_for", { value: row.original.cells[0]?.text ?? row.id })} /> : null}
                </li>
              );
            })}
          </ul>
        );
      }}
    </table.Subscribe>
  );
}