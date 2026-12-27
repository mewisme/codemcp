import { describe, expect, it } from "vitest";
import type { GridRow } from "../src/ui/presentation/blocks";
import { actionLayout, clampPageIndex, compareText, distinctValues, mixesUnits, placeRow, planGrid, rowIds, summarizeRows, tableKey } from "../src/webview/control-center/tables/grid-model";

const row = (id: string, ...texts: string[]): GridRow => ({ id, cells: texts.map((text) => ({ text })) });
const many = (n: number, make: (i: number) => string[]): GridRow[] => Array.from({ length: n }, (_, i) => row(`r${i}`, ...make(i)));

describe("grid model: table or cards by container width", () => {
  // Container widths of pages 639/640/859/860/1440 (the page pads 34px a side).
  const widths = [571, 572, 791, 792, 1372];
  const table = (columns: number, value: string): number =>
    planGrid({ label: "T", head: Array.from({ length: columns }, (_, i) => `H${i}`), rows: [row("a", ...Array<string>(columns).fill(value))] }).floor;
  const forms = (floor: number) => widths.map((w) => (w >= floor ? "table" : "cards"));

  it("keeps a short table in columns at every page width", () => {
    expect(forms(table(5, "Done"))).toEqual(["table", "table", "table", "table", "table"]);
  });

  it("turns a many-column table of long values into cards only where its columns do not fit", () => {
    const floor = table(7, "x".repeat(60));
    expect(forms(floor)).toEqual(["cards", "cards", "table", "table", "table"]);
  });

  it("counts the actions column and never lets one long value widen the floor", () => {
    const rows: GridRow[] = [{ id: "a", cells: [{ text: "x".repeat(500) }], actions: [{ label: "Open", action: "data.refresh" }] }];
    const plan = planGrid({ label: "T", head: ["A"], rows });
    expect(plan.floor).toBe(plan.columns[0]!.floor + plan.actionsSize);
    expect(plan.floor).toBeLessThanOrEqual(571);
  });
});

