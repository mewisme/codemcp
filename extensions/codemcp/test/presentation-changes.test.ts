// The Changes and Capabilities pages: what they claim, what they refuse to claim, and which buttons they may carry.
import { describe, expect, it } from "vitest";
import { ACTIONS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { pageOf, freshView, topicsFor } from "../src/ui/presentation/pages.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import type { ChangesFacts } from "../src/ui/models.js";
import { NOW, state } from "./support/ui-state.js";

const changes = (): ChangesFacts => ({
  records: 2, trackedFiles: 1, trackedLines: 40,
  recent: [
    { id: "chg-2", tool: "edit_file", at: NOW - 5000, evidence: "verified", state: "applied", caller: "alice", files: [{ root: 0, path: "src/a.ts", kind: "modify", added: 2, removed: 1, dirty: true, saved: false, verified: true, tracked: true }] },
    { id: "chg-1", tool: "edit_apply", at: NOW - 9000, evidence: "observed", state: "unverified", caller: "bob", agentId: "ag-1", files: [{ root: 0, path: "docs/x.md", kind: "modify", added: 0, removed: 0, dirty: null, saved: false, verified: false, tracked: false }] },
  ],
  drafts: [{ id: "draft-1", caller: "alice", agent: null, root: 0, expiresInMs: 600_000, files: 3, selectedFiles: 1, own: 1, other: 1, review: 1, unattributed: 2 }],
});
const walkButtons = (blocks: Block[]): Button[] => blocks.flatMap((b) => (b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : b.t === "buttons" ? b.items : []));

describe("Changes page", () => {
  it("is a tab of Tools and Data and fetches only the changes", () => {
    expect(ROUTES).toContain("tools.changes");
    expect(topicsFor("tools.changes")).toEqual(["changes"]);
    const p = pageOf("tools.changes", state({ changes: changes() }), freshView());
    expect(p.blocks[0]).toMatchObject({ t: "tabs" });
  });

  it("shows edits in one sortable DataTable, preserving provenance, unsaved and untracked paths", () => {
    const blocks = pageOf("tools.changes", state({ changes: changes() }), freshView()).blocks;
    const g = blocks.find((b) => b.t === "grid" && b.label === "Recent edits");
    expect(g?.t).toBe("grid");
    if (g?.t !== "grid") throw new Error("Recent edits table is missing");
    expect(g.head).toEqual(["Tool", "Caller", "Time", "Status", "Changed files"]);
    expect(g.compact).toBe(true);
    expect(g.nowrap).toBe(true);
    const rows = g.rows;
    expect(rows[0]?.cells[3]).toMatchObject({ text: "Verified edit", tone: "ok" });
    expect(rows[0]?.cells[4]?.text).toContain("unsaved in the editor");
    expect(rows[1]?.cells[3]).toMatchObject({ text: "Not confirmed", tone: "warn" });
    expect(rows[1]?.cells[4]?.text).toContain("lines not tracked");
    expect(rows[1]?.cells[1]?.text).toContain("managed agent ag-1");
    expect(blocks.some((b) => b.t === "list" && b.label === "Recent edits")).toBe(false);
  });

  it("offers a diff only for files it lists, through one allowlisted action that names a listed file", () => {
    const st = state({ changes: changes() });
    const buttons = walkButtons(pageOf("tools.changes", st, freshView()).blocks);
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) {
      expect(b.action).toBe("change.diff");
      expect(b.label).toBe("Show diff");
      expect(knownTarget("change", "codemcp.changes.openDiff", b.target!, st)).toBe(true);
    }
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:not/listed.ts", st)).toBe(false);
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:../../etc/passwd", st)).toBe(false);
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:src/a.ts", state())).toBe(false);
    expect(ACTIONS["change.diff"]).toEqual({ kind: "command", command: "codemcp.changes.openDiff", target: "change" });
  });

  it("displays commit drafts in a non-paginated DataTable without changing anything", () => {
    const blocks = pageOf("tools.changes", state({ changes: changes() }), freshView()).blocks;
    const table = blocks.find((b) => b.t === "grid" && b.label === "Commit drafts");
    expect(table?.t).toBe("grid");
    if (table?.t !== "grid") throw new Error("Draft grid missing");
    expect(table.pagination).toBe(false);
    expect(table.head).toEqual(["Commit drafts", "Caller", "Expires in", "Status", "Details"]);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0]?.cells[4]?.text).toContain("1 own, 1 another caller's, 1 to review, 2 unattributed");
    expect(table.rows[0]?.actions).toBeUndefined();
  });

  it("is an honest empty and unavailable page", () => {
    const empty = pageOf("tools.changes", state({ changes: { records: 0, trackedFiles: 0, trackedLines: 0, recent: [], drafts: [] } }), freshView());
    expect(JSON.stringify(empty.blocks)).toContain("No recorded edits");
    const bad = pageOf("tools.changes", state({ changesError: "the host has not answered" }), freshView());
    expect(JSON.stringify(bad.blocks)).toContain("Changes unavailable");
    expect(walkButtons(bad.blocks)).toEqual([]);
  });
});

describe("Capabilities page", () => {
  it("never shows an unavailable or degraded capability as available", () => {
    const st = state({ capabilities: { rows: [
      { id: "host.native", label: "Native module", source: "native-module", state: "unavailable", reason: "state: unavailable" },
      { id: "host.trust", label: "Workspace trust", source: "editor", state: "degraded", reason: "not trusted" },
      { id: "host.changes", label: "Change journal", source: "workspace-host", state: "available" },
    ], parseCache: null } });
    const g = pageOf("tools.capabilities", st, freshView()).blocks.find((b) => b.t === "grid" && b.label === "Capabilities");
    expect(g?.t).toBe("grid");
    if (g?.t !== "grid") return;
    const rows = g.rows.filter((r) => r.id.startsWith("cap.host."));
    expect(rows.map((r) => [r.id, r.cells[2]!.text])).toEqual([["cap.host.native", "Unavailable"], ["cap.host.trust", "Degraded"], ["cap.host.changes", "Available"]]);
    expect(rows[0]!.cells[4]!.text).toContain("unavailable");
    expect(g.pagination).toBe(false);
  });

  it("keeps the domains apart and says the list grants nothing", () => {
    const blocks = pageOf("tools.capabilities", state({ capabilities: { rows: [], parseCache: null } }), freshView()).blocks;
    const g = blocks.find((b) => b.t === "grid" && b.label === "Capabilities");
    expect(g?.t).toBe("grid");
    if (g?.t !== "grid") return;
    expect(g.head).toEqual(["Group", "Capability", "Status", "Source", "Details"]);
    expect(g.rows.map((r) => r.cells[0]?.text)).toEqual(expect.arrayContaining(["Connections", "Tools"]));
    expect(JSON.stringify(blocks)).toContain("do not grant access");
  });

  it("shows a gateway that has not answered as missing, not as ready", () => {
    const blocks = pageOf("tools.capabilities", state({ info: undefined }), freshView()).blocks;
    const g = blocks.find((b) => b.t === "grid" && b.label === "Capabilities");
    expect(g?.t === "grid" ? g.rows.some((r) => r.cells[0]?.text === "Tools" || r.cells[0]?.text === "Connections") : true).toBe(false);
  });
});