// interrupt, timeout, escalation to killing the process tree, kernel loss and disposal, against a real interpreter.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { alive, run, sandbox, until, type Sandbox } from "./support/eval-python.js";

const T = 90_000;
let sb: Sandbox | undefined;
afterEach(async () => {
  await sb?.cleanup();
  sb = undefined;
});

const abortAfter = (ms: number): AbortSignal => {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
};

describe("python kernel: interrupt and timeout", () => {
  it("interrupts a busy loop, a sleep and an awaited sleep cooperatively and keeps the globals", async () => {
    sb = sandbox();
    const k = await sb.start();
    const other = await sb.start();
    await run(k, "keep = 'still here'", { cwd: sb.root });
    await run(other, "mine = 1", { cwd: sb.root });
    for (const code of ["while True:\n    pass", "import time\ntime.sleep(60)", "import asyncio\nawait asyncio.sleep(60)"]) {
      const t0 = Date.now();
      const r = await run(k, code, { cwd: sb.root, signal: abortAfter(400) });
      expect(r.result).toMatchObject({ state: "cancelled", stateLost: false });
      expect(r.result.termination).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(10_000);
    }
    expect((await run(k, "keep", { cwd: sb.root })).displays).toEqual([{ type: "text", data: "'still here'" }]);
    // Another session in the same sandbox is not touched.
    expect((await run(other, "mine", { cwd: sb.root })).displays).toEqual([{ type: "text", data: "1" }]);
  }, T);

  it("reports a timeout as timedOut with the state kept", async () => {
    sb = sandbox();
    const k = await sb.start();
    await run(k, "v = 1", { cwd: sb.root });
    const r = await run(k, "while True:\n    pass", { cwd: sb.root, timeoutMs: 500 });
    expect(r.result).toMatchObject({ state: "timedOut", stateLost: false });
    expect((await run(k, "v", { cwd: sb.root })).displays).toEqual([{ type: "text", data: "1" }]);
  }, T);

  it("does not let an interrupt aimed at one cell hit the next one", async () => {
    sb = sandbox();
    const k = await sb.start();
    await run(k, "1", { cwd: sb.root, signal: abortAfter(1) });
    const r = await run(k, "import time\ntime.sleep(0.5)\n'fine'", { cwd: sb.root });
    expect(r.result.state).toBe("completed");
  }, T);

  it("escalates to killing the whole tree when the cell ignores the interrupt, and proves the grandchild is gone", async () => {
    sb = sandbox({ interruptGraceMs: 600 });
    const k = await sb.start();
    await run(k, "x = 1", { cwd: sb.root });
    const code = [
      "import subprocess, sys, time",
      "child = subprocess.Popen([sys.executable, '-c', 'import signal, time\\ntry:\\n    signal.signal(signal.SIGTERM, signal.SIG_IGN)\\nexcept Exception:\\n    pass\\ntime.sleep(600)'])",
      "print('CHILD', child.pid, flush=True)",
      // The loop is a function so that the interrupt cannot land outside the `try`, on the jump back of the loop.
      "def spin():",
      "    while True:",
      "        time.sleep(0.05)",
      "while True:",
      "    try:",
      "        spin()",
      "    except KeyboardInterrupt:",
      "        pass",
    ].join("\n");
    const seen: string[] = [];
    const pids = new Promise<number>((resolve) => {
      const iv = setInterval(() => {
        const m = /CHILD (\d+)/.exec(seen.join(""));
        if (m) {
          clearInterval(iv);
          resolve(Number(m[1]));
        }
      }, 20);
    });
    const kernelPid = k.pid as number;
    const ctl = new AbortController();
    const res = k.execute({ cellId: "stuck", language: "py", code, cwd: sb.root, timeoutMs: 0 }, { stdout: (t) => seen.push(t), stderr: () => undefined, display: () => undefined, status: () => undefined }, ctl.signal);
    const child = await pids;
    expect(alive(child)).toBe(true);
    ctl.abort();
    const r = await res;
    expect(r).toMatchObject({ state: "cancelled", stateLost: true });
    expect(r.termination?.outcome).toBe("gone");
    expect(alive(kernelPid)).toBe(false);
    expect(await until(() => !alive(child), 5000)).toBe(true);
    await k.exited;
    // The dead kernel says so, truthfully, for the next cell; nothing is replayed.
    const next = await run(k, "x", { cwd: sb.root });
    expect(next.result).toMatchObject({ state: "died", stateLost: true });
    expect(next.stdout).toBe("");
  }, T);

  it("reports died when the kernel is killed from outside, and a new kernel starts fresh", async () => {
    sb = sandbox();
    const k = await sb.start();
    await run(k, "secret = 42", { cwd: sb.root });
    const pid = k.pid as number;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const out = { result: undefined as unknown };
    const pending = k.execute({ cellId: "sleepy", language: "py", code: "import time\nprint('go', flush=True)\ntime.sleep(60)", cwd: sb.root, timeoutMs: 0 }, { stdout: () => started(), stderr: () => undefined, display: () => undefined, status: () => undefined }, new AbortController().signal);
    await running;
    process.kill(pid, "SIGKILL");
    out.result = await pending;
    const r = { result: out.result as Awaited<typeof pending> };
    expect(r.result).toMatchObject({ state: "died", stateLost: true });
    expect(r.result.error?.name).toBe("KernelDied");
    const exit = await k.exited;
    expect(exit.code !== 0 || exit.signal !== null).toBe(true);
    const fresh = await sb.start();
    expect(fresh.pid).not.toBe(pid);
    expect((await run(fresh, "secret", { cwd: sb.root })).result.error?.name).toBe("NameError");
  }, T);

  it("dispose leaves no process behind, including children the cell started", async () => {
    sb = sandbox();
    const k = await sb.start();
    const r = await run(k, "import subprocess, sys\np = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'])\nprint(p.pid)", { cwd: sb.root });
    const child = Number(r.stdout.trim());
    const pid = k.pid as number;
    expect(alive(child)).toBe(true);
    const t = await k.dispose();
    expect(t?.outcome).toBe("gone");
    expect(await until(() => !alive(pid) && !alive(child), 8000)).toBe(true);
    expect((await k.dispose())?.outcome).toBe("gone");
  }, T);

  it("stops the processes a kernel left behind when it exits on its own, also in a virtual environment", async () => {
    sb = sandbox();
    const own = await sb.backend.resolve(sb.root);
    if (!own.ok) throw new Error(own.reason);
    execFileSync(own.interpreter.executable, ["-m", "venv", "--without-pip", join(sb.root, ".venv")]);
    const python = join(sb.root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const venv = sandbox({ configured: () => ({ path: python, scope: "user" }) });
    try {
      const spawnChild = "import os, subprocess, sys\np = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\nprint(p.pid, flush=True)\n";
      for (const box of [sb, venv]) {
        const k = await box.start();
        const r = await run(k, `${spawnChild}os._exit(3)`, { cwd: box.root });
        expect(r.result).toMatchObject({ state: "died", exitCode: 3, termination: { outcome: "gone" } });
        expect(alive(Number(r.stdout.trim()))).toBe(false);
        // The same between cells, where the kernel's owner disposes it.
        const idle = await box.start();
        const left = await run(idle, `${spawnChild}import threading\nthreading.Timer(0.3, lambda: os._exit(4)).start()`, { cwd: box.root });
        await idle.exited;
        expect((await idle.dispose())?.outcome).toBe("gone");
        expect(alive(Number(left.stdout.trim()))).toBe(false);
      }
    } finally {
      await venv.cleanup();
    }
  }, T);

  it("a kernel that exits by itself resolves exited and reports died on the next cell", async () => {
    sb = sandbox();
    const k = await sb.start();
    const r = await run(k, "import os\nos._exit(7)", { cwd: sb.root });
    expect(r.result).toMatchObject({ state: "died", exitCode: 7, stateLost: true });
    expect((await k.exited).code).toBe(7);
  }, T);
});
