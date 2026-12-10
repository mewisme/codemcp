// Supervisor state, independent of the platform: a scripted runner stands in for the real one (which has its own tests
// against real process trees), so every termination outcome can be produced on demand.
import { describe, expect, it } from "vitest";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { Termination } from "../src/workspace/proctree.js";
import { ProcessSupervisor, describeProcess } from "../src/workspace/processes.js";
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
