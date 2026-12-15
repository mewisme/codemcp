import { describe, expect, it } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES, isModeId, type Button } from "../src/ui/presentation/actions.js";
import type { Block, GridRow } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, shellOf, topicsFor, type ViewState } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { approvalsWaiting, nextAction, operationRow, operationsView, policyView, readiness } from "../src/ui/presentation/selectors.js";
import { workspaceRows } from "../src/ui/presentation/sidebar.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { NOW, coord, operation, operations, policy, snap, state } from "./support/ui-state.js";

const grid = (blocks: Block[], label: string): Extract<Block, { t: "grid" }> => {
  const g = blocks.find((b): b is Extract<Block, { t: "grid" }> => b.t === "grid" && b.label === label);
  if (!g) throw new Error(`no grid ${label}`);
  return g;
};
const banners = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.t === "banner" ? [b.title] : []));
const allButtons = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => {
  switch (b.t) {
    case "banner": return b.actions ?? [];
    case "buttons": return b.items;
    case "grid": return b.rows.flatMap((r) => [...(r.actions ?? []), ...(r.select ? [r.select] : [])]);
    case "list": return b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]);
    default: return [];
  }
});
const rowOf = (g: Extract<Block, { t: "grid" }>, id: string): GridRow => g.rows.find((r) => r.id === id)!;
const page = (st = state(), v: Partial<ViewState> = {}) => pageOf("operations", st, { ...freshView(), ...v }).blocks;

describe("operation rows say what is known and nothing more", () => {
  it("a stop that was only asked for is 'requested', never 'confirmed'; confirmation needs an observed end", () => {
    const asked = operationRow(operation({ state: "cancel_requested", cancellable: false, terminable: false, stopDisabledReason: "A stop was already requested." }), NOW);
    expect(asked).toMatchObject({ stateLabel: "Stop requested", confirmation: "Requested only", confirmed: false, canStop: false });
    expect(asked.cancellation).toContain("not yet confirmed");
    const done = operationRow(operation({ state: "cancelled", confirmed: true, outcome: "cancelled", cancellable: false, terminable: false }), NOW);
    expect(done).toMatchObject({ stateLabel: "Stopped", confirmation: "Confirmed", confirmed: true, terminal: true, outcome: "Stopped" });
    expect(done.cancellation).toBe("Stopped, confirmed");
    const guessed = operationRow(operation({ state: "cancelled", cancellable: false }), NOW);
    expect(guessed.confirmation).toBe("Unconfirmed");
  });
  it("an unknown outcome is explained and cannot be stopped; a user-owned session is never stoppable", () => {
    const u = operationRow(operation({ state: "unknown", outcome: "unknown" }), NOW);
    expect(u).toMatchObject({ unknown: true, canStop: false, confirmation: "Unconfirmed" });
    expect(u.stopReason).toContain("reconcile");
    const mine = operationRow(operation({ kind: "debug", owner: "user", cancellable: true, terminable: true }), NOW);
    expect(mine.canStop).toBe(false);
    expect(mine.stopReason).toContain("your own session");
  });
  it("uses the gateway's reason for a disabled stop, falls back honestly, and strips paths and long ids from text", () => {
    expect(operationRow(operation({ cancellable: false, terminable: false, stopDisabledReason: "It belongs to an earlier activation." }), NOW).stopReason).toBe("It belongs to an earlier activation.");
    expect(operationRow(operation({ cancellable: false, terminable: false }), NOW).stopReason).toBe("CodeMCP cannot stop this.");
    const leaky = operationRow(operation({ summary: "run C:\\Users\\mew\\secret\\build.cmd token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF", principal: "alice" }), NOW);
    expect(JSON.stringify(leaky)).not.toMatch(/mew|abcdefghijklmnopqrstuvwxyz/);
  });
  it("preserves long operation summaries for selected detail and compact tables", () => {
    const summary = "inspect deployment artifacts and verify expected source hashes ".repeat(12);
    const op = operation({ id: "long-op", summary });
    const title = "run_command: " + summary.trim();
    expect(operationRow(op, NOW).title).toBe(title);
    const b = page(state({ operations: operations([op]) }), { selectedOperation: "long-op" });
    expect(rowOf(grid(b, "Operations"), "long-op").cells[0]?.text).toBe(title);
    expect(b.find((v) => v.t === "heading" && v.level === 3)).toMatchObject({ text: "Details: " + title });
  });
  it("running time is coarse (it must not redraw every second), finished time exact", () => {
    expect(operationRow(operation({ startedAt: NOW - 125_000, durationMs: 125_000 }), NOW).duration).toBe("2 min");
    expect(operationRow(operation({ startedAt: NOW - 20_000, durationMs: 20_000 }), NOW).duration).toBe("under 1 min");
    expect(operationRow(operation({ state: "completed", confirmed: true, durationMs: 3500 }), NOW).duration).toBe("3 s");
  });
});

