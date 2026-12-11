// Ending an activation is an awaitable, bounded barrier: what could not be stopped is reported and blocks the next lease.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { CATALOG } from "../src/workspace/catalog.js";
import type { EvalManager } from "../src/workspace/eval/manager.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "linux", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

const original = CATALOG["run_command"]!;
afterEach(() => { CATALOG["run_command"] = original; });

/** An eval manager double whose fence can be held open and whose kernel count is scripted. */
const evalDouble = () => {
  const state = { kernels: 0, hold: undefined as Promise<void> | undefined };
  const manager = {
    fence: () => state.hold ?? Promise.resolve(),
    stats: () => ({ kernels: state.kernels, ended: 0, tombstones: 0, unproven: 0 }),
    setToolBridge: () => undefined,
    dispose: () => Promise.resolve(),
  } as unknown as EvalManager;
  return { state, manager };
};

let host: WorkspaceHost;
let ev: ReturnType<typeof evalDouble>;
let seq = 0;
const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
const exec = (generation = 1) => call("exec", { requestId: `r${++seq}`, operationId: `o${seq}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool: "run_command", category: "execute", args: {}, deadlineUnixMs: Date.now() + 60_000 });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  ev = evalDouble();
  host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now(), eval: ev.manager, drainMs: 120 });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("lease changes wait for the activation to drain", () => {
  it("a clean drain answers drained and grants the new lease", async () => {
    const out = await call("lease.set", { generation: 2, workspaceIdentity: "ws" });
    expect(out.error).toBeUndefined();
    expect(out.payload).toEqual({ drained: true, blockers: [] });
    expect((await exec(1)).error?.code).toBe("WorkspaceChanged");
  });

  it("an effectful call that outlives the bound is a blocker: the lease is refused, never swapped, and a retry succeeds once it ended", async () => {
    let release!: () => void;
    let sawAbort = false;
    CATALOG["run_command"] = { category: "execute", run: (_a, ctx) => new Promise((resolve) => {
      ctx.signal.addEventListener("abort", () => { sawAbort = true; });
      release = () => resolve({ content: [{ type: "text", text: "done" }], structuredContent: {} });
    }) };
    const running = exec(1);
    await pause(20);
    const refused = await call("lease.set", { generation: 2, workspaceIdentity: "ws" });
    expect(refused.error?.code).toBe("Conflict");
    expect(refused.error?.message).toContain("1 call");
    expect(sawAbort).toBe(true);
    expect((await exec(2)).error?.code, "nothing is admitted while the old activation has not ended").toBe("NotActive");
    expect((await exec(1)).error?.code).toBe("NotActive");
    release();
    await running;
    const granted = await call("lease.set", { generation: 2, workspaceIdentity: "ws" });
    expect(granted.payload).toEqual({ drained: true, blockers: [] });
  });

  it("lease.clear reports what is left within its bound and keeps refusing leases until it is gone", async () => {
    let open!: () => void;
    ev.state.hold = new Promise<void>((r) => { open = r; });
    ev.state.kernels = 2;
    const t0 = Date.now();
    const cleared = await call("lease.clear", {});
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(cleared.payload).toEqual({ drained: false, blockers: [{ kind: "eval_kernel", count: 2 }] });
    expect((await exec(1)).error?.code).toBe("NotActive");
    expect((await call("lease.set", { generation: 1, workspaceIdentity: "ws" })).error?.code, "even the same lease").toBe("Conflict");
    open();
    ev.state.hold = undefined;
    ev.state.kernels = 0;
    expect((await call("lease.set", { generation: 1, workspaceIdentity: "ws" })).payload).toEqual({ drained: true, blockers: [] });
  });

  it("unbind resolves with the drain outcome and refuses later requests at once", async () => {
    ev.state.kernels = 1;
    ev.state.hold = new Promise<void>(() => undefined);
    const drained = host.unbind();
    expect((await call("lease.set", { generation: 1, workspaceIdentity: "ws" })).error?.code).toBe("InvalidRequest");
    expect(await drained).toEqual({ drained: false, blockers: [{ kind: "eval_kernel", count: 1 }] });
  });
});
