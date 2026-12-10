// The internal operations tools: real child processes in a real ProcessSupervisor, a fake editor debug API, a fake agent engine.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import type { DebugApi, DebugSessionInfo } from "../src/workspace/editor-api.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import type { AgentEngineHandle } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor } from "./support/fake-editor.js";

type Res = { kind: string; id: string; state: string; principal: string; generation: number; summary: string; parentId?: string; owner: string; terminable: boolean; stopDisabledReason?: string; cancel: string };

let base: string;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const processes = new ProcessSupervisor();
const sessions: DebugSessionInfo[] = [];
const stubborn = new Set<string>();
const api: DebugApi = { ...editor.debug, sessions: () => sessions, stop: async (id) => { if (!stubborn.has(id)) sessions.splice(0, sessions.length, ...sessions.filter((s) => s.id !== id)); } };
const debug = new DebugRegistry(api, 150);

interface FakeAgent { agentId: string; provider: string; state: string; controller: string; generation: number; createdAtUnixMs: number; updatedAtUnixMs: number; promptPreview: string }
let agents: FakeAgent[] = [];
const cancelled: { id: string; principal: string }[] = [];
const engine: AgentEngineHandle = {
  call(method, argsJson, principal) {
    const a = JSON.parse(argsJson) as { agentId?: string };
    if (method === "monitor") return JSON.stringify({ agents });
    if (method === "cancel") {
      cancelled.push({ id: a.agentId ?? "", principal });
      const t = agents.find((x) => x.agentId === a.agentId);
      if (t) t.state = "cancelled";
      return "{}";
    }
    throw new Error("unexpected");
  },
  bind() {},
  fenceAll() {},
  readiness: () => "ready",
  close() {},
};
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots: [], signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), agents: () => engine, home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug });
const env = (tool: string, args: Record<string, unknown>, caller = "ui-operations", generation = 1, operationId = "op-1"): ExecutionEnvelope => ({ requestId: "r", operationId, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown>, caller = "ui-operations", generation = 1) => CATALOG[tool]!.run(args, ctx(), env(tool, args, caller, generation));
const snapshot = async (generation = 1): Promise<Res[]> => (await run("operations_snapshot", {}, "ui-operations", generation)).structuredContent["resources"] as Res[];
const stop = async (kind: string, id: string, generation = 1) => (await run("operations_stop", { kind, id }, "ui-operations", generation)).structuredContent;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitFor = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const node = (file: string): string => `"${process.execPath}" "${join(base, file)}"`;
const start = (caller: string, command: string, generation = 1, kind: "process" | "test" = "process", operationId = "op-start") =>
  processes.start(env("process_start", {}, caller, generation, operationId), { kind, command, cwd: base, timeoutMs: 120_000, terminal: undefined });

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-ops-"));
  writeFileSync(join(base, "tree.js"), `const { spawn } = require("child_process");\nconst c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });\nrequire("fs").writeFileSync(${JSON.stringify(join(base, "child.pid"))}, String(c.pid));\nsetInterval(() => {}, 1000);\n`);
  writeFileSync(join(base, "sleep.js"), "setInterval(() => {}, 1000);\n");
  writeFileSync(join(base, "quick.js"), "process.exit(0);\n");
  writeFileSync(join(base, "fail.js"), "process.exit(3);\n");
});
afterAll(async () => {
  await processes.clear();
  rmSync(base, { recursive: true, force: true });
});

