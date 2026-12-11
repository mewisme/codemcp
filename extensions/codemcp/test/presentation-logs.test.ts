import { describe, expect, it } from "vitest";
import type { LogInfo } from "../src/workspace/exec-log.js";
import { ACTIONS, type Button } from "../src/ui/presentation/actions.js";
import type { Block, GridRow } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import { NOW, operation, operations, state } from "./support/ui-state.js";

const log = (over: Partial<LogInfo> = {}): LogInfo => ({
  id: "log-1", source: "process", title: "npm test", ref: undefined, operationId: "call-1", generation: 1, workspace: "ws-here", expiresAt: NOW + 5 * 3_600_000, state: "ended", status: "exit code 0",
  startedAt: NOW - 60_000, endedAt: NOW - 30_000, bytes: 2048, capped: false, droppedBytes: 0, failed: false, ...over,
});
const facts = (logs: LogInfo[], over: { enabled?: boolean; currentWorkspace?: string | null; autoCleanup?: boolean } = {}) => ({ enabled: over.enabled ?? true, autoCleanup: over.autoCleanup ?? true, retentionMs: 5 * 3_600_000, currentWorkspace: over.currentWorkspace === undefined ? "ws-here" : over.currentWorkspace, logs });
const page = (logs = facts([])) => pageOf("operations", state({ operations: operations([operation({ id: "proc-1", kind: "process", state: "completed", blocking: false, parentId: "call-1" }), operation({ id: "proc-2", kind: "process", state: "completed", blocking: false, parentId: "call-2" })]), logs }), freshView()).blocks;
const buttons = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => (b.t === "buttons" ? b.items : b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : []));
const grid = (blocks: Block[], label: string) => blocks.find((b): b is Extract<Block, { t: "grid" }> => b.t === "grid" && b.label === label)!;
const row = (g: Extract<Block, { t: "grid" }>, id: string): GridRow => g.rows.find((r) => r.id === id)!;

describe("execution logs on the Operations page", () => {
  it("asks for the logs topic, and a log target is valid only while that log is listed", () => {
    expect(topicsFor("operations")).toContain("logs");
    const st = state({ logs: facts([log()]) });
    expect(knownTarget("log", "codemcp.logs.open", "log-1", st)).toBe(true);
    expect(knownTarget("log", "codemcp.logs.open", "log-2", st)).toBe(false);
    expect(ACTIONS["log.open"]).toEqual({ kind: "command", command: "codemcp.logs.open", target: "log" });
  });

  it("lists this workspace's logs first and labels the others without naming them", () => {
    const blocks = page(facts([log({ id: "other", workspace: "ws-secret-other", title: "other run", startedAt: NOW - 10_000 }), log({ id: "mine", startedAt: NOW - 50_000 })]));
    const g = grid(blocks, "Execution logs");
    expect(g.rows.map((r) => r.id)).toEqual(["log.mine", "log.other"]);
    expect(g.rows.map((r) => r.cells[2]!.text)).toEqual(["This workspace", "Another workspace"]);
    expect(JSON.stringify(blocks)).not.toContain("ws-secret-other");
    expect(g.rows[0]!.actions).toEqual([{ label: "Open log", icon: "output", action: "log.open", target: "mine" }]);
  });

  it("gives Open log to the rows that have a log, by process id or by the starting call, and picks the newest", () => {
    const blocks = page(facts([log({ id: "a", ref: "proc-1", startedAt: NOW - 90_000 }), log({ id: "b", operationId: "call-2", startedAt: NOW - 5_000 }), log({ id: "c", operationId: "call-2", startedAt: NOW - 20_000 })]));
    const g = grid(blocks, "Operations");
    expect(row(g, "proc-1").actions?.filter((b) => b.action === "log.open").map((b) => b.target)).toEqual(["a"]);
    expect(row(g, "proc-2").actions?.filter((b) => b.action === "log.open").map((b) => b.target)).toEqual(["b"]);
    const none = grid(page(facts([log({ ref: "proc-9", operationId: "call-9" })])), "Operations");
    expect(row(none, "proc-1").actions).toBeUndefined();
  });

  it("has the two clean buttons in the action bar and the Logs section, disabled with a reason when there is nothing to clear", () => {
    const withLogs = buttons(page(facts([log(), log({ id: "o", workspace: "x" })]))).filter((b) => b.action === "logs.clearWorkspace" || b.action === "logs.clearAll");
    expect(withLogs.map((b) => b.action).sort()).toEqual(["logs.clearAll", "logs.clearAll", "logs.clearWorkspace", "logs.clearWorkspace"]);
    expect(withLogs.every((b) => b.disabledReason === undefined)).toBe(true);
    const onlyOthers = buttons(page(facts([log({ workspace: "x" })]))).filter((b) => b.action === "logs.clearWorkspace");
    expect(onlyOthers.every((b) => b.disabledReason !== undefined)).toBe(true);
    const noWorkspace = buttons(page(facts([log()], { currentWorkspace: null }))).filter((b) => b.action === "logs.clearWorkspace");
    expect(noWorkspace[0]!.disabledReason).toContain("No workspace");
    const empty = buttons(page(facts([]))).filter((b) => b.action === "logs.clearAll");
    expect(empty.every((b) => b.disabledReason !== undefined)).toBe(true);
    expect(ACTIONS["logs.clearWorkspace"]).toEqual({ kind: "command", command: "codemcp.logs.clearWorkspace" });
    expect(ACTIONS["logs.clearAll"]).toEqual({ kind: "command", command: "codemcp.logs.clearAll" });
  });

  it("shows when a finished log is removed, coarsely, and says so in the footer; with auto cleanup off it says kept until cleared", () => {
    const blocks = page(facts([log({ id: "done" }), log({ id: "run", state: "running", status: undefined, endedAt: undefined, expiresAt: undefined, startedAt: NOW - 40_000 }), log({ id: "soon", expiresAt: NOW + 10_000 })]));
    const g = grid(blocks, "Execution logs");
    const removed = (id: string) => row(g, `log.${id}`).cells.at(-1)!.text;
    expect([removed("done"), removed("run"), removed("soon")]).toEqual(["5h", "-", "soon"]);
    expect(JSON.stringify(blocks)).toContain("removed automatically 5 hours after they end");
    const off = page(facts([log({ expiresAt: undefined })], { autoCleanup: false }));
    expect(row(grid(off, "Execution logs"), "log.log-1").cells.at(-1)!.text).toBe("Kept until cleared");
    expect(JSON.stringify(off)).toContain("Automatic removal is off");
  });

  it("says plainly when logging is off and points at the setting, still listing what exists", () => {
    const blocks = page(facts([log()], { enabled: false }));
    const banner = blocks.find((b) => b.t === "banner" && b.title === "Execution logging is off");
    expect(banner).toBeDefined();
    expect(JSON.stringify(banner)).toContain("codemcp.logs.enabled");
    expect(grid(blocks, "Execution logs").rows).toHaveLength(1);
  });

  it("shows a loading or error line instead of an empty list while the logs are unknown", () => {
    const loading = pageOf("operations", state({ operations: operations([]) }), freshView()).blocks;
    expect(JSON.stringify(loading)).toContain("Checking the execution logs");
    const failed = pageOf("operations", state({ operations: operations([]), logsError: "host gone" }), freshView()).blocks;
    expect(JSON.stringify(failed)).toContain("could not be listed");
  });
});
