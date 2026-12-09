// Agent tools through the host with the REAL native engine and REAL process handling. The agent program is the
// labelled test double `fake-codex` (build it with `cargo build -p codemcp-agents --bin fake-codex`).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { loadNative, type AgentEngineHandle } from "../src/workspace/native.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const extPath = resolve(here, "..");
const req = createRequire(import.meta.url);
const exe = process.platform === "win32" ? ".exe" : "";
const FAKE = resolve(here, "../../../target/debug", `fake-codex${exe}`);

let base: string;
let roots: WorkspaceRoot[];
let api: ReturnType<typeof loadNative>["api"];
const engines = new Map<string, AgentEngineHandle>();
const files = nodeFileAccess();
const editor = fakeEditor(new Map());
const ac = new AbortController();

const agents = (identity: string): AgentEngineHandle | undefined => {
  let h = engines.get(identity);
  if (!h) {
    mkdirSync(join(base, "agents"), { recursive: true });
    h = new api!.AgentEngine(join(base, "agents", `${identity.replace(/:/g, "_")}.sqlite`), identity, join(base, "agents", "scratch"), FAKE);
    engines.set(identity, h);
  }
  return h;
};
const proposals = new ProposalStore();
const processes = new ProcessSupervisor();
const debug = new DebugRegistry(editor.debug);
const ctx = (): ToolCtx => ({ files, editor, roots, signal: ac.signal, memory: () => undefined, agents, context: new ContextCache(), proposals, commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug, home: undefined });
const env = (tool: string, args: Record<string, unknown>, who = "alice", generation = 1, identity = "ws1:AAA"): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: who, windowInstanceId: "w", workspaceIdentity: identity, activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown> = {}, who?: string, generation?: number, identity?: string) => CATALOG[tool]!.run(args, ctx(), env(tool, args, who, generation, identity));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;

beforeAll(() => {
  if (!existsSync(FAKE)) throw new Error("fake-codex missing: run `cargo build -p codemcp-agents --bin fake-codex`");
  base = mkdtempSync(join(tmpdir(), "cm-agents-ts-"));
  mkdirSync(join(base, "work"));
  roots = [{ name: "work", uri: uriOf(join(base, "work")), scheme: "file", authority: "", index: 0 }];
  api = loadNative(extPath, join(tmpdir(), "cm-agents-native-stage"), { componentVersion: (req(join(extPath, "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
  if (!api) throw new Error("native module missing");
});
afterAll(() => {
  for (const h of engines.values()) h.close();
  rmSync(base, { recursive: true, force: true });
});

describe("agent tools", () => {
  it("spawn returns promptly with a task handle; wait returns the real turn result; follow-ups resume", async () => {
    const t0 = Date.now();
    const s = await run("agent_spawn", { prompt: "analyse things" });
    expect(Date.now() - t0).toBeLessThan(3000);
    const id = sc(s)["agentId"] as string;
    expect(sc(s)["_task"]).toMatchObject({ taskId: id, status: "working" });
    const w = sc(await run("agent_wait", { agentId: id, timeoutMs: 20_000 }));
    expect(w).toMatchObject({ state: "idle", result: "fake answer to: analyse things", timedOut: false });
    await run("agent_send", { agentId: id, message: "and then this" });
    const w2 = sc(await run("agent_wait", { agentId: id, timeoutMs: 20_000 }));
    expect(w2).toMatchObject({ state: "idle", result: "fake answer to: and then this", turnCount: 2 });
    const list = sc(await run("agent_list", {})) as { agents: { agentId: string }[] };
    expect(list.agents.map((a) => a.agentId)).toContain(id);
    // the engine is bound to this principal: someone else sees nothing and cannot act
    expect((sc(await run("agent_list", {}, "mallory")) as { agents: unknown[] }).agents).toEqual([]);
    for (const tool of ["agent_get", "agent_wait", "agent_cancel", "agent_task_get", "agent_task_cancel"]) {
      await expect(run(tool, tool.startsWith("agent_task") ? { taskId: id } : { agentId: id }, "mallory"), tool).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    await expect(run("agent_send", { agentId: id, message: "hijack" }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 60_000);

  it("task operations return Task objects and cancellation is observable", async () => {
    const id = sc(await run("agent_spawn", { prompt: "sleep:30000 long running" }))["agentId"] as string;
    const t = sc(await run("agent_task_get", { taskId: id }));
    expect(t).toMatchObject({ taskId: id, status: "working" });
    expect(await run("agent_task_update", { taskId: id })).toMatchObject({ structuredContent: {} });
    await run("agent_task_cancel", { taskId: id });
    const end = Date.now() + 15_000;
    for (;;) {
      const g = sc(await run("agent_task_get", { taskId: id }));
      if (g["status"] === "cancelled") break;
      if (Date.now() > end) throw new Error(`never cancelled: ${JSON.stringify(g)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 60_000);

  it("a different generation cannot touch an agent, and failure/limits surface as errors", async () => {
    const id = sc(await run("agent_spawn", { prompt: "gen1 agent" }))["agentId"] as string;
    await run("agent_wait", { agentId: id, timeoutMs: 20_000 });
    // the workspace was re-activated (generation 2): sending to the old agent is refused
    await run("agent_list", {}, "alice", 2);
    await expect(run("agent_send", { agentId: id, message: "late" }, "alice", 2)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("earlier activation") });
    await expect(run("agent_spawn", { prompt: "x", mode: "write" }, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("claim") });
    await expect(run("agent_spawn", { prompt: "x", backend: "nope" }, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 60_000);

  it("fencing the host stops running agents (interrupted, never moved or replayed)", async () => {
    const id = sc(await run("agent_spawn", { prompt: "sleep:30000 doomed" }, "alice", 5, "ws1:FENCE"))["agentId"] as string;
    const h = agents("ws1:FENCE")!;
    await new Promise((r) => setTimeout(r, 500));
    h.fenceAll();
    const end = Date.now() + 15_000;
    for (;;) {
      const g = sc(await run("agent_get", { agentId: id }, "alice", 5, "ws1:FENCE"));
      if (g["state"] === "interrupted") {
        expect(String(g["statusMessage"])).toContain("deactivated or changed");
        break;
      }
      if (Date.now() > end) throw new Error(`not interrupted: ${JSON.stringify(g)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(readFileSync(join(base, "agents", "scratch", "record.log"), "utf8")).toContain("doomed");
  }, 60_000);

  it("without the native module the tools say so", async () => {
    const c: ToolCtx = { ...ctx(), agents: () => undefined };
    await expect(CATALOG["agent_list"]!.run({}, c, env("agent_list", {}))).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });
});