describe("operations tools", () => {
  it("are refused for any caller but the trusted UI", async () => {
    await expect(run("operations_snapshot", {}, "alice")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("operations_stop", { kind: "process", id: "x" }, "alice")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("lists other callers' processes of the current generation only, with the creating call", async () => {
    const mine = start("alice", node("sleep.js"), 1, "process", "op-alice");
    const test = start("bob", node("sleep.js"), 1, "test", "op-bob");
    const stale = start("alice", node("sleep.js"), 2, "process", "op-stale");
    try {
      const all = await snapshot(1);
      expect(all.find((r) => r.id === mine.id)).toMatchObject({ kind: "process", principal: "alice", parentId: "op-alice", state: "running", owner: "mcp", terminable: true, generation: 1 });
      expect(all.find((r) => r.id === test.id)).toMatchObject({ kind: "test", principal: "bob", parentId: "op-bob" });
      expect(all.some((r) => r.id === stale.id)).toBe(false);
      expect((await snapshot(2)).map((r) => r.id)).toContain(stale.id);
      await expect(stop("process", stale.id, 1)).rejects.toMatchObject({ code: "InvalidRequest" });
      await expect(stop("test", mine.id, 1)).rejects.toMatchObject({ code: "InvalidRequest" });
    } finally {
      await Promise.all([mine, test, stale].map((r) => processes.stopAny(r.generation, r.id)));
    }
  }, 30_000);

  it("kills a whole process tree, confirms it, and a second stop is idempotent", async () => {
    const r = start("alice", node("tree.js"));
    await waitFor(() => existsSync(join(base, "child.pid")) && readFileSync(join(base, "child.pid"), "utf8").length > 0);
    const child = Number(readFileSync(join(base, "child.pid"), "utf8"));
    expect(alive(child)).toBe(true);
    const first = await stop("process", r.id);
    expect(first).toMatchObject({ state: "cancelled", cancel: "confirmed", confirmed: true });
    await waitFor(() => !alive(child));
    expect(await stop("process", r.id)).toMatchObject({ state: "cancelled", confirmed: true });
  }, 30_000);

  it("reports the terminal state of a process that already exited", async () => {
    const ok = start("alice", node("quick.js"));
    const bad = start("alice", node("fail.js"));
    await waitFor(() => ok.state !== "running" && bad.state !== "running");
    expect(await stop("process", ok.id)).toMatchObject({ state: "completed", cancel: "none", confirmed: true });
    expect(await stop("process", bad.id)).toMatchObject({ state: "failed", confirmed: true });
    const snap = await snapshot();
    expect(snap.find((r) => r.id === ok.id)).toMatchObject({ state: "completed", terminable: false });
    expect(snap.find((r) => r.id === bad.id)).toMatchObject({ state: "failed" });
  }, 30_000);

  it("masks secrets, strips control characters and shortens the summary", async () => {
    const token = `ghp_${"a".repeat(30)}`;
    const r = start("alice", `${node("quick.js")} --token ${token} \u0007\nextra ${"x".repeat(200)}`);
    await processes.stopAny(1, r.id);
    const s = (await snapshot()).find((x) => x.id === r.id)!;
    expect(s.summary).not.toContain(token);
    // eslint-disable-next-line no-control-regex
    expect(s.summary).not.toMatch(/[\u0000-\u001f]/);
    expect(s.summary.length).toBeLessThanOrEqual(80);
    const long = start("alice", `${node("quick.js")} ${"y".repeat(200)} ghp_${"b".repeat(30)}`);
    await processes.stopAny(1, long.id);
    expect((await snapshot()).find((x) => x.id === long.id)!.summary.length).toBe(80);
  });
});

describe("operations: debug sessions", () => {
  it("lists the user's session as not terminable and refuses to stop it", async () => {
    sessions.push({ id: "user-1", name: "My app", type: "node", request: "launch" });
    const u = (await snapshot()).find((r) => r.id === "user-1")!;
    expect(u).toMatchObject({ kind: "debug", owner: "user", terminable: false, stopDisabledReason: "This is your own debug session; CodeMCP can only stop sessions it started." });
    await expect(stop("debug", "user-1")).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(sessions.some((s) => s.id === "user-1")).toBe(true);
    sessions.length = 0;
  });

  it("stops a CodeMCP session of another caller and confirms once it is gone", async () => {
    const s = await debug.launch(env("debug_launch", {}, "alice", 1, "op-dbg"), "Run", "file:///w", false);
    sessions.push(s, { id: "user-2", name: "mine", type: "node", request: "launch" });
    const listed = (await snapshot()).find((r) => r.id === s.id)!;
    expect(listed).toMatchObject({ owner: "mcp", principal: "alice", parentId: "op-dbg", terminable: true, state: "running" });
    await expect(stop("debug", s.id, 2)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(await stop("debug", s.id)).toMatchObject({ state: "cancelled", confirmed: true });
    expect(sessions.map((x) => x.id)).toEqual(["user-2"]);
    expect(await stop("debug", s.id)).toMatchObject({ confirmed: true });
    sessions.length = 0;
  });

  it("reports terminating, unconfirmed while the session is still listed", async () => {
    const s = await debug.launch(env("debug_launch", {}, "alice", 1), "Slow", "file:///w", false);
    sessions.push(s);
    stubborn.add(s.id);
    expect(await stop("debug", s.id)).toMatchObject({ state: "terminating", cancel: "requested", confirmed: false });
    expect((await snapshot()).find((r) => r.id === s.id)).toMatchObject({ state: "terminating", cancel: "requested" });
    stubborn.delete(s.id);
    sessions.length = 0;
    expect(await stop("debug", s.id)).toMatchObject({ confirmed: true });
  });
});

describe("operations: chat tasks", () => {
  it("lists active tasks of all principals without prompt text and cancels as the owner", async () => {
    agents = [
      { agentId: "a1", provider: "chatgpt", state: "working", controller: "alice", generation: 1, createdAtUnixMs: 10, updatedAtUnixMs: 20, promptPreview: "SECRET PROMPT" },
      { agentId: "a2", provider: "claude-chat", state: "completed", controller: "bob", generation: 1, createdAtUnixMs: 10, updatedAtUnixMs: 20, promptPreview: "x" },
      { agentId: "a3", provider: "claude-chat", state: "queued", controller: "bob", generation: 0, createdAtUnixMs: 10, updatedAtUnixMs: 20, promptPreview: "x" },
    ];
    const snap = await snapshot();
    const chats = snap.filter((r) => r.kind === "chat_task");
    expect(chats.map((r) => r.id)).toEqual(["a1"]);
    expect(chats[0]).toMatchObject({ principal: "alice", state: "running", summary: "chatgpt working", terminable: true });
    expect(JSON.stringify(snap)).not.toContain("SECRET PROMPT");
    expect(await stop("chat_task", "a1")).toMatchObject({ state: "cancelled", confirmed: true });
    expect(cancelled).toEqual([{ id: "a1", principal: "alice" }]);
    expect(await stop("chat_task", "a1")).toMatchObject({ state: "cancelled", confirmed: true });
    expect(cancelled).toHaveLength(1);
    await expect(stop("chat_task", "a3")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("links a process to the size and state of its stored output, never to its id or content", async () => {
    const { ArtifactStore } = await import("../src/workspace/artifacts.js");
    const store = new ArtifactStore(join(base, "art"), { inlineBytes: 1024 });
    const w = store.writer(env("process_start", {}, "alice", 1, "op-art"), "process");
    w.write("x".repeat(4000));
    await w.end();
    const rec = start("alice", `"${process.execPath}" -e 0`, 1, "process", "op-art");
    rec.spill = w;
    await waitFor(() => rec.state !== "running");
    const row = (await snapshot()).find((r) => r.id === rec.id) as unknown as { output?: { bytes: number; complete: boolean; state: string } };
    expect(row.output).toMatchObject({ bytes: 4000, complete: true, state: "ready" });
    expect(JSON.stringify(row)).not.toContain("art-");
    store.dispose();
  });
});

describe("downloads of programs (asset)", () => {
  const op = (state: "running" | "terminating" = "running") => ({ kind: "asset" as const, id: "asset:bun", tool: "asset_install" as const, state, startedAt: 5, updatedAt: 6, summary: "Installing bun", cancellable: true as const });
  const withAssets = (running: ReturnType<typeof op>[], cancel: (id: string) => boolean): ToolCtx => ({ ...ctx(), assets: { operations: () => running, cancel } });
  const call = (tool: string, args: Record<string, unknown>, c: ToolCtx) => CATALOG[tool]!.run(args, c, env(tool, args));

  it("lists a running install as a resource of CodeMCP itself, with no path, URL or token in it", async () => {
    const r = (await call("operations_snapshot", {}, withAssets([op()], () => true))).structuredContent["resources"] as Res[];
    const row = r.find((x) => x.kind === "asset")!;
    expect(row).toMatchObject({ id: "asset:bun", principal: "codemcp", state: "running", terminable: true, owner: "mcp", cancel: "none", generation: 1 });
    expect(JSON.stringify(row)).not.toMatch(/https?:|[A-Za-z]:\\|\/Users\//);
    expect((await call("operations_snapshot", {}, withAssets([op("terminating")], () => true))).structuredContent["resources"] as Res[]).toContainEqual(expect.objectContaining({ kind: "asset", state: "terminating", cancel: "requested", terminable: false }));
  });

  it("stops an install by its listed id, says confirmed only after it is gone, and is idempotent", async () => {
    let running = [op()];
    const cancelled: string[] = [];
    const c = withAssets(running, (id) => { cancelled.push(id); running = []; return true; });
    c.assets = { operations: () => running, cancel: c.assets!.cancel };
    expect((await call("operations_stop", { kind: "asset", id: "asset:bun" }, c)).structuredContent).toMatchObject({ state: "cancelled", cancel: "confirmed", confirmed: true });
    expect(cancelled).toEqual(["bun"]);
    expect((await call("operations_stop", { kind: "asset", id: "asset:bun" }, c)).structuredContent).toMatchObject({ state: "cancelled", confirmed: true });
    expect(cancelled).toHaveLength(1);
  });

  it("does not claim a stop it could not see end, and refuses an id that is not an asset id or a host without assets", async () => {
    const stuck = withAssets([op()], () => true);
    const r = (await call("operations_stop", { kind: "asset", id: "asset:bun" }, stuck)).structuredContent;
    expect(r).toMatchObject({ state: "terminating", cancel: "requested", confirmed: false });
    await expect(call("operations_stop", { kind: "asset", id: "../bun" }, stuck)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(call("operations_stop", { kind: "asset", id: "asset:bun" }, ctx())).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 10_000);
});
