// Supervisor state, independent of the platform: a scripted runner stands in for the real one (which has its own tests
// against real process trees), so every termination outcome can be produced on demand.
import { describe, expect, it } from "vitest";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { Termination, retryTermination } from "../src/workspace/proctree.js";
import { ProcessSupervisor, describeProcess, proofOf } from "../src/workspace/processes.js";
import type { runCommand } from "../src/workspace/runner.js";

const env = (generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool: "process_start", category: "execute", args: {}, deadlineUnixMs: Date.now() + 60_000 });
const opts = { kind: "process" as const, command: "x", cwd: ".", timeoutMs: 60_000, terminal: undefined };

type Run = typeof runCommand;
/** A runner that waits for the abort, reports `t`, then rejects as Cancelled; `hang` never settles at all. */
const scripted = (t: Termination | undefined, hang = false): Run => (o) =>
  new Promise((_resolve, reject) => {
    o.onSpawn?.(4242);
    o.signal.addEventListener("abort", () => {
      if (hang) return;
      if (t) o.onTermination?.(t);
      reject(new ProtocolError("Cancelled", "cancelled"));
    });
  });

const gone: Termination = { outcome: "gone", survivors: 0, method: "taskkill" };
const survivors: Termination = { outcome: "survivors", survivors: 2, method: "taskkill" };
const unknown: Termination = { outcome: "unknown", survivors: 0, method: "taskkill" };

