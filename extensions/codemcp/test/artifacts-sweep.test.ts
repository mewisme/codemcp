// The artifact store sweeps on its own clock: deadlines and budgets are enforced without anyone creating or reading an artifact.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";

const base = mkdtempSync(join(tmpdir(), "cm-artsweep-"));
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* handles may linger on Windows */ } });

let n = 0;
const env = (): ExecutionEnvelope => ({ requestId: "r", operationId: `o-${++n}`, callerId: "alice", windowInstanceId: "w", activationGeneration: 1, tool: "run_command", args: {} } as unknown as ExecutionEnvelope);
const clock = { t: 1_000_000 };
const store = (o: ConstructorParameters<typeof ArtifactStore>[1] = {}): ArtifactStore => {
  const root = join(base, `s${++n}`);
  mkdirSync(root, { recursive: true });
  return new ArtifactStore(root, { now: () => clock.t, ttlMs: 1000, sweepMs: 100, inlineBytes: 8, ...o });
};
/** An artifact that was spilled to a file; `finish` ends the writer. */
const spilled = async (s: ArtifactStore, finish = true) => {
  const e = env();
  const w = s.writer(e, "command");
  w.write("0123456789abcdef");
  if (finish) await w.end();
  return { w, e, id: w.describe()!.id };
};

// Only the sweep timer is faked; file operations keep real I/O.
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
afterEach(() => { vi.useRealTimers(); });

describe("artifact sweep", () => {
  it("drops finished artifacts past their deadline on the timer alone, and never one that is still being written", async () => {
    const s = store();
    const done = await spilled(s);
    const writing = await spilled(s, false);
    expect(s.stats().artifacts).toBe(2);
    clock.t += 5000;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.stats().artifacts, "no create or read was needed").toBe(1);
    expect(() => s.get(done.e, done.id)).toThrow();
    expect(s.get(writing.e, writing.id).complete).toBe(false);
    await writing.w.end();
    s.dispose();
  });

  it("is stopped by dispose and does not hold the process (the timer is unref'd)", async () => {
    const s = store();
    await spilled(s);
    s.dispose();
    clock.t += 5000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.stats().artifacts).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a deletion that failed on later sweeps, a bounded number of times", async () => {
    const s = store();
    const a = await spilled(s);
    const file = s.get(a.e, a.id).file;
    // Stand in for a file Windows still reports as delete-pending: a directory cannot be removed by a plain file removal.
    await vi.advanceTimersByTimeAsync(0);
    rmSync(file, { force: true });
    mkdirSync(file);
    writeFileSync(join(file, "held"), "x");
    clock.t += 5000;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.stats().artifacts).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(file), "the first attempt failed").toBe(true);
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, "a plain file again");
    await vi.advanceTimersByTimeAsync(200);
    for (let i = 0; i < 200 && existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(file), "a later sweep removed it").toBe(false);
    s.dispose();
  });
});
