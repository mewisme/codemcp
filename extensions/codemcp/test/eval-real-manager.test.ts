// The Eval manager with a REAL CPython and a REAL Bun behind it: the `execute` tool's path end to end below the gateway
// (arguments, owner, session, queue, kernel, output pipeline). Persistent globals, reset, cancel with a descendant, ordered output,
// per-session serialisation and a kernel that dies are checked on both runtimes with the same expectations.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseSelector } from "../src/workspace/eval/sessions.js";
import { BUN_PATH, envelope, realRig, until, waitGone, type RealRig } from "./support/eval-real.js";

const T = 90_000;

interface Lang {
  name: string;
  language: "py" | "js";
  runtime: "python" | "bun";
  skip: boolean;
  define: string;
  call: string;
  tla: string;
  mixed: string;
  spawnAndSpin: (marker: string) => string;
  stopsPolitely: string;
  appendThenExit: string;
  readCounter: string;
  /** Prints "<start> <end>" (milliseconds) around a delay. */
  window: (ms: number) => string;
  setGlobal: string;
  getGlobal: string;
}

const LANGS: Lang[] = [
  {
    name: "python",
    language: "py",
    runtime: "python",
    skip: false,
    define: "import math\ncounter = 41\ndef bump():\n    global counter\n    counter += 1\n    return counter + math.floor(0.5)",
    call: "bump()",
    tla: "import asyncio\nawait asyncio.sleep(0)\nvalue = 7\nvalue * 6",
    mixed: 'import sys\nprint("first")\nsys.stderr.write("second\\n")\ndisplay({"k": 1})\nprint("third")',
    spawnAndSpin: () => "import os, signal, subprocess, sys\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\nopen('child.pid', 'w').write(str(child.pid))\nwhile True:\n    pass",
    stopsPolitely: "import time\nwhile True:\n    time.sleep(0.05)",
    appendThenExit: "import os\nopen('counter.txt', 'a').write('x')\nos._exit(3)",
    readCounter: "print(len(open('counter.txt').read()))",
    window: (ms) => `import time\nt0 = time.time() * 1000\ntime.sleep(${ms / 1000})\nprint(int(t0), int(time.time() * 1000))`,
    setGlobal: "marker = 'from-python'",
    getGlobal: "print(globals().get('marker', 'missing'))",
  },
  {
    name: "bun",
    language: "js",
    runtime: "bun",
    skip: !BUN_PATH,
    define: "let counter = 41;\nfunction bump() { counter += 1; return counter + Math.floor(0.5); }",
    call: "bump()",
    tla: "await Promise.resolve(0);\nconst value = 7;\nvalue * 6",
    mixed: 'console.log("first");\nconsole.error("second");\ndisplay.json({ k: 1 });\nconsole.log("third");',
    spawnAndSpin: () => "const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 120000)'], { stdout: 'ignore', stderr: 'ignore' });\nrequire('node:fs').writeFileSync('child.pid', String(child.pid));\nfor (;;) {}",
    stopsPolitely: "await new Promise(() => {});",
    appendThenExit: "require('node:fs').appendFileSync('counter.txt', 'x');\nprocess.exit(3);",
    readCounter: "console.log(require('node:fs').readFileSync('counter.txt', 'utf8').length)",
    window: (ms) => `const t0 = Date.now();\nawait new Promise((r) => setTimeout(r, ${ms}));\nconsole.log(t0, Date.now());`,
    setGlobal: "var marker = 'from-bun';",
    getGlobal: "console.log(typeof marker === 'undefined' ? 'missing' : marker)",
  },
];

