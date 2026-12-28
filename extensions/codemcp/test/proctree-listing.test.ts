// The Windows verdict when listing the machine is slow or fails, with the listing, taskkill and the processes themselves faked.
import type * as childProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminateTree } from "../src/workspace/proctree.js";

type Done = (e: Error | null, out: string) => void;
interface Listing { ms: number; procs?: [pid: number, ppid: number, start: number][] }
const fake = vi.hoisted(() => ({ listings: [] as unknown[], taskkills: 0, running: new Set<number>() }));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  spawn: () => { throw new Error("the resident lister cannot start"); },
  execFile: (exe: string, args: string[], opts: { timeout: number }, done: Done) => {
    if (exe === "taskkill") {
      fake.taskkills++;
      for (const a of args) fake.running.delete(Number(a));
      return void queueMicrotask(() => done(null, ""));
    }
    const l = fake.listings.shift() as Listing | undefined;
    const ok = l?.procs !== undefined && l.ms <= opts.timeout;
    setTimeout(() => done(ok ? null : new Error("no listing"), ok ? l.procs!.map((p) => p.join(" ")).join("\n") : ""), Math.min(l?.ms ?? 0, opts.timeout));
  },
}));

const other: [number, number, number] = [900_001, 1, 50];
const root: [number, number, number] = [900_010, 1, 100];
const child: [number, number, number] = [900_011, 900_010, 200];

beforeEach(() => {
  vi.useFakeTimers();
  fake.listings = [];
  fake.taskkills = 0;
  fake.running = new Set([other[0], root[0], child[0]]);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (!fake.running.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (signal !== 0) fake.running.delete(pid);
    return true;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settled = async <T>(p: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(20_000);
  return p;
};

describe.skipIf(process.platform !== "win32")("terminateTree on a loaded Windows machine", () => {
  it("needs two listings and no helper program, also when a process that has ended is still listed", async () => {
    fake.listings = [{ ms: 3000, procs: [other, root, child] }, { ms: 3000, procs: [other, child] }];
    expect(await settled(terminateTree(root[0], 8000))).toMatchObject({ outcome: "gone" });
    expect([fake.listings.length, fake.taskkills, [...fake.running]]).toEqual([0, 0, [other[0]]]);
  });

  it("lists again when a listing fails while there is time left", async () => {
    fake.listings = [{ ms: 10 }, { ms: 500, procs: [other, root, child] }, { ms: 10 }, { ms: 500, procs: [other] }];
    expect(await settled(terminateTree(root[0], 8000))).toMatchObject({ outcome: "gone" });
  });

  it("does not hold a caller with time left to the budget of one without", async () => {
    const all = [other, root, child];
    fake.listings = [{ ms: 500, procs: all }, { ms: 2500, procs: all }, { ms: 500, procs: [other] }];
    const first = terminateTree(other[0], 8000);
    const hurried = terminateTree(root[0], 1);
    const patient = terminateTree(root[0], 8000);
    expect((await settled(hurried)).outcome).toBe("unknown");
    expect((await patient).outcome).toBe("gone");
    await first;
  });

  it("finds and ends what a member started after the first listing", async () => {
    const late: [number, number, number] = [900_012, 900_011, 300];
    fake.running.add(late[0]);
    fake.listings = [{ ms: 10, procs: [other, root, child] }, { ms: 10, procs: [other, late] }, { ms: 10, procs: [other] }];
    expect(await settled(terminateTree(root[0], 8000))).toMatchObject({ outcome: "gone" });
    expect([...fake.running]).toEqual([other[0]]);
  });
});
