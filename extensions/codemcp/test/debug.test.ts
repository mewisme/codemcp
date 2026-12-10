// Debug tool policy against a fake editor whose adapter answers DAP requests. The real editor API is covered by the
// extension-host suite.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

let base: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const debug = new DebugRegistry(editor.debug);
const ac = new AbortController();
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: ac.signal, memory: () => undefined, context: new ContextCache(), agents: () => undefined, home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug });
const env = (tool: string, args: Record<string, unknown>, caller = "alice", generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown>, caller = "alice", generation = 1) => CATALOG[tool]!.run(args, ctx(), env(tool, args, caller, generation));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-dbg-"));
  mkdirSync(join(base, "w"), { recursive: true });
  writeFileSync(join(base, "w", "app.js"), "let a = 1;\nlet b = 2;\n");
  writeFileSync(join(base, "w", ".env"), "TOKEN=1\n");
  roots = [{ name: "r0", uri: uriOf(join(base, "w")), scheme: "file", authority: "", index: 0 }];
  editor.adapter = (command, args) => {
    switch (command) {
      case "threads": return { threads: [{ id: 7, name: "main" }] };
      case "stackTrace": return { stackFrames: [{ id: 1, name: "main", source: { path: "/w/app.js" }, line: 2, column: 1 }] };
      case "scopes": return { scopes: [{ name: "Locals", variablesReference: 11, expensive: false }] };
      case "variables": return { variables: [{ name: "a", value: "1", type: "number", variablesReference: 0 }, { name: "apiKey", value: `Bearer ${"x".repeat(30)}`, variablesReference: 0 }, { name: "big", value: "y".repeat(9000), variablesReference: 0 }] };
      case "evaluate": return { result: `evaluated ${String(args["expression"])}`, type: "string", variablesReference: 0 };
      case "continue": case "next": case "stepIn": case "stepOut": case "pause": return { sent: command, thread: args["threadId"] };
      default: throw new Error(`unsupported request ${command}`);
    }
  };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("debug sessions", () => {
  it("launches, drives and inspects a session it started and terminates it", async () => {
    const s = sc(await run("debug_launch", { configuration: { type: "fixture", request: "launch", name: "Run app", program: "app.js" } }));
    const id = s["sessionId"] as string;
    expect(s).toMatchObject({ origin: "codemcp", controllable: true, type: "fixture" });
    expect(sc(await run("debug_sessions", {}))["count"]).toBe(1);
    expect((sc(await run("debug_inspect", { sessionId: id, what: "threads" }))["threads"] as { id: number }[])[0]?.id).toBe(7);
    const st = sc(await run("debug_inspect", { sessionId: id, what: "stack" }));
    expect(st).toMatchObject({ threadId: 7, frames: [{ id: 1, name: "main", line: 2 }] });
    const scopes = sc(await run("debug_inspect", { sessionId: id, what: "scopes", frameId: 1 }));
    expect((scopes["scopes"] as { variablesReference: number }[])[0]?.variablesReference).toBe(11);
    expect(sc(await run("debug_control", { sessionId: id, action: "stepOver" }))).toMatchObject({ action: "stepOver", threadId: 7 });
    expect(sc(await run("debug_evaluate", { sessionId: id, expression: "a + 1" }))["result"]).toBe("evaluated a + 1");
    expect(sc(await run("debug_control", { sessionId: id, action: "terminate" }))["requested"]).toBe(true);
    expect(editor.stopped).toContain(id);
    expect(sc(await run("debug_sessions", {}))["count"]).toBe(0);
    await expect(run("debug_control", { sessionId: id, action: "continue" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("masks secrets and bounds variable values", async () => {
    const id = sc(await run("debug_launch", { configuration: "Run app" }))["sessionId"] as string;
    const vars = sc(await run("debug_inspect", { sessionId: id, what: "variables", variablesReference: 11 }))["variables"] as { name: string; value: string }[];
    expect(vars.find((v) => v.name === "apiKey")?.value).not.toContain("xxxxxxxxxx");
    expect(vars.find((v) => v.name === "big")?.value.length).toBeLessThanOrEqual(4000);
    await run("debug_control", { sessionId: id, action: "terminate" });
  });

  it("refuses sessions the user started until they are adopted, and only for the adopting caller and activation", async () => {
    editor.debugSessions.push({ id: "user-1", name: "My session", type: "node", request: "launch", capabilities: { supportsEvaluateForHovers: true, other: 1 } });
    const listed = (sc(await run("debug_sessions", {}))["sessions"] as { sessionId: string; origin: string; controllable: boolean; capabilities: Record<string, boolean> }[]).find((x) => x.sessionId === "user-1");
    expect(listed).toMatchObject({ origin: "user", controllable: false, capabilities: { supportsEvaluateForHovers: true } });
    for (const tool of ["debug_inspect", "debug_control", "debug_evaluate"]) {
      await expect(run(tool, { sessionId: "user-1", what: "threads", action: "continue", expression: "1" })).rejects.toMatchObject({ message: expect.stringContaining("adopt") });
    }
    await run("debug_adopt", { sessionId: "user-1" });
    expect(sc(await run("debug_inspect", { sessionId: "user-1", what: "threads" }))["threads"]).toBeDefined();
    await expect(run("debug_inspect", { sessionId: "user-1", what: "threads" }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_inspect", { sessionId: "user-1", what: "threads" }, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });
    // a workspace change ends the sessions CodeMCP started and leaves the user's alone
    const mine = sc(await run("debug_launch", { configuration: "Run app" }))["sessionId"] as string;
    await debug.clear();
    expect(editor.stopped).toContain(mine);
    expect(editor.debugSessions.map((s) => s.id)).toContain("user-1");
    // after the clear nobody controls user-1 any more
    await expect(run("debug_inspect", { sessionId: "user-1", what: "threads" })).rejects.toMatchObject({ message: expect.stringContaining("adopt") });
    editor.debugSessions = [];
  });

  it("does not let another caller adopt a session CodeMCP started for someone else", async () => {
    const id = sc(await run("debug_launch", { configuration: "Run app" }, "alice"))["sessionId"] as string;
    await expect(run("debug_adopt", { sessionId: id }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_control", { sessionId: id, action: "terminate" }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("debug_control", { sessionId: id, action: "terminate" }, "alice");
  });

  it("reports an adapter that refuses a request as unsupported and validates arguments", async () => {
    const id = sc(await run("debug_launch", { configuration: "Run app" }))["sessionId"] as string;
    editor.adapter = (c) => { if (c === "evaluate") throw new Error("not supported"); return { threads: [] }; };
    await expect(run("debug_evaluate", { sessionId: id, expression: "1" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
    await expect(run("debug_control", { sessionId: id, action: "continue" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("no threads") });
    await expect(run("debug_control", { sessionId: id, action: "fly" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_inspect", { sessionId: id, what: "memory" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_inspect", { sessionId: id, what: "scopes" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_launch", { configuration: { type: "x", request: "run", name: "n" } })).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("debug_control", { sessionId: id, action: "terminate" });
  });
});

describe("breakpoints", () => {
  it("adds, lists and removes only the caller's own breakpoints and refuses credential files", async () => {
    editor.debug.addBreakpoint(`${uriOf(join(base, "w"))}/app.js`, 1, {});
    const added = sc(await run("debug_breakpoint_add", { path: "app.js", line: 2, condition: "b > 1" }));
    const list = sc(await run("debug_breakpoints", {}))["breakpoints"] as { id: string; path: string; addedByCodeMcp: boolean; condition: string | null }[];
    expect(list.map((b) => [b.path, b.addedByCodeMcp])).toEqual([["app.js", false], ["app.js", true]]);
    expect(list[1]?.condition).toBe("b > 1");
    const userBp = list[0]!.id;
    expect(sc(await run("debug_breakpoint_remove", { ids: [userBp, added["id"]] }, "mallory"))["removed"]).toBe(0);
    expect(sc(await run("debug_breakpoint_remove", { ids: [userBp, added["id"]] }))["removed"]).toBe(1);
    expect((sc(await run("debug_breakpoints", {}))["breakpoints"] as unknown[]).length).toBe(1);
    await expect(run("debug_breakpoint_add", { path: ".env", line: 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_breakpoint_add", { path: "missing.js", line: 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("debug_breakpoint_add", { path: "app.js", line: 0 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});
