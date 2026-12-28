// The public eval tools through the real catalog, host context and operations tools on a backend double. The gateway's rules for the
// same arguments are checked against the same fixture in crates/gateway/tests/eval_tools.rs.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { EvalManager } from "../src/workspace/eval/manager.js";
import { parseEvalArgs } from "../src/workspace/eval/sessions.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { cell, FakeBackend, type Op } from "./support/eval-fake.js";
import { fakeEditor } from "./support/fake-editor.js";

let base: string;
let roots: WorkspaceRoot[];
let manager: EvalManager;
let py: FakeBackend;
let js: FakeBackend;
let store: ArtifactStore;
let lease = true;
let n = 0;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const processes = new ProcessSupervisor();

const ctx = (over: Partial<ToolCtx> = {}): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug), artifacts: store, eval: manager, leaseIs: () => lease, ...over });
const env = (tool: string, args: Record<string, unknown>, over: Partial<ExecutionEnvelope> = {}): ExecutionEnvelope => ({ requestId: "r", operationId: `op-${++n}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000, ...over });
const call = (tool: string, args: Record<string, unknown>, over: Partial<ExecutionEnvelope> = {}, c: ToolCtx = ctx()) => CATALOG[tool]!.run(args, c, env(tool, args, over));
const evalPy = (...ops: Op[]) => call("execute", { language: "py", code: cell(...ops) });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cm-evalt-"));
  roots = [0, 1].map((i) => ({ name: `r${i}`, uri: pathToFileURL(join(base, `r${i}`)).toString(), scheme: "file", authority: "", index: i }));
  py = new FakeBackend("python", "3.12.4");
  js = new FakeBackend("bun", "1.4.4");
  manager = new EvalManager({ backends: { python: py, bun: js }, storageDir: base, baseEnv: { PATH: "/bin" }, limits: { graceMs: 100 } });
  store = new ArtifactStore(join(base, "artifacts"));
  lease = true;
});

afterEach(async () => {
  await manager.dispose();
  store.dispose();
  rmSync(base, { recursive: true, force: true });
});

const expand = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(expand);
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    if ("$repeat" in o) {
      const [text, count] = o["$repeat"] as [string, number];
      return text.repeat(count);
    }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, expand(x)]));
  }
  return v;
};

describe("argument validation matches the gateway", () => {
  const fixture = JSON.parse(readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "../../../crates/gateway/tests/fixtures/eval-args.json"), "utf8")) as { cases: { name: string; args: Record<string, unknown>; valid: boolean }[] };

  it.each(fixture.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const args = expand(c.args) as Record<string, unknown>;
    if (c.valid) expect(() => parseEvalArgs(args)).not.toThrow();
    else expect(() => parseEvalArgs(args)).toThrowError(expect.objectContaining({ code: "InvalidRequest" }) as Error);
  });

  it("the tool refuses invalid arguments before anything starts", async () => {
    await expect(call("execute", { language: "rb", code: "1" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(py.starts + js.starts).toBe(0);
  });
});

describe("execute", () => {
  it("runs a cell in the requested root and returns the ordered output as text and as structured content", async () => {
    const r = await call("execute", { language: "py", code: cell({ out: "hello\n" }, { err: "warn\n" }, { spec: true }), root: 1, sessionId: "work" });
    const s = r.structuredContent as unknown as { runtime: string; sessionId: string; state: string; stdout: string; stderr: string };
    expect(s).toMatchObject({ runtime: "python", sessionId: "work", state: "completed", stderr: "warn\n" });
    expect(s.stdout.startsWith("hello\n")).toBe(true);
    expect(py.kernels[0]!.spec.cwd).toBe(fileURLToPath(roots[1]!.uri));
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("hello");
    expect(text).toContain("[stderr]\nwarn");
    expect(text).toMatch(/\[python session work: completed, exit 0 in \d+ ms\]$/);
  });

  it("names a long output's artifact in the text so the caller can page it", async () => {
    const r = await call("execute", { language: "js", code: cell({ repeat: ["x".repeat(99) + "\n", 2000] }) });
    const id = (r.structuredContent as { artifactId?: string }).artifactId;
    expect(id).toMatch(/^art-/);
    expect((r.content[0] as { text: string }).text).toContain(`artifact_read ${id}`);
    const page = await CATALOG["artifact_read"]!.run({ artifactId: id }, ctx(), env("artifact_read", {}));
    expect((page.structuredContent as { bytes: number }).bytes).toBeGreaterThan(190_000);
  });

  it("reports a failing cell as a result with the error, not as a failed call", async () => {
    const r = await evalPy({ out: "partial\n" }, { fail: "ValueError: nope" });
    expect(r.structuredContent).toMatchObject({ state: "failed", exitCode: 1, error: { name: "Error", message: "ValueError: nope" }, stdout: "partial\n" });
    expect((r.content[0] as { text: string }).text).toContain("Error: ValueError: nope");
  });

  it("refuses a root that does not exist or is not on a file system, and runs nothing", async () => {
    await expect(call("execute", { language: "py", code: cell({ out: "x" }), root: 5 })).rejects.toMatchObject({ code: "InvalidRequest" });
    const remote = [{ name: "r", uri: "vscode-remote://ssh/x", scheme: "vscode-remote", authority: "ssh", index: 0 }];
    await expect(call("execute", { language: "py", code: cell({ out: "x" }) }, {}, ctx({ roots: remote }))).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(py.starts).toBe(0);
  });

  it("fails clearly when the host has no eval manager", async () => {
    await expect(call("execute", { language: "py", code: "[]" }, {}, ctx({ eval: undefined }))).rejects.toMatchObject({ code: "UnsupportedCapability" });
    await expect(call("execute_sessions", {}, {}, ctx({ eval: undefined }))).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });

  it("drops the result when the lease is lost while the cell runs", async () => {
    const p = call("execute", { language: "py", code: cell({ sleep: 150 }, { out: "done" }) });
    await until(cellRunning);
    lease = false;
    await expect(p).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });
});

const cellRunning = (): boolean => manager.resources(1).some((r) => r.kind === "eval_cell" && r.state === "running");

async function until(p: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !p(); i++) await new Promise<void>((r) => setTimeout(r, 10));
  expect(p()).toBe(true);
}

describe("the management tools", () => {
  it("execute_sessions lists only the caller's kernels, without code or paths", async () => {
    await evalPy({ out: "x" });
    await call("execute", { language: "py", code: cell({ out: "secret-code-marker" }) }, { callerId: "bob" });
    const mine = (await call("execute_sessions", {})).structuredContent as { count: number; sessions: Record<string, unknown>[] };
    expect(mine.count).toBe(1);
    expect(Object.keys(mine.sessions[0]!).sort()).toEqual(["ageMs", "cells", "idleMs", "kernelId", "persistent", "queued", "root", "runtime", "sessionId", "state"]);
    expect(JSON.stringify(mine)).not.toMatch(/secret-code-marker|cm-evalt/);
  });

  it("execute_status reports each runtime's state and version, limits, and one session of the caller", async () => {
    js.status = { runtime: "bun", state: "provisioning", reason: "downloading Bun", retryable: true };
    await evalPy({ set: ["a", 1] });
    const s = (await call("execute_status", {})).structuredContent as { runtimes: Record<string, unknown>[]; limits: Record<string, number>; yourSessions: number; session?: unknown };
    expect(s.runtimes).toEqual([{ runtime: "python", state: "ready", version: "3.12.4" }, { runtime: "bun", state: "provisioning", reason: "downloading Bun", retryable: true }]);
    expect(s.limits).toMatchObject({ kernelsPerCaller: 8, kernels: 16, concurrentCells: 4 });
    expect(s.yourSessions).toBe(1);
    expect(s.session).toBeUndefined();
    const one = (await call("execute_status", { language: "py" })).structuredContent as { session: { state: string; sessionId: string } | null };
    expect(one.session).toMatchObject({ state: "ready", sessionId: "default" });
    expect(((await call("execute_status", { language: "py" }, { callerId: "bob" })).structuredContent as { session: unknown }).session).toBeNull();
  });

  it("execute_interrupt and execute_reset act on the caller's own session only and say what happened", async () => {
    await evalPy({ set: ["a", 1] });
    const hanging = evalPy({ hang: true });
    await until(cellRunning);
    const foreign = await call("execute_interrupt", { language: "py" }, { callerId: "bob" });
    expect(foreign.structuredContent).toMatchObject({ found: false });
    const mine = await call("execute_interrupt", { language: "py" });
    expect(mine.structuredContent).toMatchObject({ found: true, stopped: true, outcome: "ended" });
    expect(((await hanging).structuredContent as { state: string }).state).toBe("cancelled");
    expect((await call("execute_reset", { language: "py" }, { callerId: "bob" })).structuredContent).toMatchObject({ existed: false });
    expect((await call("execute_reset", { language: "py" })).structuredContent).toMatchObject({ existed: true, reset: true });
    expect(((await evalPy({ get: "a" })).structuredContent as { stdout: string }).stdout).toBe("a=null\n");
    await expect(call("execute_interrupt", {})).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(call("execute_reset", { language: "py", extra: 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("operations tools", () => {
  const opsEnv = (tool: string, args: Record<string, unknown>): ExecutionEnvelope => env(tool, args, { callerId: "ui-operations" });

  it("the snapshot lists running eval kernels and cells of every caller and the trusted UI can stop them", async () => {
    const running = call("execute", { language: "py", code: cell({ hang: true }), title: "long" }, { callerId: "bob" });
    await until(cellRunning);
    const snap = (await CATALOG["operations_snapshot"]!.run({}, ctx(), opsEnv("operations_snapshot", {}))).structuredContent as { resources: { kind: string; id: string; principal: string; state: string }[] };
    const cellRes = snap.resources.find((r) => r.kind === "eval_cell")!;
    expect(cellRes).toMatchObject({ principal: "bob", state: "running" });
    expect(snap.resources.some((r) => r.kind === "eval_kernel")).toBe(true);
    const stop = await CATALOG["operations_stop"]!.run({ kind: "eval_cell", id: cellRes.id }, ctx(), opsEnv("operations_stop", {}));
    expect(stop.structuredContent).toMatchObject({ state: "cancelled", confirmed: true });
    expect(((await running).structuredContent as { state: string }).state).toBe("cancelled");
    await expect(CATALOG["operations_stop"]!.run({ kind: "eval_kernel", id: "ek-unknown" }, ctx(), opsEnv("operations_stop", {}))).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(CATALOG["operations_stop"]!.run({ kind: "eval_cell", id: cellRes.id }, ctx({ eval: undefined }), opsEnv("operations_stop", {}))).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("the kernels and cells of a caller whose access ended are stopped, another caller's keep their state", async () => {
    await call("execute", { language: "py", code: cell({ out: "1" }), sessionId: "s" }, { callerId: "alice" });
    const running = call("execute", { language: "py", code: cell({ hang: true }), sessionId: "s" }, { callerId: "bob" });
    await until(cellRunning);
    const ended = await CATALOG["operations_end"]!.run({ caller: "bob" }, ctx(), opsEnv("operations_end", {}));
    expect(ended.structuredContent).toEqual({ failed: 0 });
    expect(((await running).structuredContent as { state: string }).state).not.toBe("completed");
    expect(manager.sessions(env("execute", {}, { callerId: "bob" }))).toEqual([]);
    expect(manager.sessions(env("execute", {}, { callerId: "alice" }))).toHaveLength(1);
  });
});
