// Real Windows processes: termination of many trees at once, a bystander untouched, and reused pids never claimed.
import { describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { descendantsOf, terminateTree } from "../src/workspace/proctree.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** A node process that starts one node grandchild and prints its pid. */
function tree(): Promise<{ child: ChildProcess; grand: number }> {
  const code = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)";
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout?.once("data", (b: Buffer) => resolve({ child, grand: Number(b.toString().trim()) }));
  });
}

describe("descendantsOf", () => {
  const procs = [
    { pid: 10, ppid: 1, start: 1000 },
    { pid: 11, ppid: 10, start: 1100 },
    { pid: 12, ppid: 11, start: 1200 },
    { pid: 99, ppid: 10, start: 500 }, // claims the root as parent but is older than it: a reused parent pid
  ];
  it("follows parent links by creation time and never adopts a process older than its parent", () => {
    expect([...descendantsOf(10, procs).keys()].sort()).toEqual([10, 11, 12]);
  });
  it("does not treat a different process that reuses a known pid as the known one", () => {
    const known = new Map([[11, 1100]]);
    const reused = [{ pid: 10, ppid: 1, start: 1000 }, { pid: 11, ppid: 10, start: 5000 }];
    const t = descendantsOf(10, reused, known);
    expect(t.get(11)).toBe(1100);
  });
});

describe.skipIf(process.platform !== "win32")("terminateTree on Windows", () => {
  it("ends 16 trees terminated in parallel, reports them gone and leaves a bystander alone", async () => {
    const bystander = await tree();
    const trees = await Promise.all(Array.from({ length: 16 }, () => tree()));
    try {
      const results = await Promise.all(trees.map((t) => terminateTree(t.child.pid as number, 30_000)));
      expect(results.map((r) => r.outcome)).toEqual(Array(16).fill("gone"));
      for (const t of trees) {
        expect(alive(t.child.pid as number)).toBe(false);
        expect(alive(t.grand)).toBe(false);
      }
      expect(alive(bystander.child.pid as number)).toBe(true);
      expect(alive(bystander.grand)).toBe(true);
    } finally {
      for (const t of [bystander, ...trees]) {
        t.child.kill();
        try {
          process.kill(t.grand);
        } catch {
          /* gone */
        }
      }
    }
  }, 60_000);

  it("reports a tree that is already gone as gone", async () => {
    const t = await tree();
    await terminateTree(t.child.pid as number);
    const again = await terminateTree(t.child.pid as number);
    expect(again.outcome).not.toBe("survivors");
  }, 30_000);
});
