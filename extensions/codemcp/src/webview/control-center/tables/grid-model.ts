// The pure part of the grid table: what the host sent (head, rows) becomes a plan of columns and features. No React, no
// DOM, no translation: the page draws the plan and says the words (t() calls live in the .tsx files).
import type { Button } from "@/ui/presentation/actions";
import type { GridRow } from "@/ui/presentation/blocks";

export const ACTIONS_COLUMN = "actions";
export const PAGE_SIZES = [10, 20, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 20;

/** Fewer rows than this are not worth a search box or filters. */
export const SEARCH_MIN_ROWS = 8;
/** Per-column text filters (beside the search box) only for long lists. */
export const TEXT_FILTER_MIN_ROWS = 25;
/** Pagination only past this many rows. */
export const PAGINATION_MIN_ROWS = 10;
/** A column with more distinct values than this is searched, not picked from. */
export const SELECT_MAX_VALUES = 12;

export type FilterKind = "select" | "text" | "none";

export interface GridInput {
  label: string;
  head: string[];
  rows: GridRow[];
  highlightCol?: number;
  compact?: boolean;
  nowrap?: boolean;
  hideByDefault?: { col: number; values: string[] };
  remote?: { total: number };
}

export interface SelectOption { label: string; value: string; count: number }

export interface ColumnPlan {
  /** Stable column id: the position in the head (labels may repeat or be empty). */
  id: string;
  index: number;
  label: string;
  filter: FilterKind;
  options: SelectOption[];
  sortable: boolean;
  /** Width in px the column asks for. */
  size: number;
  /** Width in px below which the column is unreadable: short values on one line, long ones wrapped. */
  floor: number;
  highlighted: boolean;
}

export interface GridPlan {
  columns: ColumnPlan[];
  /** One unique id per row, in row order (the host's id; a repeated id gets a numbered suffix). */
  ids: string[];
  hasActions: boolean;
  actionsSize: number;
  /** Narrowest container in px that holds all columns side by side; a narrower one gets one card per row. */
  floor: number;
  sort: boolean;
  search: boolean;
  pagination: boolean;
  /** The filter a table starts with: every value of the column except the ones the host hides by default. */
  defaultFilter?: { id: string; values: string[] };
  /** True when the table has anything at all above the grid (search, filters, column menu). */
  toolbar: boolean;
}

export const columnIdOf = (index: number): string => `c${index}`;
export const cellText = (row: GridRow, index: number): string => row.cells[index]?.text ?? "";

/** The host's row ids, made unique: the first of a repeated id keeps it, later ones become "id#2", "id#3"... */
export function rowIds(rows: readonly GridRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const n = (seen.get(r.id) ?? 0) + 1;
    seen.set(r.id, n);
    return n === 1 ? r.id : `${r.id}#${n}`;
  });
}

/** Distinct non-empty cell texts of a column with how often each occurs, in order of first appearance. */
export function distinctValues(rows: readonly GridRow[], index: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    const t = cellText(r, index);
    if (t !== "") out.set(t, (out.get(t) ?? 0) + 1);
  }
  return out;
}

const UNIT = /^\s*[-+]?\d[\d.,]*\s*(\p{L}[\p{L}.]*)/u;

/**
 * True when a column mixes values of one kind in different units ("12 ms", "1.2 s", "3 KB", "2 MB"): sorting those by what is
 * written would put "10 s" before "2 min", so the column offers no sort rather than a wrong one.
 */
export function mixesUnits(values: Iterable<string>): boolean {
  const units = new Set<string>();
  for (const v of values) {
    const m = UNIT.exec(v);
    if (m) units.add(m[1]!.toLowerCase());
    if (units.size > 1) return true;
  }
  return false;
}

/** Orders two cell texts: numbers inside the text compare as numbers ("9" < "10"), letters ignore case. */
export function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** Values longer than this may break inside a word; shorter ones stay on one line. */
const WRAP_OVER = 12;
/** How a table cell's text flows, shared by every table so none cuts text off or scrolls sideways. */
export const textFlow = (text: string): string => (text.length > WRAP_OVER ? "min-w-0 whitespace-normal [overflow-wrap:anywhere]" : "whitespace-nowrap");

function columnFloor(label: string, longest: number, first: boolean): number {
  // The header keeps its words and the sort control; the first column names the row.
  const chars = Math.max(label.length + 2, Math.min(longest, WRAP_OVER));
  return clamp(chars * 7 + 20, first ? 120 : 64, 160);
}

function columnSize(label: string, longest: number, first: boolean, compact: boolean, nowrap: boolean): number {
  // The share a column asks of the width: the table spreads what there is by these, and long text wraps.
  const body = Math.min(longest, nowrap ? 88 : 40);
  const chars = Math.max(label.length + 3, body);
  return clamp(chars * 7 + 32, first ? 140 : 100, nowrap ? 760 : compact ? 300 : 330);
}

/** How the actions of one row are offered: nothing, the single button itself, or a menu of them. */
export function actionLayout(actions: readonly Button[] | undefined): "none" | "inline" | "menu" {
  if ((actions?.length ?? 0) === 0) return "none";
  // Icon-only buttons sit beside the row's one labelled button; two labelled buttons go to a menu.
  return actions!.filter((b) => b.iconOnly !== true).length > 1 ? "menu" : "inline";
}