describe("the Operations page", () => {
  it("is honest while the gateway is detached, while loading and when the request failed", () => {
    const detached = page(state({ snapshot: snap({ link: { state: "failed", reason: "cannot start" } }), operations: undefined }));
    expect(banners(detached)).toEqual(["Operations are unavailable"]);
    expect(JSON.stringify(detached)).toContain("Nothing is assumed to be idle");
    expect(banners(page(state({ operations: undefined })))).toEqual(["Checking operations…"]);
    const failed = page(state({ operations: undefined, operationsError: "gateway said no" }));
    expect(banners(failed)).toEqual(["Operations are unavailable"]);
    expect(JSON.stringify(failed)).toContain("gateway said no");
    expect(allButtons(failed).map((b) => b.route)).toContain("diagnostics");
  });

  it("uses fluid action layouts for Operations toolbar and details", () => {
    const op = operation({ id: "r1" });
    const blocks = page(state({ operations: operations([op]) }), { selectedOperation: op.id });
    const groups = blocks.filter((b) => b.t === "buttons");
    expect(groups.map((b) => b.layout)).toEqual(["fluid", "fluid"]);
    expect(groups[0]?.t === "buttons" ? groups[0].items.map((b) => b.label) : []).toEqual(["Stop & Deactivate", "Clean finished terminals", "Clear workspace logs", "Clear all logs", "Refresh"]);
  });
  it("an empty list says nothing is running and still offers the disabled actions with their reason", () => {
    const b = page(state({ operations: operations([]) }));
    expect(banners(b)).toContain("No operations yet");
    const g = grid(b, "Operations");
    expect(g.rows).toEqual([]);
    expect(g.empty?.title).toBe("No operations");
    const toolbar = b.find((block) => block.t === "buttons");
    expect(toolbar).toMatchObject({ t: "buttons", layout: "fluid" });
    const stopAll = allButtons(b).find((x) => x.action === "operations.stopEligibleAndDeactivate")!;
    expect(stopAll.disabledReason).toBe("Nothing blocks Deactivate; use Deactivate.");
  });

  it("shows every column the plan asks for, with kind, caller, ingress, state, time, cancellation and confirmation", () => {
    const b = page(state({ operations: operations([operation({ id: "p1" }), operation({ id: "c1", kind: "call", tool: "edit_apply", summary: "apply proposal", state: "completed", confirmed: true, outcome: "completed", blocking: false, cancellable: false, terminable: false, durationMs: 800, ingress: "openai-tunnel", principal: "bob" })]) }));
    const g = grid(b, "Operations");
    expect(g.head).toEqual(["Operation", "Kind", "Caller", "Reached through", "State", "Time", "Cancellation", "Confirmed"]);
    expect(rowOf(g, "p1").cells.map((c) => c.text)).toEqual(["run_command: npm test", "Process", "alice", "Local MCP", "Running", "2 min", "None requested", "Not applicable"]);
    expect(rowOf(g, "c1").cells.map((c) => c.text)).toEqual(["edit_apply: apply proposal", "Tool call", "bob", "OpenAI tunnel", "Completed", "under 1 s", "Not needed", "Confirmed"]);
    // every state carries an icon and a word, not colour alone
    for (const r of g.rows) expect(r.cells[4]!.icon).toBeTruthy();
  });

  it("each running row has a Stop button that names the operation id; a row that cannot be stopped shows the button disabled with its reason", () => {
    const b = page(state({ operations: operations([operation({ id: "p1" }), operation({ id: "d1", kind: "debug", owner: "user" }), operation({ id: "x1", state: "unknown", outcome: "unknown", blocking: false }), operation({ id: "e1", state: "completed", confirmed: true, cancellable: false, terminable: false, blocking: false })]) }));
    const g = grid(b, "Operations");
    expect(rowOf(g, "p1").actions).toEqual([{ label: "Stop", icon: "stop-circle", action: "operation.stop", target: "p1", danger: true }]);
    expect(rowOf(g, "d1").actions![0]).toMatchObject({ action: "operation.stop", target: "d1", disabledReason: expect.stringContaining("your own session") });
    expect(rowOf(g, "x1").actions![0]!.disabledReason).toContain("unknown");
    expect(rowOf(g, "e1").actions).toBeUndefined();
  });

  it("unknown outcomes get a warning that reconciliation needs the person's own check, and a Reconcile button", () => {
    const b = page(state({ operations: operations([operation({ id: "x1", state: "unknown", outcome: "unknown", blocking: false })]) }));
    expect(banners(b)).toContain("1 operation has an unknown outcome");
    const json = JSON.stringify(b);
    expect(json).toContain("Check them yourself outside CodeMCP");
    expect(allButtons(b).some((x) => x.action === "workspace.reconcile" && x.label === "Reconcile workspace")).toBe(true);
    expect(banners(page(state({ operations: operations([operation()]) })))).not.toContain("1 operation has an unknown outcome");
  });

  it("says when the workspace host did not answer, and when CodeMCP is winding down", () => {
    const b = page(state({ operations: operations([operation()], { hostAnswered: false, quiescing: true }) }));
    expect(banners(b)).toEqual(expect.arrayContaining(["The workspace host did not answer", "CodeMCP is winding down"]));
    expect(banners(page(state({ operations: operations([operation()]) })))).not.toContain("The workspace host did not answer");
  });

  it("says so when only part of the list is shown, and says nothing when all of it is", () => {
    const partial = page(state({ operations: operations([operation()], { counts: { running: 1, blocking: 1, unknown: 0, total: 1500 } }) }));
    expect(banners(partial)).toContain("Only part of the list is shown");
    expect(JSON.stringify(partial)).toContain("1 of 1500 operations are listed");
    expect(banners(page(state({ operations: operations([operation()]) })))).not.toContain("Only part of the list is shown");
  });

  it("Stop eligible & Deactivate is enabled only when this window is active and something stoppable blocks; otherwise it says why", () => {
    const stopAll = (st = state()) => allButtons(page(st)).find((x) => x.action === "operations.stopEligibleAndDeactivate")!;
    expect(stopAll(state({ operations: operations([operation()]) })).disabledReason).toBeUndefined();
    expect(stopAll(state({ operations: operations([operation()]), snapshot: snap({ coordination: coord({ role: "other" }) }) })).disabledReason).toBe("This window is not the active workspace.");
    expect(stopAll(state({ operations: operations([operation({ cancellable: false, terminable: false, stopDisabledReason: "x" })]) })).disabledReason).toBe("None of the 1 blocking operations can be stopped by CodeMCP.");
    expect(stopAll(state({ operations: operations([operation({ blocking: false })]) })).disabledReason).toContain("Nothing blocks Deactivate");
  });

  it("filters by kind and state with counts, keeps the selection, and shows safe details", () => {
    const st = state({ operations: operations([operation({ id: "p1" }), operation({ id: "t1", kind: "test", parentId: "call-9", generation: 3 }), operation({ id: "c1", kind: "call", state: "completed", outcome: "completed", confirmed: true, blocking: false })]) });
    const kinds = pageOf("operations", st, freshView()).blocks.filter((b) => b.t === "filters");
    expect(kinds[0]!.t === "filters" && kinds[0]!.items.map((i) => `${i.label}:${i.count}:${i.active}`)).toEqual(["All kinds:3:true", "Tool call:1:false", "Process:1:false", "Test run:1:false", "Debug session:0:false", "Browser session:0:false", "Chat task:0:false", "Managed agent:0:false", "Code kernel:0:false", "Code cell:0:false", "Program download:0:false"]);
    expect(kinds[1]!.t === "filters" && kinds[1]!.items.map((i) => `${i.label}:${i.count}`)).toEqual(["All:3", "Active:2", "Ended:1", "Outcome unknown:0"]);
    expect(grid(page(st, { opKind: "test" }), "Operations").rows.map((r) => r.id)).toEqual(["t1"]);
    expect(grid(page(st, { opState: "ended" }), "Operations").rows.map((r) => r.id)).toEqual(["c1"]);
    expect(grid(page(st, { opKind: "debug" }), "Operations").empty?.title).toBe("Nothing matches these filters");
    const detail = page(st, { selectedOperation: "t1" });
    expect(grid(detail, "Operations").rows.find((r) => r.selected)?.id).toBe("t1");
    const facts = detail.find((b): b is Extract<Block, { t: "facts" }> => b.t === "facts")!;
    expect(Object.fromEntries(facts.items.map((f) => [f.k, f.v]))).toMatchObject({ "Operation id": "t1", Kind: "Test run", "Subtask of": "call-9", Generation: "3", Outcome: "Not finished", "Blocks Deactivate": "Yes" });
    expect(JSON.stringify(detail)).toContain("Details: run_command: npm test");
    // a selection that disappeared from the list shows no stale details
    expect(JSON.stringify(page(st, { selectedOperation: "gone" }))).not.toContain("Details:");
  });

  it("is bounded: 100 rows at most, and says so", () => {
    const many = Array.from({ length: 140 }, (_, i) => operation({ id: `p${i}` }));
    const b = page(state({ operations: operations(many) }));
    expect(grid(b, "Operations").rows).toHaveLength(100);
    expect(JSON.stringify(b)).toContain("Showing 100 of 140.");
  });

  it("lists approvals that wait, as metadata only, and says what an empty queue means", () => {
    const empty = JSON.stringify(page(state({ gatewayApprovals: [] })));
    expect(empty).toContain("No approvals waiting");
    const some = page(state({ gatewayApprovals: [{ approvalId: "a1", tool: "run_command", principal: "alice", ingress: "http", createdAt: NOW - 90_000, expiresAt: NOW + 30_000 }] }));
    const list = some.find((b): b is Extract<Block, { t: "list" }> => b.t === "list")!;
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ title: "run_command", status: { label: "Waiting for you" } });
    expect(JSON.stringify(some)).toContain("Answer in the editor");
    expect(JSON.stringify(page(state({ gatewayApprovals: undefined, gatewayApprovalsError: "gateway down" })))).toContain("gateway down");
  });

  it("is JSON-safe and every button is a route or an allowlisted action with a target when it needs one", () => {
    const st = state({ operations: operations([operation({ id: "p1" }), operation({ id: "x1", state: "unknown", blocking: false })]), policy: policy("auto_execute") });
    for (const route of ["operations", "permissions"] as const) {
      const p = pageOf(route, st, { ...freshView(), selectedOperation: "p1" });
      expect(JSON.parse(JSON.stringify(p))).toEqual(p);
      for (const b of allButtons(p.blocks)) {
        expect(b.action !== undefined || b.route !== undefined, b.label).toBe(true);
        if (b.action) {
          expect(ACTION_IDS).toContain(b.action);
          const spec = ACTIONS[b.action];
          if (spec.kind === "command" && "target" in spec) expect(b.target, b.label).toBeTruthy();
        }
      }
    }
  });
});

