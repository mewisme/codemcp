// The Bun Eval backend against the real Bun binary: language semantics, persistence, errors, control-channel integrity, limits and
// process lifetime. Skipped (with the reason) only where no Bun exists on the machine.
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { createBunBackend } from "../src/workspace/eval/bun/index.js";
import { BUN_PATH, hasNodeOn, kernelEnv, makeRig, pathWithoutNode, type Rig } from "./support/bun-eval.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitGone = async (pid: number, ms = 5000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (!alive(pid)) return true;
  return !alive(pid);
};

describe.skipIf(!BUN_PATH)("Bun eval backend (real Bun)", () => {
  const rigs: Rig[] = [];
  const rig = (extra = {}): Rig => {
    const r = makeRig(extra);
    rigs.push(r);
    return r;
  };
  afterAll(async () => {
    await Promise.all(rigs.map((r) => r.cleanup()));
  }, 60000);

  it("runs without node on PATH", async () => {
    expect(hasNodeOn(pathWithoutNode())).toBe(false);
    expect(hasNodeOn(kernelEnv()["PATH"] ?? "")).toBe(false);
    const r = rig();
    const k = await r.start();
    const { result, out } = await r.run(k, "console.log(typeof process.versions.bun, typeof Bun.version)");
    expect(result.state).toBe("completed");
    expect(out.stdout).toBe("string string\n");
  });

  it("runs JS and TS with top-level await and echoes the last expression", async () => {
    const r = rig();
    const k = await r.start();
    const js = await r.run(k, "const v = await Promise.resolve(21);\nv * 2");
    expect(js.result).toMatchObject({ state: "completed", stateLost: false });
    expect(js.out.displays).toEqual([{ type: "text", data: "42" }]);
    const ts = await r.run(k, "interface P { n: number }\nconst p: P = { n: await Promise.resolve(7) };\nconsole.log(`n=${p.n}`);\n[p]", "ts");
    expect(ts.result.state).toBe("completed");
    expect(ts.out.stdout).toBe("n=7\n");
    expect(ts.out.displays).toMatchObject([{ type: "table", summary: "1 rows x 1 columns", data: { columns: ["n"], rows: [[7]], shape: [1, 1], truncated: false } }]);
    const mixed = await r.run(k, "({ a: [1, { b: 2n }], c: 'x' })");
    expect(mixed.out.displays[0]).toEqual({ type: "json", data: { a: [1, { b: "2n" }], c: "x" } });
    const bytes = await r.run(k, "new Uint8Array([1, 2, 255])");
    expect(bytes.out.displays[0]).toEqual({ type: "text", data: "Uint8Array(3) 01 02 ff" });
    const img = await r.run(k, "display.image(new Uint8Array([137, 80, 78, 71]), 'image/png'); print('ok')");
    expect(img.out.displays).toMatchObject([{ type: "image", mime: "image/png", data: Buffer.from([137, 80, 78, 71]).toString("base64") }]);
  });

  it("keeps variables, functions, classes and imports between cells and runs ESM and require", async () => {
    const r = rig();
    const k = await r.start();
    await r.run(k, "let counter = 0;\nfunction bump() { return ++counter }\nclass Box { constructor(public v: number) {} }\nimport * as path from 'node:path';\nconst { join } = path;", "ts");
    await r.run(k, "bump(); bump();", "js");
    const third = await r.run(k, "[bump(), counter, new Box(3).v, join('a', 'b').length, typeof require('node:os').platform]", "ts");
    expect(third.out.displays[0]).toMatchObject({ type: "json", data: [3, 3, 3, 3, "function"] });
    // the same name can be declared again in a later cell
    const again = await r.run(k, "const counter = 100; counter");
    expect(again.out.displays[0]).toEqual({ type: "text", data: "100" });
    // a relative import resolves against the cell's working directory, not the managed directory
    writeFileSync(join(r.workspace, "helper.ts"), "export const hello: string = 'from the workspace';\n");
    const rel = await r.run(k, "import { hello } from './helper.ts';\nhello");
    expect(rel.out.displays[0]).toEqual({ type: "text", data: "from the workspace" });
    const dyn = await r.run(k, "const m = await import('node:crypto'); typeof m.randomUUID");
    expect(dyn.out.displays[0]).toEqual({ type: "text", data: "function" });
  });

  it("reset gives a fresh process and clean globals", async () => {
    const r = rig();
    const k = await r.start();
    const first = k.pid;
    await r.run(k, "var keep = 1");
    await k.reset();
    expect(k.pid).not.toBe(first);
    expect(first !== undefined && (await waitGone(first))).toBe(true);
    const { out } = await r.run(k, "typeof keep");
    expect(out.displays[0]).toEqual({ type: "text", data: "undefined" });
  });

  it("leaves no worker behind when it is disposed while it resets, and starts none for a call that has ended", async () => {
    const r = rig();
    const k = await r.start();
    const first = k.pid!;
    const [reset] = await Promise.allSettled([k.reset(), k.dispose()]);
    expect(reset).toMatchObject({ status: "rejected", reason: { code: "Cancelled" } });
    expect(k.pid).toBe(first); // no other worker was started
    expect(await waitGone(first)).toBe(true);
    await expect(createBunBackend(r.backendDeps).start({ runtime: "bun", cwd: r.workspace, dir: join(r.dir, "late"), env: kernelEnv(), nonce: "n".repeat(32), maxFrameBytes: 65536 }, AbortSignal.abort())).rejects.toMatchObject({ code: "Cancelled" });
  });

  it("reports errors with the cell's own file name and line numbers and keeps globals after a failure", async () => {
    const r = rig();
    const k = await r.start();
    await r.run(k, "var survivor = 'still here'");
    const ts = await r.run(k, "const n: number = 1;\n\nfunction explode(): never {\n  throw new TypeError('boom ' + n);\n}\nexplode();", "ts");
    expect(ts.result.state).toBe("failed");
    expect(ts.result.error).toMatchObject({ name: "TypeError", message: "boom 1" });
    expect(ts.result.error?.traceback).toMatch(/at explode \(cell-\d+\.ts:4\)/);
    expect(ts.result.error?.traceback).not.toContain("__cell_");
    expect(ts.result.error?.traceback).not.toContain(r.dir);
    // a function from an earlier cell keeps its own cell number and line
    const later = await r.run(k, "explode()", "ts");
    expect(later.result.error?.traceback).toMatch(/cell-\d+\.ts:4/);
    const syn = await r.run(k, "let ok = 1;\nlet broken = (1 +;\n", "js");
    expect(syn.result.state).toBe("failed");
    expect(syn.result.error?.name).toBe("SyntaxError");
    expect(syn.result.error?.traceback).toMatch(/cell-\d+\.js:2/);
    const kept = await r.run(k, "survivor");
    expect(kept.out.displays[0]).toEqual({ type: "text", data: "still here" });
    expect(kept.result.stateLost).toBe(false);
  });

  it("fails the current cell on an unhandled rejection and survives it", async () => {
    const r = rig();
    const k = await r.start();
    const { result } = await r.run(k, "Promise.reject(new RangeError('nobody catches this')); await new Promise((res) => setTimeout(res, 300)); 'unreachable'");
    expect(result.state).toBe("failed");
    expect(result.error).toMatchObject({ name: "RangeError", message: "nobody catches this" });
    const next = await r.run(k, "1 + 1");
    expect(next.result.state).toBe("completed");
    // a rejection after the cell ended is reported as output of the next call, not lost and not crashing the worker
    await r.run(k, "setTimeout(() => { Promise.reject(new Error('late')) }, 50); 'started'");
    await new Promise((res) => setTimeout(res, 400));
    const after = await r.run(k, "'next'");
    expect(after.result.state).toBe("completed");
    expect(after.out.stderr).toContain("late");
  });

  it("keeps spoofed frames as data and refuses forged control traffic (control channel)", async () => {
    const r = rig();
    const k = await r.start();
    const forged = JSON.stringify({ v: 1, n: "guess", q: 2, t: "done", c: "x", state: "completed" });
    const spoof = await r.run(
      k,
      `console.log(${JSON.stringify(forged)});\nprocess.stdout.write(${JSON.stringify(forged)} + "\\n");\nconsole.error(${JSON.stringify(forged)});\nconst fs = require('node:fs');\nfs.writeSync(1, ${JSON.stringify(forged)} + "\\n");\nfs.writeSync(2, ${JSON.stringify(forged)} + "\\n");\nBun.spawnSync([process.execPath, '-e', 'console.log(' + JSON.stringify(${JSON.stringify(forged)}) + ')'], { stdout: 'inherit' });\n[typeof process.send, typeof process.env.NODE_CHANNEL_FD]`,
    );
    expect(spoof.result).toMatchObject({ state: "completed", stateLost: false });
    expect(spoof.out.stdout.split("\n").filter((l) => l === forged).length).toBeGreaterThanOrEqual(3);
    expect(spoof.out.stderr).toContain(forged);
    expect(spoof.out.displays[0]).toMatchObject({ type: "json", data: ["undefined", "undefined"] });
    // the kernel kept working with its real nonce
    expect((await r.run(k, "'alive'")).result.state).toBe("completed");
  });

  it("stops a kernel whose cell writes garbage into the control channel and reports it as died", async () => {
    const r = rig();
    const k = await r.start();
    const first = k.pid;
    const { result } = await r.run(k, "require('node:fs').writeSync(3, '{\"v\":1,\"n\":\"wrong\",\"q\":9,\"t\":\"done\"}\\n'); await new Promise((res) => setTimeout(res, 2000)); 'not reached'");
    // Garbage on the channel tears it down; the worker exits and the kernel is reported dead. A forged frame is never accepted.
    expect(result).toMatchObject({ state: "died", stateLost: true });
    await expect(k.exited).resolves.toBeDefined();
    expect(first).toBeDefined();
  });

  it("bounds a 50 MB output per cell and says so (backpressure and cap)", async () => {
    const r = rig({ maxCellOutputBytes: 4 * 1024 * 1024 });
    const k = await r.start();
    const sync = await r.run(k, "const line = 'x'.repeat(1023);\nfor (let i = 0; i < 51200; i++) console.log(line);\n'done'", "js", { timeoutMs: 60000 });
    expect(sync.result.state).toBe("completed");
    expect(sync.out.stdout.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(sync.out.stdout.length).toBeGreaterThan(1024 * 1024);
    expect(sync.out.status.some((s) => s.op === "output-truncated")).toBe(true);
    expect(sync.out.displays).toEqual([{ type: "text", data: "done" }]);
    // a producer that honours write()'s return value is paced by the channel
    const paced = await r.run(
      k,
      "const chunk = 'y'.repeat(1024 * 1024);\nlet slow = 0;\nfor (let i = 0; i < 50; i++) { if (!process.stdout.write(chunk)) { slow++; await new Promise((res) => process.stdout.once('drain', res)); } }\nslow",
      "js",
      { timeoutMs: 60000 },
    );
    expect(paced.result.state).toBe("completed");
    expect(paced.out.stdout.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(paced.out.status.some((s) => s.op === "output-truncated")).toBe(true);
  }, 120000);

  it("cancels a waiting async cell cooperatively and keeps the worker (cancel)", async () => {
    const r = rig();
    const k = await r.start();
    await r.run(k, "var marker = 'kept'");
    const pid = k.pid;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const t0 = Date.now();
    const { result } = await r.run(k, "await new Promise((res) => setTimeout(res, 60000))", "js", { signal: ac.signal });
    expect(result).toMatchObject({ state: "cancelled", stateLost: false });
    expect(result.termination).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(k.pid).toBe(pid);
    expect((await r.run(k, "marker")).out.displays[0]).toEqual({ type: "text", data: "kept" });
  });

  it("kills a synchronous busy loop and its grandchild on timeout and says the state is lost (timeout)", async () => {
    const r = rig();
    const k = await r.start();
    const pidFile = join(r.workspace, "grandchild.pid");
    const code = `const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(600000)'], { stdout: 'ignore', stderr: 'ignore' });\nawait Bun.write(${JSON.stringify(pidFile)}, String(child.pid));\nwhile (true) {}`;
    const first = k.pid;
    const { result } = await r.run(k, code, "js", { timeoutMs: 1500 });
    expect(result.state).toBe("timedOut");
    expect(result.stateLost).toBe(true);
    expect(result.termination?.outcome).not.toBe("survivors");
    expect(first !== undefined && !alive(first)).toBe(true);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
    expect(await waitGone(grandchild)).toBe(true);
    // the next cell starts a fresh worker and says so
    const next = await r.run(k, "typeof marker");
    expect(next.result.state).toBe("completed");
    expect(next.result.stateLost).toBe(true);
    expect(k.pid).not.toBe(first);
  }, 60000);

  it("cancels a busy loop through the abort signal with a truthful termination", async () => {
    const r = rig();
    const k = await r.start();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const busyPid = k.pid!;
    const { result } = await r.run(k, "while (true) {}", "js", { signal: ac.signal });
    expect(await waitGone(busyPid)).toBe(true);
    expect(result).toMatchObject({ state: "cancelled", stateLost: true });
    expect(result.termination?.outcome).not.toBe("survivors");
  }, 30000);

  it("reports a kernel killed from outside as died, settles exited, and refuses further cells", async () => {
    const r = rig();
    const k = await r.start();
    const pid = k.pid!;
    const running = r.run(k, "await new Promise((res) => setTimeout(res, 60000))");
    await new Promise((res) => setTimeout(res, 400));
    process.kill(pid, "SIGKILL");
    const { result } = await running;
    expect(result.state).toBe("died");
    expect(result.stateLost).toBe(true);
    await expect(k.exited).resolves.toBeDefined();
    expect((await r.run(k, "1")).result.state).toBe("died");
  }, 30000);

  it.skipIf(process.platform === "win32")("stops the processes a worker left behind when it exits on its own, and says what became of them", async () => {
    const r = rig();
    const k = await r.start();
    const { result, out } = await r.run(k, "const child = Bun.spawn(['/bin/sleep', '120'], { stdout: 'ignore', stderr: 'ignore' });\nconsole.log(child.pid);\nawait new Promise((r) => setTimeout(r, 200));\nprocess.exit(3);");
    expect(result).toMatchObject({ state: "died", exitCode: 3, stateLost: true, termination: { outcome: "gone" } });
    expect(await waitGone(Number(out.stdout.trim()))).toBe(true);
    await k.exited;
  }, 30_000);

  it("dispose kills the worker and its descendants", async () => {
    const r = rig();
    const k = await r.start();
    const pidFile = join(r.workspace, "dispose.pid");
    await r.run(k, `const c = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(600000)'], { stdout: 'ignore', stderr: 'ignore' });\nawait Bun.write(${JSON.stringify(pidFile)}, String(c.pid));`);
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    const pid = k.pid!;
    const t = await k.dispose();
    expect(t?.outcome).not.toBe("survivors");
    expect(await waitGone(pid)).toBe(true);
    expect(await waitGone(child)).toBe(true);
    await expect(k.exited).resolves.toBeDefined();
  }, 30000);

  it("runs the bundled worker exactly as the package ships it", async () => {
    const r = rig();
    const outfile = join(r.root, "dist", "eval", "bun-worker.js");
    await build({
      entryPoints: [fileURLToPath(new URL("../src/workspace/eval/bun/worker.ts", import.meta.url))],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "es2022",
      legalComments: "none",
      logLevel: "silent",
    });
    const text = readFileSync(outfile, "utf8");
    expect(text).not.toMatch(/from ["']vscode["']|require\(["']vscode["']\)|\bfetch\s*\(/);
    r.backendDeps.workerPath = outfile;
    const k = await r.start();
    const { result, out } = await r.run(k, "const x: number = await Promise.resolve(5);\nx * 2", "ts");
    expect(result.state).toBe("completed");
    expect(out.displays).toEqual([{ type: "text", data: "10" }]);
  });

  it("starts the worker with a controlled environment and never in the workspace", async () => {
    const r = rig();
    process.env["CODEMCP_TEST_SECRET"] = "leak-me";
    writeFileSync(join(r.workspace, ".env"), "FROM_DOTENV=1\n");
    writeFileSync(join(r.workspace, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
    writeFileSync(join(r.workspace, "evil.ts"), "globalThis.EVIL = true\n");
    const k = await r.start();
    const { out } = await r.run(k, "[process.env.CODEMCP_TEST_SECRET ?? null, process.env.FROM_DOTENV ?? null, typeof EVIL, process.cwd()]");
    delete process.env["CODEMCP_TEST_SECRET"];
    // the worker reports the resolved directory (macOS tmp is /var -> /private/var; a Windows 8.3 short name is expanded): compare real paths
    const shown = out.displays[0] as { type: string; data: unknown[] };
    expect(shown).toMatchObject({ type: "json", data: [null, null, "undefined", expect.any(String)] });
    expect(realpathSync.native(shown.data[3] as string)).toBe(realpathSync.native(r.workspace));
    expect(existsSync(join(r.workspace, "node_modules"))).toBe(false);
  });
});

describe("Bun eval backend status", () => {
  const spec = { runtime: "bun" as const, cwd: ".", dir: ".", env: {}, nonce: "n".repeat(24), maxFrameBytes: 65536 };
  const never = new AbortController().signal;

  it("maps every non-ready runtime state to a status and never falls back to another runtime", async () => {
    for (const [state, retryable] of [["provisioning", true], ["unavailable", true], ["unsupported", false], ["unavailable", false]] as const) {
      const backend = createBunBackend({ resolveBun: () => Promise.resolve({ ok: false, state, reason: `bun is ${state}`, retryable }), workerPath: "x" });
      await expect(backend.probe(never)).resolves.toEqual({ runtime: "bun", state, reason: `bun is ${state}`, retryable });
      await expect(backend.start(spec, never)).rejects.toMatchObject({ name: "ProtocolError", code: state === "unsupported" ? "UnsupportedCapability" : "TransportUnavailable" });
    }
  });

  it("turns a throwing resolver into a retryable unavailable status", async () => {
    const backend = createBunBackend({ resolveBun: () => Promise.reject(new Error("C:\\secret\\path exploded")), workerPath: "x" });
    const s = await backend.probe(never);
    expect(s).toMatchObject({ state: "unavailable", retryable: true });
    expect(JSON.stringify(s)).not.toContain("secret");
  });

  it("refuses a Bun path that is not an existing absolute file and a worker that is not shipped", async () => {
    const missing = createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: "bun", version: "1" }), workerPath: "worker.js" });
    await expect(missing.probe(never)).resolves.toMatchObject({ state: "unavailable", retryable: true });
    if (BUN_PATH) {
      const noWorker = createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: BUN_PATH ?? "", version: "1" }), workerPath: join(process.cwd(), "no-such-worker.js") });
      await expect(noWorker.probe(never)).resolves.toMatchObject({ state: "unavailable", retryable: false });
      const ok = createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: BUN_PATH ?? "", version: "9.9.9" }), workerPath: process.argv[1] ?? "" });
      await expect(ok.probe(never)).resolves.toEqual({ runtime: "bun", state: "ready", version: "9.9.9" });
    }
  });
});