export function planGrid(input: GridInput): GridPlan {
  const { head, rows } = input;
  const compact = input.compact === true;
  const nowrap = input.nowrap === true;
  const remote = input.remote !== undefined;
  // A remote list is filtered and ordered by the host; the grid only pages it.
  const many = !remote && rows.length >= SEARCH_MIN_ROWS;
  const columns = head.map((label, index): ColumnPlan => {
    const counts = distinctValues(rows, index);
    const values = [...counts.keys()];
    // A column the host hides rows by is always a pick list, so the hidden rows can be brought back.
    const forced = !remote && input.hideByDefault?.col === index && counts.size >= 2 && counts.size <= SELECT_MAX_VALUES;
    const lowCardinality = forced || (many && counts.size >= 2 && counts.size <= SELECT_MAX_VALUES && counts.size <= rows.length / 2);
    const filter: FilterKind = remote ? "none" : lowCardinality ? "select" : rows.length >= TEXT_FILTER_MIN_ROWS && counts.size >= 2 ? "text" : "none";
    let longest = 0;
    for (const v of values) longest = Math.max(longest, v.length);
    return {
      id: columnIdOf(index),
      index,
      label,
      filter,
      options: filter === "select" ? values.map((v) => ({ label: v, value: v, count: counts.get(v) ?? 0 })) : [],
      sortable: !remote && rows.length >= 2 && counts.size >= 2 && !mixesUnits(values),
      size: columnSize(label, longest, index === 0, compact, nowrap),
      floor: columnFloor(label, longest, index === 0),
      highlighted: input.highlightCol === index,
    };
  });
  const withActions = rows.filter((r) => (r.actions?.length ?? 0) > 0);
  let actionsSize = 0;
  if (withActions.length > 0) {
    const inline = withActions.filter((r) => actionLayout(r.actions) === "inline");
    const longest = inline.reduce((n, r) => Math.max(n, (r.actions!.find((b) => b.iconOnly !== true)?.label.length ?? 0) + 5 * r.actions!.filter((b) => b.iconOnly === true).length), 0);
    // A menu trigger is narrow; a lone button asks for its label (and the reason it is off, which wraps under it).
    actionsSize = inline.length === 0 ? 120 : clamp(longest * 7 + 56, 120, 240);
  }
  const search = many;
  const hide = input.hideByDefault;
  const hidden = hide ? columns[hide.col] : undefined;
  const shown = hidden && hidden.filter === "select" ? hidden.options.map((o) => o.value).filter((v) => !hide!.values.includes(v)) : [];
  const defaultFilter = hidden && hidden.filter === "select" && shown.length > 0 && shown.length < hidden.options.length ? { id: hidden.id, values: shown } : undefined;
  return {
    columns,
    ids: rowIds(rows),
    hasActions: withActions.length > 0,
    actionsSize,
    floor: columns.reduce((n, c) => n + c.floor, actionsSize),
    sort: !remote && rows.length >= 2,
    search,
    pagination: remote || rows.length > PAGINATION_MIN_ROWS,
    ...(defaultFilter ? { defaultFilter } : {}),
    toolbar: search || columns.some((c) => c.filter !== "none"),
  };
}

/** A key that changes when the table is another table (not when its rows change): the state of a table belongs to this key. */
export function tableKey(input: Pick<GridInput, "label" | "head">): string {
  return JSON.stringify([input.label, input.head]);
}

export interface RowSummary {
  loaded: number;
  matching: number;
  filtered: boolean;
  /** 1-based first and last row shown on this page (0 when nothing matches). */
  from: number;
  to: number;
}

/** What to tell about the rows: only counts the page really has (rows loaded, rows matching the filters), never a total. */
/** The most rows a remote list shows as not yet loaded; a longer history is paged to this far. */
export const REMOTE_MAX_ROWS = 100_000;

export function summarizeRows(loaded: number, matching: number, pageIndex: number, pageSize: number): RowSummary {
  const from = matching === 0 ? 0 : pageIndex * pageSize + 1;
  const to = matching === 0 ? 0 : Math.min(matching, (pageIndex + 1) * pageSize);
  return { loaded, matching, filtered: matching !== loaded, from, to };
}

/** The last page that exists, for a table whose rows shrank under the page the person was on. */
/** Where a row the host asks for is: its page among the rows that pass the filters, hidden by them, or not in this table. */
export function placeRow(all: readonly { id: string }[], shown: readonly { id: string }[], id: string, pageSize: number): { page: number } | "filtered" | undefined {
  const at = shown.findIndex((r) => r.id === id);
  if (at >= 0) return { page: Math.floor(at / pageSize) };
  return all.some((r) => r.id === id) ? "filtered" : undefined;
}

export function clampPageIndex(pageIndex: number, matching: number, pageSize: number): number {
  const last = Math.max(0, Math.ceil(matching / pageSize) - 1);
  return Math.min(Math.max(0, pageIndex), last);
}