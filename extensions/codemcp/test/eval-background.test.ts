// Background eval jobs on REAL kernels: a long cell returns a job reference after the foreground period, stays one registered
// operation, is never reported finished while it runs, keeps its original timeout, can be waited for, read and stopped by its owner
// only, and ends with the activation. The gateway is not involved (the manager is under test).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BUN_PATH, envelope, realRig, until, waitGone, type RealRig } from "./support/eval-real.js";

const T = 90_000;

interface Lang {
  name: string;
  language: "py" | "js";
  runtime: "python" | "bun";
  skip: boolean;
  /** Sleeps `ms`, then prints "done". */
  sleepThenDone: (ms: number) => string;
  spin: string;
  bridgeCall: string;
}

const LANGS: Lang[] = [
  {
    name: "python",
    language: "py",
    runtime: "python",
    skip: false,
    sleepThenDone: (ms) => `import time\ntime.sleep(${ms / 1000})\nprint("done")`,
    spin: "import os, signal, subprocess, sys\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\nopen('child.pid', 'w').write(str(child.pid))\nwhile True:\n    pass",
    bridgeCall: "import time\ntime.sleep(1.5)\ntry:\n    tool.call('read_file', {'path': 'a'}).result()\n    print('called')\nexcept ToolError as e:\n    print('code', e.code)",
  },
  {
    name: "bun",
    language: "js",
    runtime: "bun",
    skip: !BUN_PATH,
    sleepThenDone: (ms) => `await new Promise((r) => setTimeout(r, ${ms}));\nconsole.log("done");`,
    spin: "const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 120000)'], { stdout: 'ignore', stderr: 'ignore' });\nrequire('node:fs').writeFileSync('child.pid', String(child.pid));\nfor (;;) {}",
    bridgeCall: "await new Promise((r) => setTimeout(r, 1500));\ntry { await tool.call('read_file', { path: 'a' }); console.log('called'); } catch (e) { console.log('code', e.code); }",
  },
];

