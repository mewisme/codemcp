// Termination under heavy machine load: every tree must still be proven gone (never "unknown" or a survivor), and a process that
// is not part of any tree must be left alone, however slow the process listing becomes.
import { spawn, type ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { terminateTree } from "../src/workspace/proctree.js";

// The default budget (8 s) is a product bound: on a saturated machine one PowerShell listing alone can take seconds, so a proof
// that must succeed gets room; the tight-budget test below shows that running out of budget is never reported as gone.
const ROOM_MS = 60_000;
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const until = async (f: () => boolean, ms: number): Promise<void> => {
  for (const end = Date.now() + ms; !f() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
};
const hang = (): ChildProcess => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
const burn = (): ChildProcess => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore", windowsHide: true });

describe("terminateTree under load", () => {
  it("proves every tree gone while the CPU is saturated, and leaves a bystander alone", async () => {
    const burners = Array.from({ length: Math.max(8, (await import("node:os")).availableParallelism() * 2) }, burn);
    const kids = Array.from({ length: 12 }, hang);
    const bystander = hang();
    try {
      await until(() => [...kids, bystander].every((k) => k.pid !== undefined), 5000);
      const results = await Promise.all(kids.map((k) => terminateTree(k.pid as number, ROOM_MS)));
      expect(results.map((r) => r.outcome)).toEqual(kids.map(() => "gone"));
      await until(() => kids.every((k) => !isAlive(k.pid as number)), 5000);
      for (const k of kids) expect(isAlive(k.pid as number), `pid ${k.pid} is gone`).toBe(false);
      expect(isAlive(bystander.pid as number), "a process that is not in any tree is untouched").toBe(true);
    } finally {
      for (const p of [...burners, ...kids, bystander]) if (p.pid !== undefined && isAlive(p.pid)) p.kill("SIGKILL");
    }
  }, 90_000);

  it("never reports gone for a tree that is still running when the budget is too small to look", async () => {
    const burners = Array.from({ length: Math.max(8, (await import("node:os")).availableParallelism() * 2) }, burn);
    const kids = Array.from({ length: 8 }, hang);
    try {
      await until(() => kids.every((k) => k.pid !== undefined), 5000);
      // Sampled at the moment of the answer: "gone" must be true then, not merely true a moment later.
      const answers = await Promise.all(kids.map(async (k) => {
        const r = await terminateTree(k.pid as number, 1);
        return { outcome: r.outcome, alive: isAlive(k.pid as number) };
      }));
      for (const a of answers) {
        if (a.outcome === "gone") expect(a.alive, "gone was claimed for a running process").toBe(false);
        else expect(["unknown", "survivors"]).toContain(a.outcome);
      }
      await until(() => kids.every((k) => !isAlive(k.pid as number)), 15_000);
    } finally {
      for (const p of [...burners, ...kids]) if (p.pid !== undefined && isAlive(p.pid)) p.kill("SIGKILL");
    }
  }, 90_000);
});
