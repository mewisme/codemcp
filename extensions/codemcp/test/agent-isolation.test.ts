// Isolated agents end to end: the REAL native engine, REAL git and the labelled test double `fake-codex`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { loadNative, type AgentEngineHandle } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const FAKE = resolve(here, "../../../target/debug", `fake-codex${process.platform === "win32" ? ".exe" : ""}`);

let base: string;
let repo: string;
let roots: WorkspaceRoot[];
let engine: AgentEngineHandle;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const proposals = new ProposalStore();
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-agent-iso-stage"), { componentVersion: (req(join(resolve(here, ".."), "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, agents: () => engine, context: new ContextCache(), proposals, commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), home: undefined, edit: editOf(native) });
const env = (tool: string, args: Record<string, unknown>, who = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: who, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown> = {}, who?: string) => CATALOG[tool]!.run(args, ctx(), env(tool, args, who));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;

beforeAll(() => {
  if (!existsSync(FAKE)) throw new Error("fake-codex missing: run `cargo build -p codemcp-agents --bin fake-codex`");
  base = mkdtempSync(join(tmpdir(), "cm-agent-iso-"));
  repo = join(base, "repo");
  mkdirSync(repo);
  roots = [{ name: "r", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
  engine = new native!.AgentEngine(join(base, "agents.sqlite"), "ws1:AAA", join(base, "scratch"), FAKE);
});
afterAll(() => {
  engine.close();
  try { rmSync(base, { recursive: true, force: true }); } catch { /* the native module may still hold files */ }
});

const finish = async (id: string): Promise<Record<string, unknown>> => {
  for (let i = 0; i < 100; i++) {
    const r = sc(await run("agent_wait", { agentId: id, timeoutMs: 2000 }));
    if (!["queued", "starting", "working"].includes(String(r["state"]))) return r;
  }
  throw new Error("agent did not finish");
};

const seed = (): void => {
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo);
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  writeFileSync(join(repo, "b.txt"), "bee\n");
  g("add", ".");
  g("commit", "-q", "-m", "seed");
};

describe("isolated agents", () => {
  it("integrates an agent's change through a previewed proposal, only when the workspace still matches", async () => {
    seed();
    writeFileSync(join(repo, "b.txt"), "bee\nuser edit\n");
    const spawned = sc(await run("agent_spawn", { prompt: "write:a.txt=one\\nTWO\\n", mode: "write", claims: ["a.txt"], isolation: "worktree" }));
    const done = await finish(spawned["agentId"] as string);
    expect(done["state"]).toBe("idle");
    expect((done["worktree"] as { state: string }).state).toBe("ready");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\n");

    const pv = await run("agent_integrate", { agentId: spawned["agentId"] });
    expect(sc(pv)["kind"]).toBe("agent-integration");
    expect(sc(pv)["integration"]).toMatchObject({ manual: [], conflicts: [], alreadyApplied: [] });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\n");

    // unsaved application keeps the copy; a saved one releases it
    const applied = await run("edit_apply", { proposalId: sc(pv)["proposalId"], save: true });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\nTWO\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("bee\nuser edit\n");
    expect(applied.content[0]!.text).toContain("isolated copy was released");
    expect(String((sc(await run("agent_get", { agentId: spawned["agentId"] }))["worktree"] as { state: string }).state)).toBe("integrated");
    await expect(run("agent_integrate", { agentId: spawned["agentId"] })).rejects.toMatchObject({ code: "Conflict" });
  }, 60_000);

  it("reports changes that cannot be integrated automatically and conflicts with edits made meanwhile", async () => {
    seed();
    const sp = sc(await run("agent_spawn", { prompt: "write:new.txt=brand new\\n", mode: "write", claims: ["new.txt"], isolation: "worktree" }));
    await finish(sp["agentId"] as string);
    // an added file is listed for manual handling, so there is nothing to apply
    await expect(run("agent_integrate", { agentId: sp["agentId"] })).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("added file") });
    // the copy stays until it is discarded: refused without force, allowed with it
    await expect(run("agent_discard", { agentId: sp["agentId"] })).rejects.toMatchObject({ message: expect.stringContaining("not integrated") });
    expect((sc(await run("agent_discard", { agentId: sp["agentId"], force: true }))["worktree"] as { state: string }).state).toBe("discarded");

    const sp2 = sc(await run("agent_spawn", { prompt: "write:a.txt=agent\\n", mode: "write", claims: ["a.txt"], isolation: "worktree" }));
    await finish(sp2["agentId"] as string);
    writeFileSync(join(repo, "a.txt"), "someone else\n");
    await expect(run("agent_integrate", { agentId: sp2["agentId"] })).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("changed since the agent started") });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("someone else\n");
    await expect(run("agent_integrate", { agentId: sp2["agentId"] }, "mallory")).rejects.toBeDefined();
    await run("agent_discard", { agentId: sp2["agentId"], force: true });
  }, 60_000);

  it("returns a validated typed result", async () => {
    seed();
    const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
    const ok = await finish(sc(await run("agent_spawn", { prompt: 'json:{"n": 7}', outputSchema: schema }))["agentId"] as string);
    expect(ok["resultJson"]).toEqual({ n: 7 });
    const bad = await finish(sc(await run("agent_spawn", { prompt: 'json:{"n": "x"}', outputSchema: schema }))["agentId"] as string);
    expect(bad["state"]).toBe("failed");
  }, 60_000);
});