for (const L of LANGS) {
  describe.skipIf(L.skip)(`the eval manager on a real ${L.name} kernel`, () => {
    const rigs: RealRig[] = [];
    const rig = (o: Parameters<typeof realRig>[0] = {}): RealRig => {
      const r = realRig({ runtimes: [L.runtime], ...o });
      rigs.push(r);
      return r;
    };
    afterAll(async () => {
      await Promise.all(rigs.map((r) => r.cleanup()));
    }, T * 2);

    it("keeps definitions between calls of a session and echoes the last expression, with top-level await", async () => {
      const r = rig();
      const e = envelope();
      expect((await r.run(L.language, L.define, { env: e, sessionId: "s" })).state).toBe("completed");
      const out = await r.run(L.language, L.call, { env: e, sessionId: "s" });
      expect(out).toMatchObject({ state: "completed", stateLost: false, runtime: L.runtime });
      expect(out.displays).toMatchObject([{ type: "text", data: "42" }]);
      const again = await r.run(L.language, L.call, { env: e, sessionId: "s" });
      expect(again.displays).toMatchObject([{ type: "text", data: "43" }]);
      const awaited = await r.run(L.language, L.tla, { env: e, sessionId: "s" });
      expect(awaited.displays).toMatchObject([{ type: "text", data: "42" }]);
      // The same name for another caller or another session is a different kernel.
      const other = await r.run(L.language, "counter", { env: envelope({ callerId: "bob" }), sessionId: "s" });
      expect(other.state).toBe("failed");
      const elsewhere = await r.run(L.language, "counter", { env: e, sessionId: "t" });
      expect(elsewhere.state).toBe("failed");
    }, T);

    it("resets one session's globals on request and with reset:true, and leaves the other runtime's session alone", async () => {
      const r = rig({ runtimes: ["python", "bun"] });
      const e = envelope();
      await r.run(L.language, L.setGlobal, { env: e, sessionId: "s" });
      expect((await r.run(L.language, L.getGlobal, { env: e, sessionId: "s" })).stdout.trim()).toMatch(/from-/);
      const otherLang = L.language === "py" ? "js" : "py";
      const otherSet = L.language === "py" ? "var marker = 'from-bun';" : "marker = 'from-python'";
      const otherGet = L.language === "py" ? "console.log(typeof marker === 'undefined' ? 'missing' : marker)" : "print(globals().get('marker', 'missing'))";
      if (BUN_PATH) await r.run(otherLang, otherSet, { env: e, sessionId: "s" });
      const sel = parseSelector({ language: L.language, sessionId: "s" }, true);
      const res = await r.m.reset(e, { ...sel, runtime: sel.runtime!, rootUri: r.work });
      expect(res.found).toBe(true);
      expect((await r.run(L.language, L.getGlobal, { env: e, sessionId: "s" })).stdout.trim()).toBe("missing");
      if (BUN_PATH) expect((await r.run(otherLang, otherGet, { env: e, sessionId: "s" })).stdout.trim()).toMatch(/from-/);
      // reset:true on a call
      await r.run(L.language, L.setGlobal, { env: e, sessionId: "s" });
      const fresh = await r.run(L.language, L.getGlobal, { env: e, sessionId: "s", reset: true });
      expect(fresh.stdout.trim()).toBe("missing");
    }, T);

    it("orders stdout, stderr and displays as they were produced", async () => {
      const r = rig();
      const out = await r.run(L.language, L.mixed);
      expect(out.state).toBe("completed");
      expect(out.chunks).toEqual([{ stream: "stdout", chars: 6 }, { stream: "stderr", chars: 7 }, { display: 0 }, { stream: "stdout", chars: 6 }]);
      expect(out.stdout).toBe("first\nthird\n");
      expect(out.stderr).toBe("second\n");
      expect(out.displays[0]).toMatchObject({ type: "json", data: { k: 1 } });
    }, T);

    it("stops a cell that ignores the polite request, kills its whole tree and says so (nothing is left behind)", async () => {
      const r = rig({ limits: { graceMs: 700 } });
      const ac = new AbortController();
      const running = r.run(L.language, L.spawnAndSpin("x"), { signal: ac.signal, timeoutMs: 60_000 });
      await until(() => r.m.resources(1).some((x) => x.kind === "eval_cell" && x.state === "running"), 30_000);
      // The cell leaves the pid of its child in a file before it spins; the file is the signal that it is stuck in its loop.
      const pidFile = join(r.work, "child.pid");
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 30_000);
      const pid = Number(readFileSync(pidFile, "utf8"));
      ac.abort();
      const out = await running;
      expect(out.state).toBe("cancelled");
      expect(out.stateLost).toBe(true);
      expect(out.termination?.outcome).toBe("gone");
      expect(pid).toBeGreaterThan(0);
      expect(await waitGone(pid)).toBe(true);
      expect(out.warnings.join(" ")).toMatch(/stopped/);
    }, T);

    it("stops a cooperative cell on timeout without losing the session", async () => {
      const r = rig();
      const e = envelope();
      await r.run(L.language, L.setGlobal, { env: e, sessionId: "s" });
      const out = await r.run(L.language, L.stopsPolitely, { env: e, sessionId: "s", timeoutMs: 1000 });
      expect(["timedOut", "cancelled"]).toContain(out.state);
      expect(out.state).toBe("timedOut");
      const after = await r.run(L.language, L.getGlobal, { env: e, sessionId: "s" });
      expect(after.state).toBe("completed");
      if (!out.stateLost) expect(after.stdout.trim()).toMatch(/from-/);
    }, T);

    it("runs the cells of one session one after another and different sessions at the same time", async () => {
      const r = rig();
      const e = envelope();
      const nums = (s: string): [number, number] => s.trim().split(/\s+/).map(Number) as [number, number];
      const [a, b] = await Promise.all([r.run(L.language, L.window(700), { env: e, sessionId: "one" }), r.run(L.language, L.window(700), { env: e, sessionId: "one" })]);
      const [a0, a1] = nums(a.stdout);
      const [b0, b1] = nums(b.stdout);
      const [first, second] = a0 <= b0 ? [[a0, a1], [b0, b1]] : [[b0, b1], [a0, a1]];
      expect(second![0]!).toBeGreaterThanOrEqual(first![1]! - 5);
      const [c, d] = await Promise.all([r.run(L.language, L.window(900), { env: e, sessionId: "p" }), r.run(L.language, L.window(900), { env: e, sessionId: "q" })]);
      const [c0, c1] = nums(c.stdout);
      const [d0, d1] = nums(d.stdout);
      expect(Math.max(c0, d0)).toBeLessThan(Math.min(c1, d1));
    }, T);

    it("never replays a cell whose kernel died: the session starts empty and says so", async () => {
      const r = rig();
      const e = envelope();
      const died = await r.run(L.language, L.appendThenExit, { env: e, sessionId: "s" });
      expect(died.state, JSON.stringify(died)).toBe("died");
      expect(died.stateLost).toBe(true);
      const next = await r.run(L.language, L.readCounter, { env: e, sessionId: "s" });
      expect(next.state, JSON.stringify(next)).toBe("completed");
      expect(next.stdout.trim(), JSON.stringify(next)).toBe("1");
      expect(next.stateLost, JSON.stringify(next)).toBe(true);
      expect(next.warnings.join(" ")).toMatch(/earlier kernel/);
      expect(existsSync(join(r.work, "counter.txt"))).toBe(true);
      expect(readFileSync(join(r.work, "counter.txt"), "utf8")).toBe("x");
    }, T);
  });
}
