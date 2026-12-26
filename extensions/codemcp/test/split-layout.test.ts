import { describe, expect, it } from "vitest";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, type ViewState } from "../src/ui/presentation/pages.js";
import { applyUi } from "../src/ui/presentation/targets.js";
import { initialView, pressRow, syncView } from "../src/webview/control-center/split-state.js";
import { operation, operations, policy, state } from "./support/ui-state.js";

type Split = Extract<Block, { t: "split" }>;
const splitOf = (blocks: Block[]): Split => blocks.find((b): b is Split => b.t === "split")!;
const rowsIn = (blocks: Block[]): Row[] => blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
const asking = state({ policy: policy("ask") });
const permissions = (v: Partial<ViewState> = {}, st = asking) => pageOf("permissions", st, { ...freshView(), ...v });
const MODES = ["read_only", "ask", "auto_execute", "trusted_workspace", "full_control"];

describe("narrow master/detail: one row expands, the selection survives it", () => {
  it("starts collapsed on a default selection and opens on the first press, telling the host", () => {
    const start = initialView(undefined);
    expect(start.open).toBe(false);
    const first = pressRow(start, true);
    expect(first).toMatchObject({ forward: true, view: { open: true } });
    // The host answers with the same row as an explicit selection: it stays open.
    expect(syncView(first.view, "ask").open).toBe(true);
  });

  it("collapses and re-expands the selected row without asking the host to change the selection", () => {
    const open = initialView("plan-a");
    const closed = pressRow(open, true);
    expect(closed).toMatchObject({ forward: false, view: { key: "plan-a", open: false } });
    expect(pressRow(closed.view, true)).toMatchObject({ forward: false, view: { key: "plan-a", open: true } });
  });

  it("another row opens through the host, and only that one", () => {
    const open = initialView("plan-a");
    const other = pressRow(open, false);
    expect(other.forward).toBe(true);
    expect(syncView(other.view, "plan-b")).toMatchObject({ key: "plan-b", open: true });
  });

  it("keeps a collapsed row collapsed across redraws and opens it again for a new deep link", () => {
    const closed = pressRow(initialView("plan-a", 1), true).view;
    expect(syncView(closed, "plan-a", 1)).toBe(closed);
    expect(syncView(closed, "plan-a", 2).open).toBe(true);
  });
});

describe("permissions", () => {
  it("has no comparison view: every mode shows the host's matrix in its own details", () => {
    const matrix: Record<string, Record<string, string>> = { ...policy().matrix, ask: { read: "deny", write: "auto", execute: "allow", network: "deny", control: "ask" } };
    const st = state({ policy: { ...policy(), matrix } });
    const words: Record<string, string> = { allow: "Allow", auto: "Allow", ask: "Ask first", deny: "Denied" };
    for (const mode of MODES) {
      const page = permissions({ permissionPreview: mode }, st);
      expect(page.blocks.some((b) => b.t === "table")).toBe(false);
      const caps = rowsIn(splitOf(page.blocks).detail).filter((r) => r.id.startsWith("cap."));
      expect(caps.map((r) => r.status?.label)).toEqual(["read", "write", "execute", "network", "control"].map((c) => words[matrix[mode]![c]!]));
    }
    expect(permissions({}, st).head?.buttons).toBeUndefined();
  });

  it("marks the mode in force apart from the one being looked at, and only the button applies it", () => {
    const page = permissions({ permissionPreview: "read_only" });
    const split = splitOf(page.blocks);
    const rows = rowsIn(split.primary);
    expect(rows.filter((r) => r.status !== undefined).map((r) => r.id)).toEqual(["mode.ask"]);
    expect(rows.filter((r) => r.selected).map((r) => r.id)).toEqual(["mode.read_only"]);
    expect(split.detailKey).toBe("read_only");
    expect(page.head?.status?.label).toContain("Ask for Approval");
    const apply = split.detail.flatMap((b) => (b.t === "buttons" ? b.items : [])).filter((b) => b.action === "permissions.setMode");
    expect(apply).toEqual([expect.objectContaining({ target: "read_only", primary: true })]);
    // Looking at a row never applies it.
    expect(rows.map((r) => r.go?.action)).toEqual(MODES.map(() => "ui.permissions.preview"));
  });

  it("switching the previewed mode moves the details, and nothing is open before one is picked", () => {
    expect(splitOf(permissions().blocks).detailKey).toBeUndefined();
    const view = applyUi("permissions-preview", "full_control", asking, freshView())!;
    const split = splitOf(pageOf("permissions", asking, view).blocks);
    expect(split.detailKey).toBe("full_control");
    expect(rowsIn(split.primary).filter((r) => r.selected)).toHaveLength(1);
  });
});

describe("other master/detail lists", () => {
  it("an operation chosen beyond the row cap is still listed, so its details have a row to open under", () => {
    const items = Array.from({ length: 140 }, (_, i) => operation({ id: `p${i}`, state: "completed" }));
    const split = splitOf(pageOf("operations", state({ operations: operations(items) }), { ...freshView(), opTab: "history", selectedOperation: "p130" }).blocks);
    expect(split.detailKey).toBe("p130");
    expect(rowsIn(split.primary).filter((r) => r.selected).map((r) => r.id)).toEqual(["p130"]);
    expect(split.detail).toHaveLength(1);
  });
});
