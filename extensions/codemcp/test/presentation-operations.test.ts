import { describe, expect, it } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES, isModeId, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor, type ViewState } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { approvalsWaiting, nextAction, operationRow, operationsView, policyView, readiness } from "../src/ui/presentation/selectors.js";
import { inspectSidebar, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { NOW, coord, operation, operations, policy, snap, state } from "./support/ui-state.js";

const banners = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.t === "banner" || b.t === "card" ? [b.title] : []));
const allButtons = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => {
  switch (b.t) {
    case "split": return [...allButtons(b.primary), ...allButtons(b.detail)];
    case "banner": return b.actions ?? [];
    case "buttons": return b.items;
    case "rows": return b.items.flatMap((r) => [...(r.button ? [r.button] : []), ...(r.go ? [r.go] : [])]);
    case "card": return [...(b.button ? [b.button] : []), ...(b.buttons ?? []), ...(b.link ? [b.link] : []), ...allButtons(b.body ?? [])];
    case "toolbar": return [...(b.leadButtons ?? []), ...(b.buttons ?? [])];
    case "disclosure": return allButtons(b.blocks);
    case "grid": return b.rows.flatMap((r) => [...(r.actions ?? []), ...(r.select ? [r.select] : [])]);
    case "list": return b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]);
    case "heading": return b.link ? [b.link] : [];
    default: return [];
  }
});
const flat = (blocks: Block[]): Block[] => blocks.flatMap((b) => (b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]));
const rowsOf = (blocks: Block[]): Row[] => flat(blocks).flatMap((b) => (b.t === "rows" ? b.items.filter((r) => r.id !== "workspace.deactivate") : []));
const cards = (blocks: Block[]) => flat(blocks).filter((b): b is Extract<Block, { t: "card" }> => b.t === "card");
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
  it("preserves long operation summaries in the running card and its details", () => {
    const summary = "inspect deployment artifacts and verify expected source hashes ".repeat(12);
    const op = operation({ id: "long-op", summary });
    const title = "run_command: " + summary.trim();
    expect(operationRow(op, NOW).title).toBe(title);
    const card = cards(page(state({ operations: operations([op]) })))[0]!;
    expect(card.title).toBe(title);
    expect(card.body?.find((b) => b.t === "disclosure")).toMatchObject({ summary: "Details: " + title });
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

  it("shows four tabs with running and waiting counts, and keeps cleanup under Maintenance in the head", () => {
    const st = state({ operations: operations([operation({ id: "r1" })]), gatewayApprovals: [] });
    const p = pageOf("operations", st, freshView());
    const tabs = p.blocks.find((b) => b.t === "filters" && b.tabs === true);
    expect(tabs?.t === "filters" ? tabs.items.map((i) => [i.target, i.count, i.active]) : []).toEqual([["running", 1, true], ["approvals", 0, false], ["logs", undefined, false], ["history", undefined, false]]);
    expect(p.head?.buttons?.map((b) => b.action)).toEqual(["data.refresh"]);
    expect(p.head?.menu?.items.map((b) => b.action)).toEqual(["terminals.cleanup", "logs.clearWorkspace", "logs.clearAll"]);
  });

  it("an empty list says nothing is running and still offers Stop & Deactivate, disabled with its reason", () => {
    const b = page(state({ operations: operations([]) }));
    expect(rowsOf(b)).toEqual([]);
    expect(b.find((v) => v.t === "rows" && v.items.length === 0)).toMatchObject({ empty: { title: "Nothing is running" } });
    const stopAll = allButtons(b).find((x) => x.action === "operations.stopEligibleAndDeactivate")!;
    expect(stopAll.disabledReason).toBe("Nothing blocks Deactivate; use Deactivate.");
  });

  it("a running operation is a card with its facts, Stop apart from opening it, and a word for what it blocks", () => {
    const b = page(state({ operations: operations([operation({ id: "p1" }), operation({ id: "c1", kind: "subagent", principal: "bob" })]) }));
    const [p1, c1] = cards(b);
    expect(p1).toMatchObject({ title: "run_command: npm test", text: "Running · alice" });
    expect(p1!.buttons?.map((x) => x.action)).toEqual(["terminal.open"]);
    expect(c1!.buttons?.map((x) => x.route)).toEqual(["subagent"]);
    const bar = p1!.body!.find((x) => x.t === "toolbar");
    expect(bar).toMatchObject({ lead: { label: "Blocks workspace deactivation", tone: "warn" }, buttons: [{ label: "Stop", action: "operation.stop", target: "p1", danger: true }] });
    expect(b.find((x) => x.t === "toolbar")).toMatchObject({ status: { tone: "warn", label: "2 operations block Deactivate." } });
  });

  it("history rows carry kind, caller, ingress, time and state; many running ones are rows too", () => {
    const st = state({ operations: operations([operation({ id: "c1", kind: "call", tool: "edit_apply", summary: "apply proposal", state: "completed", confirmed: true, outcome: "completed", blocking: false, cancellable: false, terminable: false, durationMs: 800, ingress: "openai-tunnel", principal: "bob" })]) });
    const [row] = rowsOf(page(st, { opTab: "history" }));
    expect(row).toMatchObject({ title: "edit_apply: apply proposal", text: "Tool call · bob · OpenAI tunnel · 800 ms", status: { label: "Completed" }, go: { action: "ui.operation.select", target: "c1" } });
    expect(row!.status!.icon).toBeTruthy();
    expect(rowsOf(page(state({ operations: operations(Array.from({ length: 4 }, (_, i) => operation({ id: `p${i}` }))) })))).toHaveLength(4);
  });

  it("a Stop that cannot be used stays visible with its reason, on a running or a lost operation", () => {
    const stops = (st = state(), v: Partial<ViewState> = {}) => allButtons(page(st, v)).filter((x) => x.action === "operation.stop");
    const running = state({ operations: operations([operation({ id: "d1", kind: "debug", owner: "user" })]) });
    expect(stops(running)[0]).toMatchObject({ target: "d1", disabledReason: expect.stringContaining("your own session") });
    expect(JSON.stringify(page(running))).toContain("your own session");
    const lost = state({ operations: operations([operation({ id: "x1", state: "unknown", outcome: "unknown", blocking: false }), operation({ id: "e1", state: "completed", confirmed: true, cancellable: false, terminable: false, blocking: false })]) });
    expect(stops(lost, { opTab: "history", selectedOperation: "x1" })[0]!.disabledReason).toContain("unknown");
    expect(stops(lost, { opTab: "history", selectedOperation: "e1" })).toEqual([]);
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
    expect(JSON.stringify(partial)).toContain("1 of 1500 operations are listed");
    expect(JSON.stringify(page(state({ operations: operations([operation()]) })))).not.toContain("operations are listed");
  });

  it("Stop eligible & Deactivate is enabled only when this window is active and something stoppable blocks; otherwise it says why", () => {
    const stopAll = (st = state()) => allButtons(page(st)).find((x) => x.action === "operations.stopEligibleAndDeactivate")!;
    expect(stopAll(state({ operations: operations([operation()]) })).disabledReason).toBeUndefined();
    expect(stopAll(state({ operations: operations([operation()]), snapshot: snap({ coordination: coord({ role: "other" }) }) })).disabledReason).toBe("This window is not the active workspace.");
    expect(stopAll(state({ operations: operations([operation({ cancellable: false, terminable: false, stopDisabledReason: "x" })]) })).disabledReason).toBe("None of the 1 blocking operations can be stopped by CodeMCP.");
    expect(stopAll(state({ operations: operations([operation({ blocking: false })]) })).disabledReason).toContain("Nothing blocks Deactivate");
  });

  it("counts in a tab's filters only what that tab lists", () => {
    const ended = [1, 2, 3].map((n) => operation({ id: `done-${n}`, state: "completed", confirmed: true, blocking: false }));
    const st = state({ operations: operations([operation(), ...ended]) });
    const option = (opTab: ViewState["opTab"]) => { const b = page(st, { opTab }).find((x) => x.t === "toolbar"); return b?.t === "toolbar" ? b.pickers!.find((p) => p.id === "op-kind")!.options.find((o) => o.value === "process")!.label : undefined; };
    expect(option("running")).toBe("Process (1)");
    expect(option("history")).toBe("Process (3)");
  });
  it("filters by kind, caller and outcome with pickers, keeps the selection, and shows safe details", () => {
    const st = state({ operations: operations([operation({ id: "p1" }), operation({ id: "t1", kind: "test", parentId: "call-9", generation: 3, state: "completed", outcome: "completed", confirmed: true, blocking: false }), operation({ id: "c1", kind: "call", state: "completed", outcome: "completed", confirmed: true, blocking: false, principal: "bob" })]) });
    const picks = (v: Partial<ViewState>) => { const b = page(st, v).find((x) => x.t === "toolbar"); return b?.t === "toolbar" ? b.pickers! : []; };
    expect(picks({ opTab: "history" }).map((x) => x.action)).toEqual(["ui.operation.filterKind", "ui.operation.filterCaller", "ui.operation.filterState"]);
    expect(picks({})[0]!.options.map((o) => o.value)).toContain("debug");
    expect(picks({})[1]!.options.map((o) => o.value)).toEqual(["all", "alice", "bob"]);
    expect(rowsOf(page(st, { opTab: "history", opKind: "test" })).map((r) => r.id)).toEqual(["t1"]);
    expect(rowsOf(page(st, { opTab: "history", opCaller: "bob" })).map((r) => r.id)).toEqual(["c1"]);
    expect(rowsOf(page(st, { opTab: "history", opState: "unknown" }))).toEqual([]);
    const detail = page(st, { opTab: "history", selectedOperation: "t1" });
    expect(rowsOf(detail).find((r) => r.selected)?.id).toBe("t1");
    const disclosure = cards(detail)[0]!.body!.find((b): b is Extract<Block, { t: "disclosure" }> => b.t === "disclosure")!;
    expect(disclosure.open).toBe(true);
    const facts = disclosure.blocks.find((b): b is Extract<Block, { t: "facts" }> => b.t === "facts")!;
    expect(Object.fromEntries(facts.items.map((f) => [f.k, f.v]))).toMatchObject({ "Operation id": "t1", Kind: "Test run", "Subtask of": "call-9", Generation: "3", "Blocks Deactivate": "No" });
    // a selection that disappeared from the list shows no stale details
    expect(JSON.stringify(page(st, { opTab: "history", selectedOperation: "gone" }))).not.toContain("Details:");
  });

  it("is bounded: 100 rows at most, and says so", () => {
    const many = Array.from({ length: 140 }, (_, i) => operation({ id: `p${i}` }));
    const b = page(state({ operations: operations(many) }));
    expect(rowsOf(b)).toHaveLength(100);
    expect(JSON.stringify(b)).toContain("Showing 100 of 140.");
  });

  it("lists approvals that wait, as metadata only, and announces them without switching tab", () => {
    expect(JSON.stringify(page(state({ gatewayApprovals: [] }), { opTab: "approvals" }))).toContain("No approvals waiting");
    const st = state({ gatewayApprovals: [{ approvalId: "a1", tool: "run_command", principal: "alice", ingress: "http", createdAt: NOW - 90_000, expiresAt: NOW + 30_000 }] });
    const running = page(st);
    expect(banners(running)).not.toContain("1 approval waits for you");
    expect(allButtons(running)).toContainEqual(expect.objectContaining({ label: "1 approval waits for you", action: "ui.operation.tab", target: "approvals", link: true }));
    expect(rowsOf(running)).not.toContainEqual(expect.objectContaining({ title: "run_command" }));
    const some = page(st, { opTab: "approvals" });
    expect(rowsOf(some)).toEqual([expect.objectContaining({ title: "run_command", status: expect.objectContaining({ label: "Waiting for you" }) })]);
    expect(JSON.stringify(some)).toContain("Answer in the editor");
    expect(JSON.stringify(page(state({ gatewayApprovals: undefined, gatewayApprovalsError: "gateway down" }), { opTab: "approvals" }))).toContain("gateway down");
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
  const view = (mode: string, permissionPreview?: string) => pageOf("permissions", state({ policy: policy(mode) }), { ...freshView(), permissionPreview });
  const split = (blocks: Block[]) => blocks.find((b): b is Extract<Block, { t: "split" }> => b.t === "split")!;
  const rowsIn = (blocks: Block[]) => blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
  const detailButtons = (blocks: Block[]) => split(blocks).detail.flatMap((b) => (b.t === "buttons" ? b.items : []));

  it("lists the five presets with the current one marked in words, and choosing one only previews it", () => {
    const list = rowsIn(split(view("trusted_workspace").blocks).primary);
    expect(list.map((r) => [r.go?.action, r.go?.target])).toEqual(["read_only", "ask", "auto_execute", "trusted_workspace", "full_control"].map((id) => ["ui.permissions.preview", id]));
    expect(list.filter((r) => r.status?.label === "Current mode").map((r) => r.id)).toEqual(["mode.trusted_workspace"]);
    for (const r of list) expect(isModeId(r.go!.target!)).toBe(true);
  });

  it("previews another mode's effective rights without applying it, and applies only through the explicit button", () => {
    const now = view("auto_execute").blocks;
    expect(rowsIn(split(now).detail).map((r) => r.title)).toEqual(["Read and search", "File changes", "Commands and tests", "Web actions", "Control actions"]);
    expect(rowsIn(split(now).detail)[2]!.status?.label).toBe("Allow");
    expect(detailButtons(now).map((b) => b.action)).toEqual(["permissions.reset"]);
    const preview = view("auto_execute", "read_only").blocks;
    expect(rowsIn(split(preview).detail)[2]!.status?.label).toBe("Denied");
    expect(rowsIn(split(preview).primary).find((r) => r.selected)?.id).toBe("mode.read_only");
    expect(detailButtons(preview)[0]).toMatchObject({ action: "permissions.setMode", target: "read_only", primary: true });
    const st = state({ policy: policy("ask") });
    expect(applyUi("permissions-preview", "read_only", st, freshView())?.permissionPreview).toBe("read_only");
    expect(applyUi("permissions-preview", "root", st, freshView())).toBeUndefined();
  });

  it("warns about Full Control before it is chosen and once it is on", () => {
    expect(JSON.stringify(view("ask"))).not.toContain("Full Control removes the approval prompts");
    expect(JSON.stringify(view("ask", "full_control"))).toContain("Choosing Full Control asks you to confirm.");
    expect(JSON.stringify(view("full_control"))).toContain("Full Control removes the approval prompts");
  });

  it("reset to default is disabled with its reason when already default, enabled otherwise", () => {
    const reset = (mode: string) => detailButtons(view(mode).blocks).find((b) => b.action === "permissions.reset")!;
    expect(reset("ask").disabledReason).toBe("Already using the default, Ask for Approval.");
    expect(reset("read_only").disabledReason).toBeUndefined();
    expect(reset("read_only").label).toContain("Ask for Approval");
  });

  it("is honest when the mode is unknown: no mode list, no guessed mode", () => {
    for (const st of [state({ policy: undefined, policyError: "no workspace is active" }), state({ policy: undefined }), state({ snapshot: snap({ link: { state: "stopped" } }) })]) {
      const p = pageOf("permissions", st, freshView());
      expect(p.blocks.some((x) => x.t === "split")).toBe(false);
      expect(p.head).toBeUndefined();
    }
    expect(banners(pageOf("permissions", state({ policy: undefined, policyError: "no workspace is active" }), freshView()).blocks)).toEqual(["The permission mode is unavailable"]);
    expect(JSON.stringify(pageOf("permissions", state({ policy: undefined, policyError: "no workspace is active" }), freshView()))).toContain("no workspace is active");
    expect(banners(pageOf("permissions", state({ policy: undefined }), freshView()).blocks)).toEqual(["Checking the permission mode…"]);
  });
});

describe("the Overview and the sidebar share one set of summaries", () => {
  const rows = (blocks: Block[]) => blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
  const cards = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { t: "card" }> => b.t === "card");
  const menu = (st: ReturnType<typeof state>) => pageOf("overview", st, freshView()).head?.menu?.items.map((b) => b.action);
  it("leads with the one thing to do and lists what runs, the access and the environment as rows", () => {
    const st = state({ policy: policy("ask"), operations: operations([operation(), operation({ id: "p2" })]),
      gatewayApprovals: [{ approvalId: "a", tool: "edit_apply", principal: "alice", ingress: "http", createdAt: NOW, expiresAt: NOW + 1 }] });
    const blocks = pageOf("overview", st, freshView()).blocks;
    expect(blocks.some((b) => b.t === "grid" || b.t === "metrics" || b.t === "banner")).toBe(false);
    expect(cards(blocks)).toHaveLength(1);
    expect(cards(blocks)[0]?.button).toMatchObject({ action: "ui.operation.tab", target: "approvals" });
    const all = rows(blocks);
    expect(all.filter((r) => r.id.startsWith("op.")).map((r) => r.go?.route)).toEqual(["operations", "operations"]);
    expect(all.find((r) => r.id === "permissions")).toMatchObject({ title: "Ask for Approval", go: { route: "permissions" } });
    expect(all.find((r) => r.id === "local")?.go).toMatchObject({ action: "ui.connections.tab", target: "local" });
    expect(all.find((r) => r.id === "runtimes")?.go).toMatchObject({ route: "runtimes" });
    expect(all.find((r) => r.id === "browser")?.go).toMatchObject({ route: "browser" });
    expect(menu(st)).toEqual(["workspace.pick", "workspace.deactivate"]);
    expect(nextAction(st)).toMatchObject({ action: "ui.operation.tab", target: "approvals", primary: true });
  });
  it("shows Activate here only once when this workspace is inactive", () => {
    const st = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody" }) }) });
    const blocks = pageOf("overview", st, freshView()).blocks;
    expect(cards(blocks)[0]?.button).toMatchObject({ action: "workspace.activate" });
    expect(allButtons(blocks).filter((b) => b.action === "workspace.activate")).toHaveLength(1);
    expect(menu(st)).toEqual(["workspace.pick"]);
    expect(nextAction(st)).toMatchObject({ action: "workspace.activate" });
  });
  it("a failed gateway opens the page with its cause and the way back", () => {
    const blocks = pageOf("overview", state({ snapshot: snap({ link: { state: "failed", reason: "cannot start" } }) }), freshView()).blocks;
    const first = blocks[0];
    expect(first).toMatchObject({ t: "card", tone: "error", text: "cannot start", button: { route: "diagnostics" }, buttons: [{ action: "gateway.restart", danger: true }] });
  });
  it("does not duplicate blocked or other-window workspace actions", () => {
    for (const coordination of [coord({ state: "blocked", role: "nobody", blockedReason: "unfinishedWrite" }), coord({ state: "active", role: "other" })]) {
      const st = state({ snapshot: snap({ coordination }) });
      const blocks = pageOf("overview", st, freshView()).blocks;
      const action = nextAction(st);
      expect(action?.action).toBe(coordination.state === "blocked" ? "workspace.reconcile" : "workspace.activate");
      expect(allButtons(blocks).filter((b) => b.action === action?.action)).toHaveLength(1);
    }
  });
  it("never reports unknown state as zero", () => {
    const status = (st: ReturnType<typeof state>) => rows(pageOf("overview", st, freshView()).blocks).find((r) => r.id === "operations")?.status?.label;
    expect(status(state({ policy: undefined, operations: undefined }))).toBe("Checking…");
    expect(rows(pageOf("overview", state({ policy: undefined }), freshView()).blocks).find((r) => r.id === "permissions")?.text).toBe("Checking…");
    expect(status(state({ snapshot: snap({ link: { state: "stopped" } }) }))).not.toBe("0 running");
  });
  it("surfaces waiting approvals first and unknown outcomes right after", () => {
    const st = state({ operations: operations([operation({ state: "unknown", outcome: "unknown", blocking: false })]), gatewayApprovals: [{ approvalId: "a", tool: "x", principal: "p", ingress: "http", createdAt: NOW, expiresAt: NOW + 1 }] });
    expect(readiness(st).attention.map((a) => a.id)).toEqual(["approvals-waiting", "operations-unknown"]);
    const blocks = pageOf("overview", st, freshView()).blocks;
    expect(rows(blocks).find((r) => r.id === "operations-unknown")?.button).toMatchObject({ route: "operations" });
    expect(cards(blocks)).toHaveLength(1);
  });
  const workspaceRows = (st: ReturnType<typeof state>) => inspectSidebar(sidebarModel(st));
  it("sidebar rows and the header read the same numbers", () => {
    const st = state({ policy: policy("full_control"), operations: operations([operation(), operation({ id: "x", state: "unknown", blocking: false })]), gatewayApprovals: [] });
    const rows = workspaceRows(st);
    expect(rows.find((r) => r.id === "ws.mode")).toMatchObject({ label: "Permissions", description: "Full Control", icon: "warning", command: { args: ["permissions"] } });
    expect(rows.find((r) => r.id === "ws.operations")).toMatchObject({ label: "Operations", description: "1 running · 1 unknown outcome" });
    expect(rows.find((r) => r.id === "ws.approvals")).toBeUndefined();
    // Full Control is unusual enough to stay in sight in the header.
    expect(shellOf(st, "overview").activity.elevated).toBe("Elevated access: Full Control");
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
    const st = state({ operations: operations([operation({ id: "p1" })], { blockers: [operation({ id: "b1" })] }), policy: policy("ask") });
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
    const clean = pageOf("operations", state({ operations: operations([operation()]) }), freshView()).head!.menu!.items.find((b) => b.action === "terminals.cleanup");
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
    const buttons = allButtons(page(state({ operations: operations([ended]) }), { opTab: "history", selectedOperation: "p9" }));
    expect(buttons.some((b) => b.action === "terminal.open")).toBe(true);
    expect(buttons.filter((b) => b.action === "operation.stop").length).toBe(0);
  });
});