describe("ProcessSupervisor records", () => {
  it("keeps absolute offsets while the kept output is cut, and never less than the last 512 Ki characters", async () => {
    let feed: ((chunk: string, stream: "out" | "err") => void) | undefined;
    const s = new ProcessSupervisor(Date.now, { run: (o) => { feed = o.onData; return new Promise(() => undefined); } });
    const r = s.start(env(), opts);
    let all = "";
    for (let i = 0; all.length < 1_500_000; i++) {
      const chunk = `line ${i} ${"x".repeat(i % 4000)}\n`;
      all += chunk;
      feed!(chunk, "out");
      if (r.totalChars !== all.length || r.droppedChars + r.output.length !== all.length || r.output.length < Math.min(all.length, 512 * 1024) || r.output.length > 640 * 1024) throw new Error(`chunk ${i}`);
    }
    expect(r.droppedChars).toBeGreaterThan(0);
    expect(r.output === all.slice(r.droppedChars)).toBe(true);
  });

  it("shows a subagent run only what it started, and the caller also what its runs started", async () => {
    const s = new ProcessSupervisor(Date.now, { run: () => new Promise(() => undefined), confirmMs: 1 });
    const [one, two] = [{ ...env(), agentId: "run-1" }, { ...env(), agentId: "run-2" }];
    const parents = s.start(env(), opts);
    const mine = s.start(one, opts);
    const siblings = s.start(two, opts);
    expect(s.list(one).map((r) => r.id)).toEqual([mine.id]);
    expect(s.get(one, mine.id)).toBe(mine);
    for (const other of [parents, siblings]) {
      expect(() => s.get(one, other.id)).toThrow(/no such process/);
      await expect(s.cancel(one, other.id)).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(s.list(env()).map((r) => r.id)).toEqual([parents.id, mine.id, siblings.id]);
  });

  it("says that the limit of running processes is shared", () => {
    const s = new ProcessSupervisor(Date.now, { run: () => new Promise(() => undefined) });
    for (let i = 0; i < 8; i++) s.start(env(), opts);
    expect(() => s.start({ ...env(), callerId: "other" }, opts)).toThrow(/shared by all callers/);
  });
});

describe("ProcessSupervisor cancellation", () => {
  it("confirms only a tree that is demonstrably gone", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(gone), confirmMs: 500 });
    const r = s.start(env(), opts);
    expect(await s.cancel(env(), r.id)).toMatchObject({ state: "cancelled", cancel: "confirmed", termination: { outcome: "gone" } });
  });

  it("reports unknown when descendants survive or the tree could not be inspected, and never as confirmed", async () => {
    for (const t of [survivors, unknown]) {
      const s = new ProcessSupervisor(Date.now, { run: scripted(t), confirmMs: 500 });
      const r = s.start(env(), opts);
      const done = await s.cancel(env(), r.id);
      expect(done.cancel, t.outcome).toBe("unknown");
      expect(describeProcess(done)).toMatchObject({ cancel: "unknown", termination: { outcome: t.outcome } });
    }
  });

  it("never waits without a bound: a runner that never settles ends as unknown", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(undefined, true), confirmMs: 80 });
    const r = s.start(env(), opts);
    const t0 = Date.now();
    const done = await s.cancel(env(), r.id);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(done).toMatchObject({ state: "running", cancel: "unknown" });
  });

  it("a process that ended by itself while a stop was requested is confirmed (nothing was left to kill)", async () => {
    const run: Run = (o) => new Promise((resolve, reject) => {
      o.signal.addEventListener("abort", () => resolve({ backend: "native", exitCode: 0, signal: null, timedOut: false, durationMs: 1, output: "", truncated: false, totalBytes: 0 }));
      void reject;
    });
    const s = new ProcessSupervisor(Date.now, { run, confirmMs: 500 });
    const r = s.start(env(), opts);
    expect(await s.cancel(env(), r.id)).toMatchObject({ state: "exited", cancel: "confirmed" });
  });

  it("only the owner of the record can stop it, and a stale generation sees nothing", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(gone), confirmMs: 500 });
    const r = s.start(env(), opts);
    await expect(s.cancel({ ...env(), callerId: "other" }, r.id)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(s.cancel(env(2), r.id)).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("ProcessSupervisor.clear (deactivation)", () => {
  it("forgets what ended cleanly and keeps, and returns, what may still be running", async () => {
    const clean = new ProcessSupervisor(Date.now, { run: scripted(gone), confirmMs: 500 });
    clean.start(env(), opts);
    expect(await clean.clear()).toEqual([]);
    expect(clean.listAll(1)).toEqual([]);

    const s = new ProcessSupervisor(Date.now, { run: scripted(survivors), confirmMs: 500 });
    const r = s.start(env(), opts);
    const left = await s.clear();
    expect(left.map((x) => x.id)).toEqual([r.id]);
    expect(s.listAll(1).map((x) => x.id), "still on record, so the UI cannot show it as finished").toEqual([r.id]);
    expect(left[0]).toMatchObject({ cancel: "unknown", termination: { outcome: "survivors", survivors: 2 } });
  });

  it("is bounded when the runner never answers, and marks the record unknown", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(undefined, true), confirmMs: 80 });
    const r = s.start(env(), opts);
    const t0 = Date.now();
    const left = await s.clear();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ id: r.id, state: "running", cancel: "unknown" });
  });
});