for (const L of LANGS) {
  describe.skipIf(L.skip)(`background eval jobs on a real ${L.name} kernel`, () => {
    const rigs: RealRig[] = [];
    const rig = (o: Parameters<typeof realRig>[0] = {}): RealRig => {
      const r = realRig({ runtimes: [L.runtime], ...o });
      rigs.push(r);
      return r;
    };
    afterAll(async () => {
      await Promise.all(rigs.map((r) => r.cleanup()));
    }, T * 2);

    it("returns a cell that finishes inside the foreground period like a normal call", async () => {
      const r = rig();
      const out = await r.run(L.language, L.sleepThenDone(100), { background: true, foregroundMs: 20_000 });
      expect(out.state).toBe("completed");
      expect(out.jobId).toBeUndefined();
      expect(out.stdout.trim()).toBe("done");
    }, T);

    it("returns a job after the foreground period, keeps the cell in Operations and delivers the result later", async () => {
      const r = rig();
      const e = envelope();
      const out = await r.run(L.language, L.sleepThenDone(3500), { env: e, background: true, foregroundMs: 300, title: "slow" });
      expect(out.state).toBe("background");
      expect(out.jobId).toMatch(/^evj-[0-9a-f]{16}$/);
      expect(out.stdout).toBe("");
      expect(out.elapsedMs).toBeLessThan(3000);
      // Still one registered operation, running, and never listed as finished.
      // The cell is a registered operation from the moment it runs; on a slow runner the kernel may still be starting when the foreground period ends.
      const cellsNow = () => r.m.resources(1).filter((x) => x.kind === "eval_cell");
      await vi.waitFor(() => expect(cellsNow()).toHaveLength(1), { timeout: 10_000, interval: 25 });
      const cells = cellsNow();
      expect(cells[0]).toMatchObject({ state: "running", terminable: true });
      const running = await r.m.jobStatus(e, out.jobId!, 0, new AbortController().signal);
      expect(running).toMatchObject({ state: "running", jobId: out.jobId });
      expect(running?.result).toBeUndefined();
      // A bounded wait that is too short returns the running state; a long enough one returns the result.
      expect((await r.m.jobStatus(e, out.jobId!, 100, new AbortController().signal))?.state).toBe("running");
      const done = await r.m.jobStatus(e, out.jobId!, 20_000, new AbortController().signal);
      expect(done?.state).toBe("completed");
      expect(done?.result?.stdout.trim()).toBe("done");
      expect(r.m.resources(1).filter((x) => x.kind === "eval_cell" && x.state === "running")).toHaveLength(0);
      // The result stays readable for its owner.
      expect((await r.m.jobStatus(e, out.jobId!, 0, new AbortController().signal))?.result?.state).toBe("completed");
    }, T);

    it("hides a job from every other caller, subagent attempt and activation", async () => {
      const r = rig();
      const e = envelope();
      const out = await r.run(L.language, L.sleepThenDone(2500), { env: e, background: true, foregroundMs: 200 });
      const id = out.jobId!;
      const sig = new AbortController().signal;
      expect(await r.m.jobStatus(envelope({ callerId: "mallory" }), id, 0, sig)).toBeUndefined();
      expect(await r.m.jobStatus(envelope({ agentId: "run-x", attemptGeneration: 1 }), id, 0, sig)).toBeUndefined();
      expect(await r.m.jobStatus(envelope({ activationGeneration: 2 }), id, 0, sig)).toBeUndefined();
      expect(await r.m.interruptJob(envelope({ callerId: "mallory" }), id)).toEqual({ found: false });
      // still the owner's job: queued while a slow runner starts the kernel, running afterwards
      expect(["queued", "running"]).toContain((await r.m.jobStatus(e, id, 0, sig))?.state);
      await r.m.jobStatus(e, id, 20_000, sig);
    }, T);

    it("does not extend the original timeout and reports a timed-out job truthfully", async () => {
      const r = rig();
      const e = envelope();
      const out = await r.run(L.language, L.sleepThenDone(30_000), { env: e, background: true, foregroundMs: 200, timeoutMs: 1500 });
      expect(out.state).toBe("background");
      const done = await r.m.jobStatus(e, out.jobId!, 30_000, new AbortController().signal);
      expect(done?.state).toBe("timedOut");
      expect(done?.result?.stdout).toBe("");
      expect(done!.elapsedMs).toBeLessThan(12_000);
    }, T);

    it("stops a running job on request, kills the whole tree and says whether that is proven", async () => {
      const r = rig({ limits: { graceMs: 700 } });
      const e = envelope();
      const out = await r.run(L.language, L.spin, { env: e, background: true, foregroundMs: 200, timeoutMs: 60_000 });
      expect(out.state).toBe("background");
      const pidFile = join(r.work, "child.pid");
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 30_000);
      const pid = Number(readFileSync(pidFile, "utf8"));
      const stopped = await r.m.interruptJob(e, out.jobId!);
      expect(stopped).toMatchObject({ found: true, stopped: true });
      const done = await r.m.jobStatus(e, out.jobId!, 10_000, new AbortController().signal);
      expect(done?.state).toBe("cancelled");
      expect(done?.result?.termination?.outcome).toBe("gone");
      expect(await waitGone(pid)).toBe(true);
    }, T);

    it("can be stopped from the operations list like any cell", async () => {
      const r = rig({ limits: { graceMs: 700 } });
      const e = envelope();
      const out = await r.run(L.language, L.spin, { env: e, background: true, foregroundMs: 200, timeoutMs: 60_000 });
      // Under load the kernel can still be starting when the foreground period ends: wait for the cell to be listed.
      let cell = r.m.resources(1).find((x) => x.kind === "eval_cell");
      for (let i = 0; i < 200 && !cell; i++) {
        await new Promise((res) => setTimeout(res, 50));
        cell = r.m.resources(1).find((x) => x.kind === "eval_cell");
      }
      if (!cell) throw new Error("the background cell never appeared in the operations list");
      const res = await r.m.stopResource(1, "eval_cell", cell.id);
      expect(res.confirmed).toBe(true);
      expect((await r.m.jobStatus(e, out.jobId!, 10_000, new AbortController().signal))?.state).toBe("cancelled");
    }, T);

    it("refuses calls to CodeMCP tools once the cell runs in the background", async () => {
      const r = rig();
      const e = envelope();
      r.gw.handler = () => Promise.reject(new Error("must not reach the gateway"));
      const out = await r.run(L.language, L.bridgeCall, { env: e, background: true, foregroundMs: 200 });
      const done = await r.m.jobStatus(e, out.jobId!, 20_000, new AbortController().signal);
      expect(done?.result?.stdout.trim()).toBe("code UnsupportedCapability");
      expect(r.gw.calls()).toHaveLength(0);
    }, T);

    it("caps running jobs per caller and in total", async () => {
      const r = rig({ limits: { maxJobsPerOwner: 1, maxJobs: 2 } });
      const e = envelope();
      const a = await r.run(L.language, L.sleepThenDone(4000), { env: e, sessionId: "a", background: true, foregroundMs: 200 });
      expect(a.state).toBe("background");
      await expect(r.run(L.language, L.sleepThenDone(100), { env: e, sessionId: "b", background: true })).rejects.toMatchObject({ code: "RateLimited" });
      const other = envelope({ callerId: "bob" });
      expect((await r.run(L.language, L.sleepThenDone(4000), { env: other, sessionId: "a", background: true, foregroundMs: 200 })).state).toBe("background");
      await expect(r.run(L.language, L.sleepThenDone(100), { env: envelope({ callerId: "carol" }), background: true })).rejects.toMatchObject({ code: "RateLimited" });
      await r.m.jobStatus(e, a.jobId!, 20_000, new AbortController().signal);
    }, T);

    it("counts calls that are still in their foreground period, and frees the place of one that ends there", async () => {
      const r = rig({ limits: { maxJobsPerOwner: 2 } });
      const e = envelope();
      const calls = ["a", "b", "c"].map((sessionId) => r.run(L.language, L.sleepThenDone(50), { env: e, sessionId, background: true, foregroundMs: 30_000 }));
      const codes = (await Promise.allSettled(calls)).map((c) => (c.status === "fulfilled" ? c.value.state : (c.reason as { code: string }).code));
      expect(codes).toEqual(["completed", "completed", "RateLimited"]);
      expect((await r.run(L.language, L.sleepThenDone(50), { env: e, sessionId: "a", background: true, foregroundMs: 30_000 })).state).toBe("completed");
    }, T);

    it("ends the job and its processes when the activation ends, and forgets it", async () => {
      const r = rig({ limits: { graceMs: 700 } });
      const e = envelope();
      const out = await r.run(L.language, L.spin, { env: e, background: true, foregroundMs: 200, timeoutMs: 60_000 });
      const pidFile = join(r.work, "child.pid");
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 30_000);
      const pid = Number(readFileSync(pidFile, "utf8"));
      await r.m.fence();
      expect(await waitGone(pid)).toBe(true);
      expect(await r.m.jobStatus(e, out.jobId!, 0, new AbortController().signal)).toBeUndefined();
      expect(r.m.resources(1).filter((x) => x.kind === "eval_cell" && x.state === "running")).toHaveLength(0);
    }, T);

    it("works with a throw-away kernel, which goes with the cell", async () => {
      const r = rig();
      const e = envelope();
      const out = await r.run(L.language, L.sleepThenDone(2000), { env: e, persistent: false, background: true, foregroundMs: 200 });
      expect(out.sessionId).toBe("throwaway");
      const done = await r.m.jobStatus(e, out.jobId!, 20_000, new AbortController().signal);
      expect(done?.state).toBe("completed");
      await until(() => r.m.sessions(e).length === 0, 10_000);
    }, T);
  });
}
