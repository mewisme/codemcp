import { describe, expect, it } from "vitest";
import type { LogInfo } from "../src/workspace/exec-log.js";
import { ACTIONS, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import { NOW, operation, operations, state } from "./support/ui-state.js";

const log = (over: Partial<LogInfo> = {}): LogInfo => ({
  id: "log-1", source: "process", title: "npm test", ref: undefined, operationId: "call-1", generation: 1, workspace: "ws-here", expiresAt: NOW + 5 * 3_600_000, state: "ended", status: "exit code 0",
  startedAt: NOW - 60_000, endedAt: NOW - 30_000, bytes: 2048, capped: false, droppedBytes: 0, failed: false, ...over,
});
const facts = (logs: LogInfo[], over: { enabled?: boolean; currentWorkspace?: string | null; autoCleanup?: boolean } = {}) => ({ enabled: over.enabled ?? true, autoCleanup: over.autoCleanup ?? true, retentionMs: 5 * 3_600_000, currentWorkspace: over.currentWorkspace === undefined ? "ws-here" : over.currentWorkspace, logs });
const ops = () => operations([operation({ id: "proc-1", kind: "process", state: "completed", blocking: false, parentId: "call-1" }), operation({ id: "proc-2", kind: "process", state: "completed", blocking: false, parentId: "call-2" })]);
const page = (logs = facts([]), opTab: "logs" | "history" = "logs") => pageOf("operations", state({ operations: ops(), logs }), { ...freshView(), opTab }).blocks;
const menu = (logs = facts([])): Button[] => pageOf("operations", state({ operations: ops(), logs }), freshView()).head!.menu!.items;
// The list of a master/detail page sits inside its split block.
const rows = (blocks: Block[]): Row[] => blocks.flatMap((b) => (b.t === "rows" ? b.items : b.t === "split" ? rows(b.primary) : []));
const row = (blocks: Block[], id: string): Row => rows(blocks).find((r) => r.id === id)!;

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
    expect(rows(blocks).map((r) => r.id)).toEqual(["log.mine", "log.other"]);
    expect(rows(blocks)[0]!.text).toContain("This workspace");
    expect(rows(blocks)[1]!.text).toContain("Another workspace");
    expect(JSON.stringify(blocks)).not.toContain("ws-secret-other");
    expect(rows(blocks)[0]!.button).toEqual({ label: "Open log", icon: "output", action: "log.open", target: "mine" });
  });

  it("gives Open log to the operations that have a log, by process id or by the starting call, and picks the newest", () => {
    const blocks = page(facts([log({ id: "a", ref: "proc-1", startedAt: NOW - 90_000 }), log({ id: "b", operationId: "call-2", startedAt: NOW - 5_000 }), log({ id: "c", operationId: "call-2", startedAt: NOW - 20_000 })]), "history");
    expect(row(blocks, "proc-1").button?.target).toBe("a");
    expect(row(blocks, "proc-2").button?.target).toBe("b");
    expect(row(page(facts([log({ ref: "proc-9", operationId: "call-9" })]), "history"), "proc-1").button).toBeUndefined();
  });

  it("keeps the two clean actions in the Maintenance menu, disabled with a reason when there is nothing to clear", () => {
    const clears = (logs: ReturnType<typeof facts>) => menu(logs).filter((b) => b.action === "logs.clearWorkspace" || b.action === "logs.clearAll");
    const withLogs = clears(facts([log(), log({ id: "o", workspace: "x" })]));
    expect(withLogs.map((b) => b.action)).toEqual(["logs.clearWorkspace", "logs.clearAll"]);
    expect(withLogs.every((b) => b.disabledReason === undefined)).toBe(true);
    expect(clears(facts([log({ workspace: "x" })]))[0]!.disabledReason).toBeTruthy();
    expect(clears(facts([log()], { currentWorkspace: null }))[0]!.disabledReason).toContain("No workspace");
    expect(clears(facts([]))[1]!.disabledReason).toBeTruthy();
    expect(ACTIONS["logs.clearWorkspace"]).toEqual({ kind: "command", command: "codemcp.logs.clearWorkspace" });
    expect(ACTIONS["logs.clearAll"]).toEqual({ kind: "command", command: "codemcp.logs.clearAll" });
  });

  it("shows when a finished log is removed, coarsely, and says so in the footer; with auto cleanup off it says kept until cleared", () => {
    const blocks = page(facts([log({ id: "done" }), log({ id: "run", state: "running", status: undefined, endedAt: undefined, expiresAt: undefined, startedAt: NOW - 40_000 }), log({ id: "soon", expiresAt: NOW + 10_000 })]));
    expect(row(blocks, "log.done").text).toMatch(/ 5h$/);
    expect(row(blocks, "log.soon").text).toMatch(/ soon$/);
    expect(row(blocks, "log.run").text).not.toContain("Removed in");
    expect(JSON.stringify(blocks)).toContain("removed automatically 5 hours after they end");
    const off = page(facts([log({ expiresAt: undefined })], { autoCleanup: false }));
    expect(row(off, "log.log-1").text).toContain("Kept until cleared");
    expect(JSON.stringify(off)).toContain("Automatic removal is off");
  });

  it("says plainly when logging is off and points at the setting, still listing what exists", () => {
    const blocks = page(facts([log()], { enabled: false }));
    const banner = blocks.find((b) => b.t === "banner" && b.title === "Execution logging is off");
    expect(banner).toBeDefined();
    expect(JSON.stringify(banner)).toContain("codemcp.logs.enabled");
    expect(rows(blocks)).toHaveLength(1);
    // With nothing kept, the banner is the whole state.
    expect(page(facts([], { enabled: false })).some((b) => b.t === "rows")).toBe(false);
  });

  it("shows a loading or error line instead of an empty list while the logs are unknown", () => {
    const loading = pageOf("operations", state({ operations: operations([]) }), { ...freshView(), opTab: "logs" }).blocks;
    expect(JSON.stringify(loading)).toContain("Checking the execution logs");
    const failed = pageOf("operations", state({ operations: operations([]), logsError: "host gone" }), { ...freshView(), opTab: "logs" }).blocks;
    expect(JSON.stringify(failed)).toContain("could not be listed");
  });
});