describe("grid model: columns from head and rows", () => {
  it("gives every head a stable positional id even when labels repeat or are empty", () => {
    const plan = planGrid({ label: "T", head: ["Name", "Name", ""], rows: [row("a", "x", "y", "z")] });
    expect(plan.columns.map((c) => c.id)).toEqual(["c0", "c1", "c2"]);
    expect(plan.columns.map((c) => c.label)).toEqual(["Name", "Name", ""]);
  });

  it("offers a select filter only for low-cardinality columns of a longer list, from the real distinct values", () => {
    const rows = many(40, (i) => [`call ${i}`, i % 3 === 0 ? "Failed" : "Done", `note ${i}`]);
    const plan = planGrid({ label: "T", head: ["Call", "Status", "Note"], rows });
    const [call, status, note] = plan.columns;
    expect(status!.filter).toBe("select");
    expect(status!.options).toEqual([{ label: "Failed", value: "Failed", count: 14 }, { label: "Done", value: "Done", count: 26 }]);
    expect(call!.filter).toBe("text");
    expect(note!.filter).toBe("text");
  });

  it("offers no search or filters for a short table and no text filters below the long-list limit", () => {
    const short = planGrid({ label: "T", head: ["A", "B"], rows: many(5, (i) => [`a${i}`, i % 2 ? "x" : "y"]) });
    expect(short.search).toBe(false);
    expect(short.columns.every((c) => c.filter === "none")).toBe(true);
    const mid = planGrid({ label: "T", head: ["A", "B"], rows: many(12, (i) => [`a${i}`, i % 2 ? "x" : "y"]) });
    expect(mid.search).toBe(true);
    expect(mid.columns[0]!.filter).toBe("none");
    expect(mid.columns[1]!.filter).toBe("select");
  });

  it("paginates only past 10 rows", () => {
    expect(planGrid({ label: "T", head: ["A"], rows: many(10, (i) => [`${i}`]) }).pagination).toBe(false);
    expect(planGrid({ label: "T", head: ["A"], rows: many(11, (i) => [`${i}`]) }).pagination).toBe(true);
  });

  it("does not sort a column that has nothing to order, and flags the highlighted column", () => {
    const plan = planGrid({ label: "T", head: ["Cap", "Now"], rows: [row("a", "Read", "Yes"), row("b", "Write", "Yes")], highlightCol: 1 });
    expect(plan.columns.map((c) => c.sortable)).toEqual([true, false]);
    expect(plan.columns.map((c) => c.highlighted)).toEqual([false, true]);
    expect(planGrid({ label: "T", head: ["A"], rows: [row("a", "x")] }).sort).toBe(false);
  });

  it("plans the actions column from the rows that really have actions", () => {
    const withActions: GridRow = { id: "a", cells: [{ text: "x" }], actions: [{ label: "Open the log of this run", action: "data.refresh" }] };
    const plan = planGrid({ label: "T", head: ["A"], rows: [withActions, row("b", "y")] });
    expect(plan.hasActions).toBe(true);
    expect(plan.actionsSize).toBeGreaterThan(120);
    expect(planGrid({ label: "T", head: ["A"], rows: [row("b", "y")] }).hasActions).toBe(false);
    expect(actionLayout(undefined)).toBe("none");
    expect(actionLayout([{ label: "a", action: "data.refresh" }])).toBe("inline");
    expect(actionLayout([{ label: "a", action: "data.refresh" }, { label: "b", action: "data.refresh" }])).toBe("menu");
  });

  it("caps a wrapping column near 40 characters and lets only a nowrap grid keep a long value on one line", () => {
    const long = "x".repeat(60);
    const rows = [row("a", long, "1"), row("b", "short", "2")];
    const nowrap = planGrid({ label: "T", head: ["A", "B"], rows, nowrap: true }).columns[0]!.size;
    const wrapping = planGrid({ label: "T", head: ["A", "B"], rows }).columns[0]!.size;
    expect(wrapping).toBeLessThanOrEqual(330);
    expect(nowrap).toBeGreaterThanOrEqual(440);
  });
});

describe("grid model: row identity", () => {
  it("uses the host id, in row order, and survives a row being added or the order changing", () => {
    const a = rowIds([row("x"), row("y"), row("z")]);
    expect(a).toEqual(["x", "y", "z"]);
    expect(rowIds([row("z"), row("w"), row("x")])).toEqual(["z", "w", "x"]);
  });

  it("makes a repeated host id unique without changing the first one", () => {
    expect(rowIds([row("x"), row("x"), row("y"), row("x")])).toEqual(["x", "x#2", "y", "x#3"]);
  });

  it("keys the state of a table by its label and heads, not by its rows", () => {
    const k = tableKey({ label: "Tool calls", head: ["When", "Tool"] });
    expect(tableKey({ label: "Tool calls", head: ["When", "Tool"] })).toBe(k);
    expect(tableKey({ label: "Operations", head: ["When", "Tool"] })).not.toBe(k);
    expect(tableKey({ label: "Tool calls", head: ["When", "Tool", "Caller"] })).not.toBe(k);
  });
});

describe("grid model: sorting and filtering helpers", () => {
  it("compares numbers inside text as numbers and ignores case", () => {
    expect(["10 ms", "9 ms", "100 ms"].sort(compareText)).toEqual(["9 ms", "10 ms", "100 ms"]);
    expect(compareText("apple", "Banana")).toBeLessThan(0);
  });

  it("refuses to sort a column that mixes units, since written order would be wrong", () => {
    expect(mixesUnits(["12 ms", "1.2 s"])).toBe(true);
    expect(mixesUnits(["3 KB", "2 MB"])).toBe(true);
    expect(mixesUnits(["12 ms", "340 ms"])).toBe(false);
    expect(mixesUnits(["1", "2", "x"])).toBe(false);
    const plan = planGrid({ label: "T", head: ["Duration"], rows: [row("a", "12 ms"), row("b", "1.2 s"), row("c", "40 ms")] });
    expect(plan.columns[0]!.sortable).toBe(false);
  });

  it("counts distinct non-empty values in order of first appearance", () => {
    const d = distinctValues([row("a", "x"), row("b", ""), row("c", "y"), row("d", "x")], 0);
    expect([...d]).toEqual([["x", 2], ["y", 1]]);
  });
});

