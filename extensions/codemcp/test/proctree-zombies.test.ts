// The Unix verdict about processes that ended but were never reaped, with `ps` and the processes themselves faked, so it runs everywhere.
import type * as childProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryTermination, terminateTree } from "../src/workspace/proctree.js";

type Done = (e: Error | null, out: string) => void;
const fake = vi.hoisted(() => ({ states: undefined as string | undefined, looks: 0 }));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  execFile: (_exe: string, args: string[], _opts: unknown, done: Done) => {
    const states = args.includes("pid=,pgid=,stat=");
    if (states) fake.looks++;
    queueMicrotask(() => (states && fake.states !== undefined ? done(null, fake.states) : done(new Error("no ps"), "")));
  },
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  fake.looks = 0;
  vi.spyOn(process, "kill").mockReturnValue(true); // Linux: a signal reaches a zombie as well
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settled = async <T>(p: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(20_000);
  return p;
};

describe("a process group that still answers signals", () => {
  it("is gone when only zombies are left in it, and is found so long before the deadline", async () => {
    fake.states = "  500   500 Z\n  501   500 Z+\n  900   900 S\n";
    const began = Date.now();
    let after = Infinity;
    const t = await settled(terminateTree(500, 8000).finally(() => { after = Date.now() - began; }));
    expect(t).toMatchObject({ outcome: "gone" });
    expect(after).toBeLessThan(1000);
    expect(await settled(retryTermination(500, { outcome: "survivors", survivors: 1, method: "process-group", group: true }))).toMatchObject({ outcome: "gone" });
  });

  it("has survivors while one member runs, without a listing for every probe", async () => {
    fake.states = "  500   500 Z\n  501   500 S\n";
    expect(await settled(terminateTree(500, 8000))).toMatchObject({ outcome: "survivors" });
    expect(fake.looks).toBeLessThan(40);
  });

  it("has survivors when the states cannot be listed", async () => {
    fake.states = undefined;
    expect(await settled(terminateTree(500, 8000))).toMatchObject({ outcome: "survivors" });
  });
});