describe("the Permissions page", () => {
  const radios = (blocks: Block[]) => blocks.find((b): b is Extract<Block, { t: "radios" }> => b.t === "radios")!;

  it("offers the five presets as one radio group with exactly the current one checked", () => {
    const r = radios(pageOf("permissions", state({ policy: policy("trusted_workspace") }), freshView()).blocks);
    expect(r.action).toBe("permissions.setMode");
    expect(r.items.map((i) => [i.id, i.checked])).toEqual([["read_only", false], ["ask", false], ["auto_execute", false], ["trusted_workspace", true], ["full_control", false]]);
    for (const i of r.items) { expect(isModeId(i.id)).toBe(true); expect(i.text.length).toBeGreaterThan(10); }
  });

  it("shows the capability matrix with the current column marked in words, and a word plus an icon for every value", () => {
    const g = grid(pageOf("permissions", state({ policy: policy("auto_execute") }), freshView()).blocks, "Capabilities by permission mode");
    expect(g.head).toEqual(["Capability", "Read Only", "Ask for Approval", "Auto Execute (current)", "Trusted Workspace", "Full Control", "Details"]);
    expect(g.pagination).toBe(false);
    expect(g.highlightCol).toBe(3);
    expect(g.rows.map((r) => r.cells[0]!.text)).toEqual(["Read", "Write", "Execute", "Network", "Control"]);
    expect(g.rows.find((r) => r.id === "matrix.execute")!.cells.slice(1, -1).map((c) => c.text)).toEqual(["Deny", "Ask", "Auto", "Auto", "Auto"]);
    expect(g.rows.find((r) => r.id === "matrix.execute")!.cells.at(-1)?.text).toContain("Run commands");
    for (const r of g.rows) for (const c of r.cells.slice(1, -1)) { expect(c.icon, c.text).toBeTruthy(); expect(["Allow", "Deny", "Ask", "Auto"]).toContain(c.text); }
  });

  it("lists what is still restricted in every mode and explains scopes and ingress", () => {
    const json = JSON.stringify(pageOf("permissions", state({ policy: policy("full_control") }), freshView()).blocks);
    expect(json).toContain("Credential files and other protected paths are still refused.");
    expect(json).toContain("Still restricted in every mode");
    expect(json).toContain("a tunnel or key with narrow scopes stays narrow, even in Full Control");
  });

  it("warns about Full Control before it is chosen and loudly once it is on", () => {
    const off = pageOf("permissions", state({ policy: policy("ask") }), freshView()).blocks;
    expect(banners(off)).toEqual(["Current mode: Ask for Approval"]);
    expect(JSON.stringify(off)).toContain("Choosing Full Control asks you to confirm.");
    const on = pageOf("permissions", state({ policy: policy("full_control") }), freshView()).blocks;
    expect(banners(on)).toEqual(["Current mode: Full Control"]);
    expect(JSON.stringify(on)).toContain("Full Control removes the approval prompts");
    expect(on.find((b) => b.t === "banner")).toMatchObject({ tone: "warn" });
  });

  it("reset to default is disabled with its reason when already default, enabled otherwise", () => {
    const reset = (mode: string) => allButtons(pageOf("permissions", state({ policy: policy(mode) }), freshView()).blocks).find((b) => b.action === "permissions.reset")!;
    expect(reset("ask").disabledReason).toBe("Already using the default, Ask for Approval.");
    expect(reset("read_only").disabledReason).toBeUndefined();
    expect(reset("read_only").label).toContain("Ask for Approval");
  });

  it("is honest when the mode is unknown: no radio group, no guessed mode", () => {
    for (const st of [state({ policy: undefined, policyError: "no workspace is active" }), state({ policy: undefined }), state({ snapshot: snap({ link: { state: "stopped" } }) })]) {
      const b = pageOf("permissions", st, freshView()).blocks;
      expect(b.some((x) => x.t === "radios")).toBe(false);
      expect(b.some((x) => x.t === "grid")).toBe(false);
    }
    expect(banners(pageOf("permissions", state({ policy: undefined, policyError: "no workspace is active" }), freshView()).blocks)).toEqual(["The permission mode is unavailable"]);
    expect(JSON.stringify(pageOf("permissions", state({ policy: undefined, policyError: "no workspace is active" }), freshView()))).toContain("no workspace is active");
    expect(banners(pageOf("permissions", state({ policy: undefined }), freshView()).blocks)).toEqual(["Checking the permission mode…"]);
  });
});