describe("ProcessSupervisor termination proof", () => {
  const withMembers: Termination = { outcome: "survivors", survivors: 1, method: "taskkill", members: [{ pid: 4243, start: 1 }], group: true };
  const quick: Run = (o) => {
    o.onSpawn?.(1);
    return Promise.resolve({ backend: "native", exitCode: 0, signal: null, timedOut: false, durationMs: 1, output: "", truncated: false, totalBytes: 0 });
  };
  /** A run that started and then ended without a trustworthy result; nothing says what became of its tree. */
  const untrusted: Run = (o) => {
    o.onSpawn?.(4242);
    return Promise.reject(new ProtocolError("Internal", "no trustworthy result"));
  };
  const byCommand: Run = (o) => (o.command === "bad" ? untrusted(o) : quick(o));

  it("never confirms or forgets a run that ended without a trustworthy result: it stays unknown across clear and prune", async () => {
    const s = new ProcessSupervisor(Date.now, { run: byCommand, confirmMs: 200 });
    const bad = s.start(env(), { ...opts, command: "bad" });
    await s.finished(env(), bad.id, 1000);
    expect(bad.state).toBe("unknown");
    expect(proofOf(bad)).toBe("unknown");
    expect(describeProcess(bad)).toMatchObject({ proof: "unknown" });
    for (let i = 0; i < 60; i++) await s.finished(env(), s.start(env(), opts).id, 1000);
    expect(s.listAll(1).map((r) => r.id), "pruning keeps what is unproven").toContain(bad.id);
    expect((await s.clear()).map((r) => r.id)).toEqual([bad.id]);
    expect(s.listAll(1).map((r) => r.id)).toEqual([bad.id]);
    expect(proofOf(await s.cancel(env(), bad.id))).toBe("unknown");
  });

  it("a cancelled run that spawned but reported no termination is unknown; one that never spawned is gone", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(undefined), confirmMs: 500 });
    const r = s.start(env(), opts);
    expect(await s.cancel(env(), r.id)).toMatchObject({ state: "cancelled", cancel: "unknown" });
    const never: Run = () => Promise.reject(new ProtocolError("Cancelled", "cancelled before start"));
    const s2 = new ProcessSupervisor(Date.now, { run: never, confirmMs: 500 });
    const r2 = s2.start(env(), opts);
    await s2.finished(env(), r2.id, 500);
    expect(proofOf(r2)).toBe("gone");
  });

  it("looks at survivors again on the next stop and confirms only what the new look proves", async () => {
    let answers: Termination[] = [withMembers, { outcome: "gone", survivors: 0, method: "taskkill" }];
    const looked: number[] = [];
    const retry = (async (pid: number, prior: Termination): Promise<Termination> => {
      looked.push(pid);
      expect(prior.members).toEqual(withMembers.members);
      return answers.shift() as Termination;
    }) as typeof retryTermination;
    const s = new ProcessSupervisor(Date.now, { run: scripted(withMembers), confirmMs: 500, retry });
    const r = s.start(env(), opts);
    expect((await s.cancel(env(), r.id)).cancel).toBe("unknown");
    expect(proofOf(await s.cancel(env(), r.id)), "still survivors after the second look").toBe("survivors");
    const third = await s.cancel(env(), r.id);
    expect(looked).toEqual([4242, 4242]);
    expect(third).toMatchObject({ cancel: "confirmed", termination: { outcome: "gone" } });
    expect(proofOf(third)).toBe("gone");
    expect(await s.clear()).toEqual([]);
    answers = [];
  });

  it("a record that kept no identity of its tree is never probed (a bare pid may have been reused)", async () => {
    let calls = 0;
    const retry = (async (): Promise<Termination> => { calls++; return { outcome: "gone", survivors: 0, method: "taskkill" }; }) as typeof retryTermination;
    const s = new ProcessSupervisor(Date.now, { run: scripted(unknown), confirmMs: 500, retry });
    const r = s.start(env(), opts);
    await s.cancel(env(), r.id);
    await s.cancel(env(), r.id);
    expect(calls).toBe(0);
    expect(proofOf(r)).toBe("unknown");
  });

  it("forget drops only an ended, unproven record of the same generation", async () => {
    const s = new ProcessSupervisor(Date.now, { run: scripted(survivors), confirmMs: 500 });
    const r = s.start(env(), opts);
    expect(s.forget(1, r.id), "running").toBe(false);
    await s.cancel(env(), r.id);
    expect(s.forget(2, r.id), "other generation").toBe(false);
    expect(s.forget(1, r.id)).toBe(true);
    expect(s.listAll(1)).toEqual([]);
    const clean = new ProcessSupervisor(Date.now, { run: quick });
    const c = clean.start(env(), opts);
    await clean.finished(env(), c.id, 500);
    expect(clean.forget(1, c.id), "proven records are not forgotten here").toBe(false);
  });
});
