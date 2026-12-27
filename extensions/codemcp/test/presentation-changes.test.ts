// The Changes and Capabilities pages: what they claim, what they refuse to claim, and which buttons they may carry.
import { describe, expect, it } from "vitest";
import { ACTIONS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { pageOf, freshView, topicsFor } from "../src/ui/presentation/pages.js";
import { knownTarget, targetArg } from "../src/ui/presentation/targets.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import type { ChangesFacts } from "../src/ui/models.js";
import { NOW, state } from "./support/ui-state.js";

const changes = (): ChangesFacts => ({
  records: 2, trackedFiles: 1, trackedLines: 40,
  recent: [
    { id: "chg-2", tool: "edit_file", at: NOW - 5000, evidence: "verified", state: "applied", caller: "alice", files: [{ root: 0, rootUri: "file:///ws", path: "src/a.ts", kind: "modify", added: 2, removed: 1, dirty: true, saved: false, verified: true, tracked: true }] },
    { id: "chg-1", tool: "edit_apply", at: NOW - 9000, evidence: "observed", state: "unverified", caller: "bob", agentId: "ag-1", files: [{ root: 0, rootUri: "file:///ws", path: "docs/deep/x y@2.md", kind: "modify", added: 0, removed: 0, dirty: null, saved: false, verified: false, tracked: false }] },
  ],
  drafts: [{ id: "draft-1", caller: "alice", agent: null, root: 0, expiresInMs: 600_000, files: 3, selectedFiles: 1, own: 1, other: 1, review: 1, unattributed: 2 }],
});
const walkButtons = (blocks: Block[]): Button[] => blocks.flatMap((b) => (b.t === "rows" ? b.items.flatMap((r) => (r.button ? [r.button] : [])) : b.t === "buttons" ? b.items : []));
const rowsIn = (blocks: Block[], label: string): Row[] => blocks.flatMap((b) => (b.t === "rows" && b.label === label ? b.items : []));

describe("Changes page", () => {
  it("is a tab of Tools and Data and fetches only the changes", () => {
    expect(ROUTES).toContain("tools.changes");
    expect(topicsFor("tools.changes")).toEqual(["changes"]);
    const p = pageOf("tools.changes", state({ changes: changes() }), freshView());
    expect(p.blocks[0]).toMatchObject({ t: "tabs" });
  });

  it("shows one row per changed file, preserving provenance, unsaved and untracked paths", () => {
    const blocks = pageOf("tools.changes", state({ changes: changes() }), freshView()).blocks;
    const [a, x] = rowsIn(blocks, "Recent edits");
    expect(a).toMatchObject({ title: "src/a.ts", status: { label: "Verified edit", tone: "ok" } });
    expect(a!.text).toContain("unsaved in the editor");
    expect(x).toMatchObject({ title: "docs/deep/x y@2.md", status: { label: "Not confirmed", tone: "warn" } });
    expect(x!.text).toContain("lines not tracked");
    expect(x!.text).toContain("managed agent ag-1");
    expect(blocks.some((b) => b.t === "grid")).toBe(false);
  });

  it("names the folder of every row only when the window has several", () => {
    const rowsFor = (roots: { index: number; name: string }[]): Row[] => {
      const blocks = pageOf("tools.changes", state({ changes: { ...changes(), roots } }), freshView()).blocks;
      return [...rowsIn(blocks, "Recent edits"), ...rowsIn(blocks, "Commit drafts")];
    };
    for (const r of rowsFor([{ index: 0, name: "front" }, { index: 1, name: "back" }])) expect(r.text).toMatch(/^front · /);
    for (const r of rowsFor([{ index: 0, name: "front" }])) expect(r.text).not.toContain("front");
  });

  it("offers a diff only for files it lists, through one allowlisted action that names a listed file", () => {
    const st = state({ changes: changes() });
    const buttons = walkButtons(pageOf("tools.changes", st, freshView()).blocks);
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) {
      expect(b.action).toBe("change.diff");
      expect(b.label).toBe("Show diff");
      // A path in a subfolder has characters a page target may not have; the button must still get through the decoder.
      expect(decodeWebviewMessage({ type: "action", action: b.action, target: b.target })).toBeDefined();
      expect(knownTarget("change", "codemcp.changes.openDiff", b.target!, st)).toBe(true);
    }
    expect(buttons.map((b) => targetArg("change", "codemcp.changes.openDiff", b.target!, st))).toEqual([JSON.stringify(["file:///ws", "src/a.ts"]), JSON.stringify(["file:///ws", "docs/deep/x y@2.md"])]);
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:not/listed.ts", st)).toBe(false);
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:../../etc/passwd", st)).toBe(false);
    expect(knownTarget("change", "codemcp.changes.openDiff", "0:src/a.ts", state())).toBe(false);
    expect(ACTIONS["change.diff"]).toEqual({ kind: "command", command: "codemcp.changes.openDiff", target: "change" });
  });

  it("lists commit drafts without offering any action on them", () => {
    const blocks = pageOf("tools.changes", state({ changes: changes() }), freshView()).blocks;
    const drafts = rowsIn(blocks, "Commit drafts");
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.text).toContain("1 own, 1 another caller's, 1 to review, 2 unattributed");
    expect(drafts[0]!.button).toBeUndefined();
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
  const caps = (blocks: Block[]): Row[] => blocks.flatMap((b) => (b.t === "rows" ? b.items : [])).filter((r) => r.id.startsWith("cap."));
  const groups = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.t === "heading" && b.level === 2 ? [b.text] : []));

  it("never shows an unavailable or degraded capability as available", () => {
    const st = state({ capabilities: { rows: [
      { id: "host.native", label: "Native module", source: "native-module", state: "unavailable", reason: "state: unavailable" },
      { id: "host.trust", label: "Workspace trust", source: "editor", state: "degraded", reason: "not trusted" },
      { id: "host.changes", label: "Change journal", source: "workspace-host", state: "available" },
    ], parseCache: null } });
    const rows = caps(pageOf("tools.capabilities", st, freshView()).blocks).filter((r) => r.id.startsWith("cap.host."));
    expect(rows.map((r) => [r.id, r.status!.label])).toEqual([["cap.host.native", "Unavailable"], ["cap.host.trust", "Degraded"], ["cap.host.changes", "Available"]]);
    expect(rows[0]!.text).toContain("unavailable");
  });

  it("keeps the domains apart and says the list grants nothing", () => {
    const blocks = pageOf("tools.capabilities", state({ capabilities: { rows: [], parseCache: null } }), freshView()).blocks;
    expect(groups(blocks)).toEqual(expect.arrayContaining(["Connections", "Tools"]));
    expect(JSON.stringify(blocks)).toContain("do not grant access");
  });

  it("shows a gateway that has not answered as missing, not as ready", () => {
    const found = groups(pageOf("tools.capabilities", state({ info: undefined }), freshView()).blocks);
    expect(found).not.toContain("Tools");
    expect(found).not.toContain("Connections");
  });
});