describe("grid model: what the table says about its rows", () => {
  it("counts only loaded and matching rows and gives the page range", () => {
    expect(summarizeRows(60, 60, 0, 20)).toEqual({ loaded: 60, matching: 60, filtered: false, from: 1, to: 20 });
    expect(summarizeRows(60, 24, 1, 20)).toEqual({ loaded: 60, matching: 24, filtered: true, from: 21, to: 24 });
    expect(summarizeRows(60, 0, 0, 20)).toEqual({ loaded: 60, matching: 0, filtered: true, from: 0, to: 0 });
  });

  it("moves back to the last page that exists when the rows shrink", () => {
    const all = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(placeRow(all, [{ id: "a" }, { id: "c" }], "c", 1)).toEqual({ page: 1 });
    expect(placeRow(all, [{ id: "a" }], "b", 1)).toBe("filtered");
    expect(placeRow(all, all, "gone", 1)).toBeUndefined();
    expect(clampPageIndex(4, 30, 20)).toBe(1);
    expect(clampPageIndex(1, 30, 20)).toBe(1);
    expect(clampPageIndex(3, 0, 20)).toBe(0);
    expect(clampPageIndex(-1, 30, 20)).toBe(0);
  });
});
describe("grid model: rows hidden by default", () => {
  it("starts with every value shown except the hidden ones, and keeps that column a pick list even for a short table", () => {
    const rows = [row("a", "1", "x", "Loaded"), row("b", "2", "y", "Loaded"), row("c", "3", "z", "Problem")];
    const plan = planGrid({ label: "T", head: ["A", "B", "C"], rows, hideByDefault: { col: 2, values: ["Problem"] } });
    expect(plan.columns[2]!.filter).toBe("select");
    expect(plan.defaultFilter).toEqual({ id: plan.columns[2]!.id, values: ["Loaded"] });
    expect(plan.toolbar).toBe(true);
  });

  it("hides nothing when the column has only the hidden value or no hidden value", () => {
    const allBad = planGrid({ label: "T", head: ["A", "B"], rows: [row("a", "x", "Problem"), row("b", "y", "Problem")], hideByDefault: { col: 1, values: ["Problem"] } });
    expect(allBad.defaultFilter).toBeUndefined();
    const none = planGrid({ label: "T", head: ["A", "B"], rows: [row("a", "x", "Loaded"), row("b", "y", "Other")], hideByDefault: { col: 1, values: ["Problem"] } });
    expect(none.defaultFilter).toBeUndefined();
  });
});

describe("grid model: a remote list is only paged", () => {
  it("offers no filter, sort or search over rows the host filters and orders, and always pages", () => {
    const rows = many(30, (i) => [`call ${i}`, i % 2 ? "Done" : "Failed"]);
    const plan = planGrid({ label: "T", head: ["Call", "Status"], rows, remote: { total: 900 } });
    expect(plan.columns.map((c) => [c.filter, c.sortable])).toEqual([["none", false], ["none", false]]);
    expect(plan.search).toBe(false);
    expect(plan.sort).toBe(false);
    expect(plan.toolbar).toBe(false);
    expect(plan.pagination).toBe(true);
    const few = planGrid({ label: "T", head: ["Call"], rows: [row("a", "x")], remote: { total: 1 } });
    expect(few.pagination).toBe(true);
  });
});