describe("the Overview and the sidebar share one set of summaries", () => {
  it("shows actionable readiness without duplicating header status in dashboard metrics", () => {
    const st = state({ policy: policy("ask"), operations: operations([operation(), operation({ id: "p2" })]),
      gatewayApprovals: [{ approvalId: "a", tool: "edit_apply", principal: "alice", ingress: "http", createdAt: NOW, expiresAt: NOW + 1 }] });
    const blocks = pageOf("overview", st, freshView()).blocks;
    expect(blocks.some((b) => b.t === "metrics")).toBe(false);
    const ready = blocks.find((b) => b.t === "banner");
    expect(ready?.t === "banner" ? ready.text : "").toContain("Ask for Approval");
    const summary = blocks.find((b) => b.t === "grid" && b.label === "Overview");
    expect(summary?.t).toBe("grid");
    if (summary?.t !== "grid") throw new Error("Overview table is missing");
    expect(summary.head).toEqual(["Name", "Group", "Status", "Details"]);
    expect(summary.pagination).toBe(false);
    expect(summary.rows.some((r) => r.id === "workspace" || r.cells[1]?.text === "This workspace")).toBe(false);
    const workspaceCard = blocks.find((b) => b.t === "list" && b.label === "Workspace");
    expect(workspaceCard?.t === "list" ? workspaceCard.items : []).toHaveLength(1);
    expect(summary.rows.filter((r) => r.cells[1]?.text === "Core").map((r) => [r.cells[0]?.text, r.cells[2]?.text])).toEqual([
      ["Operations", "2 running"], ["Permissions", "Ask for Approval"], ["Connections", expect.stringContaining("connected")],
    ]);
    expect(summary.rows.filter((r) => r.cells[1]?.text === "Integrations").map((r) => r.cells[0]?.text)).toEqual([
      "Chat Tasks", "Providers", "Browser",
    ]);
    expect(summary.rows.filter((r) => r.select).map((r) => r.select?.route)).toEqual([
      "operations", "permissions", "connections", "agents", "providers", "browser",
      "tools.activity", "runtimes", "diagnostics",
    ]);
    expect(blocks.some((b) => b.t === "cards")).toBe(false);
    expect(summary.rows.filter((r) => r.cells[1]?.text === "Advanced").map((r) => r.cells[0]?.text)).toEqual(["Tools & Data", "Runtimes & Assets", "Diagnostics"]);
    expect(blocks.some((b) => b.t === "disclosure" && b.summary === "Advanced")).toBe(false);
    expect(workspaceCard?.t === "list" ? workspaceCard.items[0]?.actions?.some((a) => a.action === "workspace.pick") : false).toBe(true);
    expect(blocks.some((b) => b.t === "heading" && b.text === "This workspace")).toBe(true);
    expect(blocks.some((b) => b.t === "heading" && b.text === "Next step")).toBe(false);
    expect(nextAction(st)).toMatchObject({ route: "operations", primary: true });
  });
  it("shows Activate here only once when this workspace is inactive", () => {
    const st = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody" }) }) });
    const blocks = pageOf("overview", st, freshView()).blocks;
    const attention = blocks.find((b) => b.t === "list" && b.label === "Needs your attention");
    expect(attention?.t === "list" ? attention.items.find((i) => i.id === "workspace")?.actions?.map((a) => a.action) : []).toEqual(["workspace.activate", "workspace.pick"]);
    expect(allButtons(blocks).filter((b) => b.action === "workspace.activate")).toHaveLength(1);
    expect(blocks.some((b) => b.t === "list" && b.label === "Workspace")).toBe(false);
    expect(blocks.some((b) => b.t === "heading" && b.text === "Next step")).toBe(false);
    expect(blocks.some((b) => b.t === "buttons" && b.label === "Next step")).toBe(false);
    expect(nextAction(st)).toMatchObject({ action: "workspace.activate" });
  });
  it("does not duplicate blocked or other-window workspace actions", () => {
    for (const coordination of [coord({ state: "blocked", role: "nobody", blockedReason: "unfinishedWrite" }), coord({ state: "active", role: "other" })]) {
      const st = state({ snapshot: snap({ coordination }) });
      const blocks = pageOf("overview", st, freshView()).blocks;
      const action = nextAction(st);
      expect(action?.action).toBe(coordination.state === "blocked" ? "workspace.reconcile" : "workspace.activate");
      expect(allButtons(blocks).filter((b) => b.action === action?.action)).toHaveLength(1);
      expect(blocks.some((b) => b.t === "heading" && b.text === "Next step")).toBe(false);
    }
  });
  it("omits redundant dashboard metrics and never reports unknown state as zero", () => {
    const quiet = pageOf("overview", state({ policy: policy("ask"), operations: operations([]), gatewayApprovals: [] }), freshView()).blocks;
    expect(quiet.some((b) => b.t === "heading" && b.text === "Next step")).toBe(false);
    expect(quiet.some((b) => b.t === "buttons" && b.label === "Next step")).toBe(false);
    const summary = (st: ReturnType<typeof state>) => pageOf("overview", st, freshView()).blocks
      .find((b) => b.t === "grid" && b.label === "Overview");
    const loading = summary(state({ policy: undefined, operations: undefined }));
    expect(loading?.t === "grid" ? loading.rows.find((r) => r.id === "overview.permissions")?.cells[2]?.text : "").toBe("Checking…");
    expect(loading?.t === "grid" ? loading.rows.find((r) => r.id === "overview.operations")?.cells[2]?.text : "").toBe("Checking…");
    const detached = summary(state({ snapshot: snap({ link: { state: "stopped" } }) }));
    expect(detached?.t === "grid" ? detached.rows.find((r) => r.id === "overview.operations")?.cells[2]?.text : "").not.toBe("0 running");
  });
  it("surfaces unknown outcomes and waiting approvals without a duplicate glossary", () => {
    const st = state({ operations: operations([operation({ state: "unknown", outcome: "unknown", blocking: false })]), gatewayApprovals: [{ approvalId: "a", tool: "x", principal: "p", ingress: "http", createdAt: NOW, expiresAt: NOW + 1 }] });
    expect(readiness(st).attention.map((a) => a.id)).toEqual(["approvals-waiting", "operations-unknown"]);
    const json = JSON.stringify(pageOf("overview", st, freshView()));
    expect(json).toContain("Needs your attention");
    expect(json).not.toContain("Words used in CodeMCP");
    expect(json).toContain("Chat Tasks");
  });
  it("sidebar rows and the header chips read the same numbers", () => {
    const st = state({ policy: policy("full_control"), operations: operations([operation(), operation({ id: "x", state: "unknown", blocking: false })]), gatewayApprovals: [] });
    const rows = workspaceRows(st);
    expect(rows.find((r) => r.id === "ws.mode")).toMatchObject({ label: "Permissions", description: "Full Control", icon: "warning", command: { args: ["permissions"] } });
    expect(rows.find((r) => r.id === "ws.operations")).toMatchObject({ label: "Operations", description: "1 running · 1 unknown outcome" });
    expect(rows.find((r) => r.id === "ws.approvals")).toBeUndefined();
    const chips = shellOf(st, "overview").chips;
    expect(chips.find((c) => c.label === "Mode")!.status).toBe("Full Control");
    expect(chips.find((c) => c.label === "Operations")!.status).toBe("1 unknown outcome");
    const view = operationsView(st);
    expect(view.state === "ready" && view.running).toBe(1);
  });
  it("the sidebar says unknown when the gateway has not answered, and counts waiting approvals from the gateway first", () => {
    const rows = workspaceRows(state({ policy: undefined, operations: undefined }));
    expect(rows.find((r) => r.id === "ws.mode")!.description).toBe("Checking…");
    expect(rows.find((r) => r.id === "ws.operations")).toMatchObject({ label: "Operations", description: "Checking…" });
    expect(workspaceRows(state({ snapshot: snap({ link: { state: "stopped" } }) })).find((r) => r.id === "ws.operations")!.description).toBe("Not available");
    expect(approvalsWaiting(state({ gatewayApprovals: [], approvals: { pending: [{ tool: "t", principal: "p", sinceUnixMs: 1 }], history: [] } }))).toBe(0);
    expect(approvalsWaiting(state({ approvals: { pending: [{ tool: "t", principal: "p", sinceUnixMs: 1 }], history: [] } }))).toBe(1);
    expect(workspaceRows(state({ policy: policy("ask"), gatewayApprovals: [{ approvalId: "a", tool: "t", principal: "p", ingress: "http", createdAt: 1, expiresAt: 2 }] })).find((r) => r.id === "ws.operations")).toMatchObject({ label: "Operations", description: "Checking… · 1 approval waiting", icon: "bell" });
  });
  it("the status words never leak paths, tokens or secrets from operation text", () => {
    const st = state({ policy: policy("ask"), operations: operations([operation({ summary: "cat C:\\Users\\mew\\.ssh\\id_rsa", tool: "run_command", principal: "tok-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF" })]) });
    for (const route of ROUTES) expect(JSON.stringify(pageOf(route, st, freshView())), route).not.toMatch(/mew|id_rsa|abcdefghijklmnopqrstuvwxyz/);
    expect(JSON.stringify(workspaceRows(st))).not.toMatch(/mew|id_rsa/);
  });
  it("each page asks only for the facts it shows", () => {
    expect(topicsFor("operations").sort()).toEqual(["approvals", "logs", "operations"]);
    expect(topicsFor("permissions")).toEqual(["policy"]);
    expect(topicsFor("overview")).toEqual(expect.arrayContaining(["operations", "policy", "approvals"]));
    expect(topicsFor("providers")).not.toContain("operations");
  });
});

