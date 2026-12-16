// Columns and cells of the grid table: what each host Cell, row link and row action looks like. Words always; an icon and a
// tone are extra cues. Everything the host sent is drawn as text.
import type { ColumnDef } from "@tanstack/react-table";
import { cn } from "cn";
import { EllipsisVertical } from "lucide-react";
import { ActionButton } from "@/components/app/action-button";
import { Codicon } from "@/components/app/codicon";
import { keyOf, press } from "@/components/app/press";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { DataTableColumnHeader } from "@/components/data-table/data-table-column-header";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { DataTableFeatures } from "@/lib/data-table-features";
import { t } from "@/lib/i18n";
import type { Cell, GridRow } from "@/ui/presentation/blocks";
import { ACTIONS_COLUMN, actionLayout, cellText, compareText, type GridPlan } from "./grid-model";

export type GridColumnDef = ColumnDef<DataTableFeatures, GridRow>;

/** Very long host values stay one line; the title reveals the original value if space is bounded. */
const NOWRAP_MAX = 88;

export function GridCell({ c, nowrap }: { c: Cell | undefined; nowrap: boolean }) {
  if (c === undefined || (c.text === "" && c.icon === undefined)) return null;
  const tone = toneOf(c.tone);
  const title = c.text.length > NOWRAP_MAX || !nowrap ? c.text : undefined;
  return (
    <span title={title} className={cn("inline-flex max-w-full min-w-0 items-center gap-1 align-middle whitespace-nowrap", tone !== "neutral" && TONE_TEXT[tone], c.strong === true && "font-semibold")}>
      {c.icon !== undefined ? <Codicon name={c.icon} /> : null}
      {c.text !== "" ? <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{c.text}</span> : null}
    </span>
  );
}

/** The first cell of a row names the row: a link-button when the host made the row selectable. */
export function RowHeaderCell({ row, nowrap }: { row: GridRow; nowrap: boolean }) {
  const first = row.cells[0];
  const sel = row.select;
  const marked = row.selected === true;
  const content = sel !== undefined
    ? (
      <button
        type="button"
        data-key={keyOf(sel)}
        title={first?.text ?? sel.label}
        aria-current={marked ? "true" : undefined}
        className="block max-w-full min-w-0 overflow-hidden text-ellipsis whitespace-nowrap rounded-sm text-left font-semibold text-[var(--vscode-textLink-foreground)] hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-[current=true]:underline"
        onClick={() => press(sel)}
      >
        {first?.text ?? sel.label}
      </button>
    )
    : <GridCell c={first} nowrap={nowrap} />;
  return <span className={cn("flex w-full min-w-0 items-center", marked && "-ms-2 border-s-2 border-ring ps-1.5")}>{content}</span>;
}

/** The host's buttons of one row: a lone button inline, several in a menu whose disabled entries say why. */
export function RowActions({ row }: { row: GridRow }) {
  const actions = row.actions ?? [];
  const layout = actionLayout(actions);
  if (layout === "none") return null;
  if (layout === "inline") return <span className="inline-flex max-w-full items-center gap-1.5">{actions.map((b) => <ActionButton key={keyOf(b)} b={b} />)}</span>;
  const name = row.cells[0]?.text ?? row.id;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="secondary" aria-label={t("web.tables.grid_cards.actions_for", { value: name })}>
          <EllipsisVertical aria-hidden="true" />
          <span className="whitespace-nowrap">{t("web.legacy.control_center.actions")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto max-w-72 min-w-48">
        {actions.map((b) => (
          <DropdownMenuItem
            key={keyOf(b)}
            variant={b.danger === true ? "destructive" : "default"}
            disabled={b.disabledReason !== undefined}
            onSelect={() => press(b)}
            className="items-start"
          >
            {b.icon !== undefined ? <Codicon name={b.icon} className="mt-0.5" /> : null}
            <span className="flex min-w-0 flex-col">
              <span className="[overflow-wrap:anywhere]">{b.label}</span>
              {b.disabledReason !== undefined ? <span className="text-xs whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">{b.disabledReason}</span> : null}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function buildColumns(plan: GridPlan, nowrap: boolean): GridColumnDef[] {
  const columns = plan.columns.map((c): GridColumnDef => ({
    id: c.id,
    accessorFn: (r) => cellText(r, c.index),
    header: ({ column }) => (
      <div className="flex min-w-0 items-center whitespace-nowrap">
        <DataTableColumnHeader column={column} label={c.label} className={c.highlighted ? "font-bold underline underline-offset-4" : undefined} />
        {c.highlighted ? <span className="sr-only">{t("web.tables.grid_columns.current")}</span> : null}
      </div>
    ),
    cell: ({ row }) => {
      const cell = (
        c.index === 0
          ? <RowHeaderCell row={row.original} nowrap={nowrap} />
          : <GridCell c={row.original.cells[c.index]} nowrap={nowrap} />
      );
      return c.highlighted ? <span className="-m-2 block bg-accent/50 p-2">{cell}</span> : cell;
    },
    size: c.size,
    minSize: 120,
    enableSorting: c.sortable,
    enableHiding: false,
    enableColumnFilter: c.filter !== "none",
    sortFn: (a, b, id) => compareText(String(a.getValue(id)), String(b.getValue(id))),
    meta: { label: c.label, variant: c.filter === "select" ? "select" : c.filter === "text" ? "text" : undefined, options: c.options },
  }));
  if (plan.hasActions) {
    columns.push({
      id: ACTIONS_COLUMN,
      header: () => <div className="whitespace-nowrap">{t("web.legacy.control_center.actions")}</div>,
      cell: ({ row }) => <RowActions row={row.original} />,
      size: plan.actionsSize,
      minSize: 64,
      enableSorting: false,
      enableHiding: false,
      enableColumnFilter: false,
      meta: { label: t("web.legacy.control_center.actions") },
    });
  }
  return columns;
}