// Operations over resources whose end is not proven: they stay listed, a stop mirrors the proof and never claims more.
import { describe, expect, it } from "vitest";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import type { AgentEngineHandle } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import type { Termination, retryTermination } from "../src/workspace/proctree.js";
import { ReviewStore } from "../src/workspace/review.js";
import type { runCommand } from "../src/workspace/runner.js";
import { fakeEditor } from "./support/fake-editor.js";

type Run = typeof runCommand;
type Res = { kind: string; id: string; state: string; cancel: string; proof?: string; terminable: boolean };

const editor = fakeEditor(new Map());
const env = (tool: string, args: Record<string, unknown>, generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "op", callerId: "ui-operations", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });
const ctxOf = (processes: ProcessSupervisor, agents: () => AgentEngineHandle | undefined = () => undefined): ToolCtx => ({ files: nodeFileAccess(new Map()), editor, roots: [], signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), agents, home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug) });
const call = async (ctx: ToolCtx, tool: string, args: Record<string, unknown>, generation = 1): Promise<Record<string, unknown>> => (await CATALOG[tool]!.run(args, ctx, env(tool, args, generation))).structuredContent as Record<string, unknown>;
const callerEnv: ExecutionEnvelope = { ...env("process_start", {}), callerId: "agent-1" };
const opts = { kind: "process" as const, command: "x", cwd: ".", timeoutMs: 60_000, terminal: undefined };

/** A run that started and then ended without a trustworthy result. */
const untrusted: Run = (o) => {
  o.onSpawn?.(4242);
  return Promise.reject(new ProtocolError("Internal", "no trustworthy result"));
};
const survivorsRun: Run = (o) => new Promise((_resolve, reject) => {
  o.onSpawn?.(4242);
  o.signal.addEventListener("abort", () => {
    o.onTermination?.({ outcome: "survivors", survivors: 1, method: "taskkill", members: [{ pid: 4243, start: 1 }] });
    reject(new ProtocolError("Cancelled", "cancelled"));
  });
});

describe("operations: unproven process ends", () => {
  it("lists an unknown record as terminable and unknown, and a stop does not call it confirmed", async () => {
    const supervisor = new ProcessSupervisor(Date.now, { run: untrusted, confirmMs: 300 });
    const r = supervisor.start(callerEnv, opts);
    await supervisor.finished(callerEnv, r.id, 1000);
    const ctx = ctxOf(supervisor);
    const listed = ((await call(ctx, "operations_snapshot", {}))["resources"] as Res[]).find((x) => x.id === r.id);
    expect(listed).toMatchObject({ state: "unknown", proof: "unknown", terminable: true });
    expect(await call(ctx, "operations_stop", { kind: "process", id: r.id })).toMatchObject({ state: "unknown", confirmed: false, proof: "unknown" });
    expect(((await call(ctx, "operations_snapshot", {}))["resources"] as Res[]).some((x) => x.id === r.id), "still listed after the stop").toBe(true);
  });

  it("a stop confirms once a new look proves the survivors gone, and only then", async () => {
    const answers: Termination[] = [{ outcome: "survivors", survivors: 1, method: "taskkill", members: [{ pid: 4243, start: 1 }] }, { outcome: "gone", survivors: 0, method: "taskkill" }];
    const retry = (async (): Promise<Termination> => answers.shift() as Termination) as typeof retryTermination;
    const supervisor = new ProcessSupervisor(Date.now, { run: survivorsRun, confirmMs: 300, retry });
    const r = supervisor.start(callerEnv, opts);
    const ctx = ctxOf(supervisor);
    expect(await call(ctx, "operations_stop", { kind: "process", id: r.id })).toMatchObject({ confirmed: false, proof: "survivors", cancel: "unknown" });
    expect(await call(ctx, "operations_stop", { kind: "process", id: r.id })).toMatchObject({ confirmed: false, proof: "survivors" });
    expect(await call(ctx, "operations_stop", { kind: "process", id: r.id })).toMatchObject({ confirmed: true, proof: "gone", cancel: "confirmed" });
  });

  it("acknowledged reconcile drops the unverified record without claiming it is gone, and refuses anything else", async () => {
    const supervisor = new ProcessSupervisor(Date.now, { run: untrusted, confirmMs: 300 });
    const r = supervisor.start(callerEnv, opts);
    await supervisor.finished(callerEnv, r.id, 1000);
    const ctx = ctxOf(supervisor);
    await expect(call(ctx, "operations_stop", { kind: "process", id: r.id, acknowledged: true }, 2)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(await call(ctx, "operations_stop", { kind: "process", id: r.id, acknowledged: true })).toMatchObject({ confirmed: false, proof: "unknown", reconciled: true });
    expect(((await call(ctx, "operations_snapshot", {}))["resources"] as Res[]).some((x) => x.id === r.id)).toBe(false);
    await expect(call(ctx, "operations_stop", { kind: "process", id: r.id, acknowledged: true })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("operations: uncertain chat tasks", () => {
  const agent = { agentId: "a1", provider: "p", state: "uncertain", controller: "alice", generation: 1, createdAtUnixMs: 1, updatedAtUnixMs: 2 };
  const engine: AgentEngineHandle = { call: (method) => (method === "monitor" ? JSON.stringify({ agents: [agent] }) : "{}"), bind() {}, fenceAll() {}, readiness: () => "ready", close() {} };

  it("are listed as unknown blockers and a stop does not confirm them", async () => {
    const ctx = ctxOf(new ProcessSupervisor(), () => engine);
    const listed = ((await call(ctx, "operations_snapshot", {}))["resources"] as Res[]).find((x) => x.id === "a1");
    expect(listed).toMatchObject({ kind: "chat_task", state: "unknown", cancel: "unknown", proof: "unknown" });
    expect(await call(ctx, "operations_stop", { kind: "chat_task", id: "a1" })).toMatchObject({ state: "unknown", confirmed: false, proof: "unknown" });
  });
});