describe("the new actions pass the same strict gate", () => {
  it("accepts the new action ids with a valid target and rejects every unknown or malformed one", () => {
    expect(decodeWebviewMessage({ type: "action", action: "operation.stop", target: "op-1" })).toEqual({ type: "action", action: "operation.stop", target: "op-1" });
    expect(decodeWebviewMessage({ type: "action", action: "permissions.setMode", target: "full_control" })).toEqual({ type: "action", action: "permissions.setMode", target: "full_control" });
    expect(decodeWebviewMessage({ type: "action", action: "operations.stopEligibleAndDeactivate" })).toEqual({ type: "action", action: "operations.stopEligibleAndDeactivate" });
    expect(decodeWebviewMessage({ type: "action", action: "permissions.reset" })).toEqual({ type: "action", action: "permissions.reset" });
    expect(decodeWebviewMessage({ type: "action", action: "ui.operation.filterKind", target: "process" })).toEqual({ type: "action", action: "ui.operation.filterKind", target: "process" });
    expect(decodeWebviewMessage({ type: "navigate", route: "operations" })).toEqual({ type: "navigate", route: "operations" });
    expect(decodeWebviewMessage({ type: "navigate", route: "permissions" })).toEqual({ type: "navigate", route: "permissions" });
    const bad: unknown[] = [
      { type: "action", action: "operation.stop" },
      { type: "action", action: "operation.stop", target: "../op" },
      { type: "action", action: "operation.stop", target: "x".repeat(81) },
      { type: "action", action: "operation.stop", targets: ["a", "b"] },
      { type: "action", action: "operation.stopAll", target: "op-1" },
      { type: "action", action: "operations.stop", target: "op-1" },
      { type: "action", action: "permissions.setMode" },
      { type: "action", action: "permissions.setMode", target: "full control" },
      { type: "action", action: "policy.set", target: "full_control" },
      { type: "action", action: "coordinator.reconcile" },
      { type: "action", action: "permissions.setMode", target: "full_control", confirmed: true },
      { type: "navigate", route: "operation" },
    ];
    for (const m of bad) expect(decodeWebviewMessage(m), JSON.stringify(m)).toBeUndefined();
  });
  it("the Full Control action carries no confirmation of its own: the page cannot say 'confirmed'", () => {
    expect(ACTIONS["permissions.setMode"]).toEqual({ kind: "command", command: "codemcp.permissions.setMode", target: "mode" });
    expect(decodeWebviewMessage({ type: "action", action: "permissions.setMode", target: "full_control", confirmed: true })).toBeUndefined();
  });
  it("a target is acted on only while it still exists in live state", () => {
    const st = state({ operations: operations([operation({ id: "p1" })], { blockers: [operation({ id: "b1" })] }), agents: [], policy: policy("ask") });
    expect(knownTarget("operation", "codemcp.operations.stop", "p1", st)).toBe(true);
    expect(knownTarget("operation", "codemcp.operations.stop", "b1", st)).toBe(true);
    expect(knownTarget("operation", "codemcp.operations.stop", "gone", st)).toBe(false);
    expect(knownTarget("operation", "codemcp.operations.stop", "p1", state())).toBe(false);
    expect(knownTarget("mode", "codemcp.permissions.setMode", "full_control", st)).toBe(true);
    expect(knownTarget("mode", "codemcp.permissions.setMode", "root", st)).toBe(false);
  });
  it("in-page actions change only page state, and only for valid targets; selecting again closes the details", () => {
    const st = state({ operations: operations([operation({ id: "p1" })]) });
    const v = freshView();
    expect(applyUi("select-operation", "p1", st, v)).toMatchObject({ selectedOperation: "p1" });
    expect(applyUi("select-operation", "p1", st, { ...v, selectedOperation: "p1" })?.selectedOperation).toBeUndefined();
    expect(applyUi("select-operation", "nope", st, v)).toBeUndefined();
    expect(applyUi("filter-operation-kind", "debug", st, v)).toMatchObject({ opKind: "debug" });
    expect(applyUi("filter-operation-kind", "everything", st, v)).toBeUndefined();
    expect(applyUi("filter-operation-state", "unknown", st, v)).toMatchObject({ opState: "unknown" });
    expect(applyUi("filter-operation-state", "weird", st, v)).toBeUndefined();
    expect(applyUi("filter-operation-state", undefined, st, v)).toBeUndefined();
    expect(policyView(state({ policy: policy("ask") }))).toMatchObject({ state: "ready", mode: "ask", isDefault: true, fullControl: false });
  });
});

