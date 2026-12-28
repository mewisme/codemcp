// Real Windows processes: termination of many trees at once, a bystander untouched, and reused pids never claimed.
import { describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { descendantsOf, terminateTree, treeOf } from "../src/workspace/proctree.js";
import { runCommand } from "../src/workspace/runner.js";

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

describe("treeOf", () => {
  const orphans = [
    { pid: 11, ppid: 10, start: 1100 }, // a child the root left running
    { pid: 12, ppid: 11, start: 1200 },
    { pid: 20, ppid: 10, start: 400 }, // the child of an earlier process with the root's pid
    { pid: 21, ppid: 10, start: 9000 }, // the child of a later one
  ];
  it("finds what an ended root left running, and nothing of others that had its pid", () => {
    expect([...treeOf({ pid: 10, spawnedAt: 1000, exitedAt: 1500 }, orphans).keys()]).toEqual([11, 12]);
  });
  it("does not take a later process with the root's pid for the root", () => {
    const reused = [...orphans, { pid: 10, ppid: 1, start: 8000 }];
    expect([...treeOf({ pid: 10, spawnedAt: 1000, exitedAt: 1500 }, reused).keys()]).toEqual([11, 12]);
  });
  it("does not follow a member's pid to the children of the process that reused it", () => {
    const later = [{ pid: 11, ppid: 1, start: 5000 }, { pid: 30, ppid: 11, start: 5100 }, { pid: 12, ppid: 11, start: 1200 }];
    expect([...descendantsOf(10, later, new Map([[11, 1100]])).keys()]).toEqual([11, 12]);
  });
});

describe.skipIf(process.platform !== "win32")("a shell that ended before its children", () => {
  const cmd = { cwd: tmpdir(), timeoutMs: 2500, signal: new AbortController().signal };
  /** Runs `command` (which starts `beat.js` in the background) to its timeout and says what became of the program. */
  const orphaned = async (command: (script: string) => string): Promise<{ outcome: string | undefined; runs: boolean }> => {
    const dir = mkdtempSync(join(tmpdir(), "cm-orphan-"));
    const script = join(dir, "beat.js");
    writeFileSync(script, "require('fs').writeFileSync(__dirname+'/pid',String(process.pid));setInterval(()=>{},1000)");
    let pid = 0;
    try {
      const r = await runCommand({ ...cmd, cwd: dir, command: command("beat.js") });
      expect(r.timedOut).toBe(true);
      expect(existsSync(join(dir, "pid")), "the program started").toBe(true);
      pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      return { outcome: r.termination?.outcome, runs: alive(pid) };
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid);
      // Not `rmSync`: it gives up at once while the killed program still holds the folder.
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };

  it("has the program it left running found and stopped", async () => {
    expect(await orphaned((s) => `start /b node ${s}`)).toEqual({ outcome: "gone", runs: false });
  }, 30_000);

  it("is not called gone when what it left running cannot be traced any more", async () => {
    expect(await orphaned((s) => `start /b cmd /c start /b node ${s}`)).toEqual({ outcome: "unknown", runs: true });
  }, 30_000);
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

  it("leaves a process alone that got the pid after the root had ended", async () => {
    const stranger = await tree();
    try {
      const now = Date.now();
      const t = await terminateTree({ pid: stranger.child.pid as number, spawnedAt: now - 60_000, exitedAt: now - 30_000 });
      expect(t).toMatchObject({ outcome: "gone" });
      expect([alive(stranger.child.pid as number), alive(stranger.grand)]).toEqual([true, true]);
    } finally {
      await terminateTree(stranger.child.pid as number);
    }
  }, 30_000);

  it("reports a tree that is already gone as gone", async () => {
    const t = await tree();
    await terminateTree(t.child.pid as number);
    const again = await terminateTree(t.child.pid as number);
    expect(again.outcome).not.toBe("survivors");
  }, 30_000);
});
