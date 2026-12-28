// The stores every caller shares are bounded. A caller that fills one loses its own entries, not another caller's.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { KernelRegistry, type Kernel } from "../src/workspace/eval/registry.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";

const env = (callerId: string, agentId?: string): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "t", category: "read", args: {}, deadlineUnixMs: Date.now() + 60_000, ...(agentId === undefined ? {} : { agentId, attemptGeneration: 1 }) });
const a = env("a");
const b = env("b");

interface Store {
  create(env: ExecutionEnvelope): { id: string };
  get(env: ExecutionEnvelope, id: string): unknown;
}
const drafts = (): Store => {
  const s = new GitDraftStore();
  return { create: (e) => s.create(e, { rootUri: "file:///w", checkout: "/w/.git", base: { head: null, status: "" } as never, files: [], filesOmitted: 0, contents: {} }), get: (e, id) => s.get(e, id) };
};
const plans = (): Store => {
  const s = new CommitPlanStore();
  return { create: (e) => s.create(e, { rootUri: "file:///w", checkout: "/w/.git", base: { head: null, status: "" } as never, groups: [], order: [], includeStaged: false, contents: {}, targets: [], parts: [], sourceTree: null }), get: (e, id) => s.get(e, id) };
};
const proposals = (): Store => {
  const s = new ProposalStore();
  return { create: (e) => s.create(e, "edit", []), get: (e, id) => s.get(e, id) };
};

describe.each([["drafts", drafts, 10], ["commit plans", plans, 20], ["edit proposals", proposals, 50]] as const)("a full store of %s", (_name, make, max) => {
  it("drops the oldest entry of the caller that adds one, although another caller's is older", () => {
    const s = make();
    const theirs = s.create(b);
    const mine = Array.from({ length: max + 5 }, () => s.create(a));
    expect(() => s.get(b, theirs.id)).not.toThrow();
    expect(() => s.get(a, mine[0]!.id)).toThrow(/no such/);
    expect(() => s.get(a, mine[max + 4]!.id)).not.toThrow();
  });

  it("still takes an entry of a caller that has none", () => {
    const s = make();
    const mine = Array.from({ length: max }, () => s.create(a));
    const theirs = s.create(b);
    expect(() => s.get(b, theirs.id)).not.toThrow();
    expect(() => s.get(a, mine[0]!.id)).toThrow(/no such/);
    expect(() => s.get(a, mine[1]!.id)).not.toThrow();
  });
});

describe.each([["drafts", drafts, 10], ["edit proposals", proposals, 50]] as const)("a subagent run that fills the store of %s", (_name, make, max) => {
  it("drops its own entries before those of the caller it runs for", () => {
    const s = make();
    const parents = s.create(a);
    const run = env("a", "run-1");
    for (let i = 0; i < max + 5; i++) s.create(run);
    expect(() => s.get(a, parents.id)).not.toThrow();
  });
});

describe("a full artifact store", () => {
  let dir: string | undefined;
  let store: ArtifactStore | undefined;
  afterEach(() => {
    store?.dispose();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const stored = async (s: ArtifactStore, e: ExecutionEnvelope): Promise<string> => {
    const w = s.writer(e, "command");
    w.write("x".repeat(1000));
    await w.end();
    return w.describe()!.id;
  };

  it.each([["count", { maxArtifacts: 3 }], ["bytes", { maxTotalBytes: 3000 }]] as const)("drops the caller's own finished output first when the %s limit is reached", async (_limit, limits) => {
    dir = mkdtempSync(join(tmpdir(), "cm-evict-"));
    store = new ArtifactStore(dir, { inlineBytes: 10, sweepMs: 0, ...limits });
    const theirs = await stored(store, b);
    const mine: string[] = [];
    for (let i = 0; i < 5; i++) mine.push(await stored(store, a));
    const s = store;
    expect(() => s.get(b, theirs)).not.toThrow();
    expect(() => s.get(a, mine[0]!)).toThrow(/no such/);
    expect(() => s.get(a, mine[4]!)).not.toThrow();
  });
});

describe("the total limit of kernels", () => {
  const kernel = (principal: string, lastUsed: number, busy = false): Kernel =>
    ({ id: `${principal}-${lastUsed}`, key: `${principal}-${lastUsed}`, owner: { workspaceIdentity: "ws", generation: 1, principal, agentId: undefined, attempt: undefined }, state: "ready", current: undefined, turn: undefined, queued: busy ? 1 : 0, lastUsed }) as unknown as Kernel;
  const caps = { maxKernelsPerOwner: 4, maxKernelsTotal: 2, maxQueuedPerKernel: 4 };

  it("stops the caller's own idle kernel before an older one of another caller, which goes only when the caller has none idle", () => {
    const r = new KernelRegistry(caps);
    const mine = kernel("a", 2);
    const theirs = kernel("b", 1);
    r.add(theirs);
    r.add(mine);
    expect(r.room(mine.owner)).toBe(mine);
    expect(r.room(kernel("c", 3).owner)).toBe(theirs);
  });

  it("says that the limit is shared when every kernel is busy", () => {
    const r = new KernelRegistry(caps);
    r.add(kernel("b", 1, true));
    r.add(kernel("b", 2, true));
    expect(() => r.room(kernel("a", 3).owner)).toThrow(/shared by all callers/);
  });
});