describe("terminals on the Operations page", () => {
  it("offers Clean up completed terminals as a plain action (no stop, no confirmation) and says what it keeps", () => {
    const blocks = page(state({ operations: operations([operation()]) }));
    const clean = allButtons(blocks).find((b) => b.action === "terminals.cleanup");
    expect(clean).toBeDefined();
    expect(clean!.danger).toBeUndefined();
    expect(clean!.label).not.toMatch(/stop|kill/i);
    expect(ACTIONS["terminals.cleanup"]).toEqual({ kind: "command", command: "codemcp.terminals.cleanup" });
    expect(ACTIONS["terminal.open"]).toEqual({ kind: "command", command: "codemcp.terminals.open", target: "operation" });
  });

  it("offers Open terminal for a selected process, test or command call, targeting that operation, and for nothing else", () => {
    const sel = (o: ReturnType<typeof operation>) => allButtons(page(state({ operations: operations([o]) }), { selectedOperation: o.id })).filter((b) => b.action === "terminal.open");
    expect(sel(operation({ id: "p1", kind: "process" }))).toMatchObject([{ action: "terminal.open", target: "p1" }]);
    expect(sel(operation({ id: "t1", kind: "test", tool: "test_run", summary: "pytest" }))).toHaveLength(1);
    expect(sel(operation({ id: "c1", kind: "call", tool: "run_command", summary: "ls" }))).toHaveLength(1);
    expect(sel(operation({ id: "c2", kind: "call", tool: "file_read", summary: "a.txt" }))).toHaveLength(0);
    expect(sel(operation({ id: "d1", kind: "debug", tool: "debug_launch", summary: "node" }))).toHaveLength(0);
  });

  it("keeps Open terminal after the run ended (the terminal outlives it) but Stop only while it runs", () => {
    const ended = operation({ id: "p9", state: "completed", blocking: false, cancellable: false, terminable: false, outcome: "completed" });
    const buttons = allButtons(page(state({ operations: operations([ended]) }), { selectedOperation: "p9" }));
    expect(buttons.some((b) => b.action === "terminal.open")).toBe(true);
    expect(buttons.filter((b) => b.action === "operation.stop").length).toBe(0);
  });
});