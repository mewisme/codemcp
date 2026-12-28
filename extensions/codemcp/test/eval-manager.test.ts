// The Eval manager on a labelled backend double (test/support/eval-fake.ts): sessions, owners, queues, limits, stopping, lifecycle,
// operations and output. The manager, registry, output pipeline and operations code are the real ones.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";
import type { BridgeCall, ToolBridge } from "../src/workspace/eval/bridge.js";
import { EvalManager, type EvalCall, type EvalLimits, type EvalOutput } from "../src/workspace/eval/manager.js";
import { parseEvalArgs, parseSelector } from "../src/workspace/eval/sessions.js";
import { cell, FakeBackend, type Op } from "./support/eval-fake.js";

let base: string;
let n = 0;
let py: FakeBackend;
let js: FakeBackend;
let artifacts: ArtifactStore;
let managers: EvalManager[] = [];
let clock = 1_000_000;
const SECRET = "s3cr3t-value-123456";

const env = (over: Partial<ExecutionEnvelope> = {}): ExecutionEnvelope => ({ requestId: "r", operationId: `op-${++n}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "execute", category: "execute", args: {}, deadlineUnixMs: Date.now() + 60_000, ...over });

function manager(limits: Partial<EvalLimits> = {}, baseEnv: NodeJS.ProcessEnv = { PATH: "/bin", MY_API_TOKEN: SECRET }): EvalManager {
  const m = new EvalManager({ backends: { python: py, bun: js }, storageDir: base, baseEnv, now: () => clock, limits: { graceMs: 120, ...limits } });
  managers.push(m);
  return m;
}

interface RunOpts {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  store?: ArtifactStore | undefined;
  cwd?: string;
}

function run(m: EvalManager, e: ExecutionEnvelope, args: Record<string, unknown>, o: RunOpts = {}): Promise<EvalOutput> {
  const call: EvalCall = { env: e, args: parseEvalArgs(args), cwd: o.cwd ?? base, rootUri: o.cwd ?? base, signal: o.signal ?? new AbortController().signal, isCurrent: o.isCurrent ?? (() => true), artifacts: "store" in o ? o.store : artifacts };
  return m.run(call);
}

const py1 = (m: EvalManager, e: ExecutionEnvelope, ...ops: Op[]) => run(m, e, { language: "py", code: cell(...ops) });
const js1 = (m: EvalManager, e: ExecutionEnvelope, ...ops: Op[]) => run(m, e, { language: "js", code: cell(...ops) });
const sel = (language: "py" | "js", sessionId = "default", root = 0) => {
  const s = parseSelector({ language, sessionId, root }, true);
  return { ...s, runtime: s.runtime!, rootUri: base };
};
/** Polls for a condition (never a guessed delay). */
async function until(p: () => boolean, what = "the condition"): Promise<void> {
  for (let i = 0; i < 1000 && !p(); i++) await new Promise<void>((r) => setImmediate(r));
  for (let i = 0; i < 400 && !p(); i++) await new Promise<void>((r) => setTimeout(r, 10));
  expect(p(), what).toBe(true);
}
/** Waits until `count` cells are running. */
const busy = (m: EvalManager, count = 1): Promise<void> => until(() => m.resources(1).filter((r) => r.kind === "eval_cell" && r.state === "running").length >= count, "a cell to be running");
/** Waits until `count` cells wait behind the running one of the session. */
const queued = (m: EvalManager, e: ExecutionEnvelope, count: number): Promise<void> => until(() => (m.sessions(e)[0]?.queued ?? 0) >= count, "cells to be queued");
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cm-eval-"));
  py = new FakeBackend("python");
  js = new FakeBackend("bun");
  artifacts = new ArtifactStore(join(base, "artifacts"));
});

afterEach(async () => {
  for (const m of managers) await m.dispose();
  managers = [];
  artifacts.dispose();
  rmSync(base, { recursive: true, force: true });
});

describe("output", () => {
  it("keeps stdout, stderr and displays in arrival order and records the interleaving", async () => {
    const m = manager();
    const r = await py1(m, env(), { out: "a\n" }, { err: "b\n" }, { display: { type: "text", data: "T" } }, { out: "c\n" });
    expect(r).toMatchObject({ state: "completed", stdout: "a\nc\n", stderr: "b\n", runtime: "python", sessionId: "default", stateLost: false });
    expect(r.displays).toEqual([{ type: "text", data: "T", seq: 0 }]);
    expect(r.chunks).toEqual([{ stream: "stdout", chars: 2 }, { stream: "stderr", chars: 2 }, { display: 0 }, { stream: "stdout", chars: 2 }]);
    expect(r.artifactId).toBeUndefined();
    expect(r.kernelId).toMatch(/^ek-[0-9a-f]{16}$/);
  });

  it("spills long output to a private artifact with the complete ordered transcript and returns a bounded, honestly marked result", async () => {
    const m = manager();
    const e = env();
    const line = "0123456789\n";
    const r = await py1(m, e, { out: "start\n" }, { repeat: [line, 30_000] }, { err: "E\n" }, { out: "end\n" });
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdout.length).toBeLessThan(40_000);
    expect(r.stdout).toContain("start\n");
    expect(r.stdout.endsWith("end\n")).toBe(true);
    expect(r.stdout).toMatch(/\d+ characters omitted; complete output: artifact art-/);
    expect(r.stdoutChars).toBe("start\n".length + line.length * 30_000 + "end\n".length);
    expect(r.stderr).toBe("E\n");
    expect(r.artifactId).toBeDefined();
    let text = "";
    for (let offset = 0; ; ) {
      const p = await artifacts.read(e, r.artifactId!, offset, 65_536);
      text += p.text;
      offset = p.nextOffset;
      if (p.eof) break;
    }
    expect(text.startsWith("start\n0123456789\n")).toBe(true);
    expect(text.split(line).length - 1).toBe(30_000);
    expect(text.indexOf("--- stderr ---\nE\n")).toBeGreaterThan(text.lastIndexOf("0123456789"));
    expect(text.endsWith("--- stdout ---\nend\n")).toBe(true);
    await expect(artifacts.read(env({ callerId: "bob" }), r.artifactId!, 0, 10)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(artifacts.read(env({ activationGeneration: 2 }), r.artifactId!, 0, 10)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("holds bounded memory and says so when even the stored copy had to be cut", async () => {
    const m = manager();
    const small = new ArtifactStore(join(base, "small"), { maxArtifactBytes: 100_000 });
    const r = await run(m, env(), { language: "py", code: cell({ repeat: ["x".repeat(999) + "\n", 2000] }) }, { store: small });
    expect(r.stdout.length).toBeLessThan(40_000);
    expect(r.artifact).toMatchObject({ capped: true, state: "ready" });
    expect(r.warnings.join(" ")).toMatch(/stored copy of the output was cut/);
    small.dispose();
  });

  it("is honest when there is no artifact store: truncated, and it says nothing is kept", async () => {
    const m = manager();
    const r = await run(m, env(), { language: "py", code: cell({ repeat: ["y".repeat(999) + "\n", 200] }) }, { store: undefined });
    expect(r.stdoutTruncated).toBe(true);
    expect(r.artifactId).toBeUndefined();
    expect(r.warnings.join(" ")).toMatch(/no artifact store/);
  });

  it("masks secrets in stdout, stderr, errors and displays, also when split across chunks, and in the stored copy", async () => {
    const m = manager();
    const e = env();
    const r = await py1(m, e, { out: `token ${SECRET}\n` }, { out: "split s3cr3t-val" }, { out: "ue-123456 end\n" }, { err: `err ${SECRET}\n` }, { display: { type: "json", data: { k: `v ${SECRET}` } } }, { repeat: ["z".repeat(999) + "\n", 100] }, { fail: `bad ${SECRET}` });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(r.stdout).toContain("token ***");
    expect(r.stdout).toContain("split ***");
    expect(r.error?.message).toBe("bad ***");
    const p = await artifacts.read(e, r.artifactId!, 0, 65_536);
    expect(p.text).not.toContain(SECRET);
    expect(p.text).toContain("token ***");
  });

  it("bounds displays: oversized text is cut and flagged, invalid and huge images are left out, at most 50 displays", async () => {
    const m = manager();
    const r = await py1(
      m,
      env(),
      { bulk: { type: "markdown", ch: "m", count: 20_000 } },
      { display: { type: "image", mime: "text/html", data: "PGgxPg==" } },
      { bulk: { type: "image", mime: "image/png", ch: "A", count: 300_000 } },
      { display: { type: "image", mime: "image/png", data: "iVBORw0KGgo=" } },
      { display: { type: "table", data: { columns: ["a"], rows: [[1]] } } },
      ...Array.from({ length: 60 }, (_, i): Op => ({ display: { type: "text", data: `d${i}` } })),
    );
    expect(r.displays[0]).toMatchObject({ type: "markdown", truncated: true, bytes: 20_000 });
    expect((r.displays[0]!.data as string).length).toBe(16 * 1024);
    expect(r.displays.find((d) => d.mime === "text/html")).toBeUndefined();
    // An image over the inline limit is kept as an artifact when it fits the store.
    expect(r.displays.find((d) => d.type === "artifact")).toMatchObject({ mime: "image/png", bytes: 225_000 });
    expect(r.displays.find((d) => d.mime === "image/png" && d.data === "iVBORw0KGgo=")).toBeDefined();
    expect(r.displays.find((d) => d.type === "table")?.data).toMatchObject({ columns: ["a"], rows: [[1]] });
    expect(r.displays.length).toBeLessThanOrEqual(50);
    expect(r.warnings.join("\n")).toMatch(/not a base64/);
    expect(r.warnings.join("\n")).toMatch(/left out/);
  });

  it("never puts the nonce, a control channel or a private path in a result", async () => {
    const m = manager();
    // The workspace directory the caller chose is the caller's own and may be echoed; the storage and kernel directories under `base` are private.
    const r = await run(m, env(), { language: "py", code: cell({ spec: true }) }, { cwd: join(dirname(base), "cm-workspace-elsewhere") });
    const spec = JSON.parse(r.stdout.trim()) as { nl: number };
    expect(spec.nl).toBe(32);
    const text = JSON.stringify(r);
    // Checked in the raw, the JSON-escaped and the twice-escaped spelling (the stdout is itself JSON inside the result JSON).
    const once = JSON.stringify(base).slice(1, -1);
    for (const spelling of [base, once, JSON.stringify(once).slice(1, -1)]) expect(text).not.toContain(spelling);
    expect(text).not.toMatch(/nonce|fd3|control/i);
  });
});

describe("owners and sessions", () => {
  it("another principal never reaches a kernel: same session id, separate globals, no listing, no interrupt, no reset", async () => {
    const m = manager();
    const alice = env();
    const bob = env({ callerId: "bob" });
    await py1(m, alice, { set: ["x", 1] });
    expect((await py1(m, bob, { get: "x" })).stdout).toBe("x=null\n");
    expect((await py1(m, alice, { get: "x" })).stdout).toBe("x=1\n");
    expect(py.kernels.length).toBe(2);
    expect(m.sessions(alice).length).toBe(1);
    expect(m.sessions(alice)[0]!.kernelId).not.toBe(m.sessions(bob)[0]!.kernelId);
    const carol = env({ callerId: "carol" });
    expect(m.sessions(carol)).toEqual([]);
    expect(m.session(carol, sel("py"))).toBeUndefined();
    expect(await m.interrupt(carol, sel("py"))).toMatchObject({ found: false });
    expect(await m.reset(carol, sel("py"))).toMatchObject({ found: false });
    expect((await py1(m, alice, { get: "x" })).stdout).toBe("x=1\n");
    expect(py.kernels.every((k) => !k.disposed)).toBe(true);
  });

  it("subagent attempts, activations and roots are separate owners; a newer attempt ends the older one's kernels", async () => {
    const m = manager();
    const a1 = env({ agentId: "ag", attemptGeneration: 1 });
    const a2 = env({ agentId: "ag", attemptGeneration: 2 });
    await py1(m, a1, { set: ["x", "attempt1"] });
    const k1 = py.kernels[0]!;
    expect((await py1(m, a2, { get: "x" })).stdout).toBe("x=null\n");
    expect(k1.disposed).toBe(true);
    await expect(py1(m, a1, { get: "x" })).rejects.toMatchObject({ code: "Conflict" });
    expect(m.sessions(a1)).toEqual([]);
    // another activation, another root
    const g2 = env({ activationGeneration: 2 });
    await py1(m, env(), { set: ["g", 1] });
    expect((await py1(m, g2, { get: "g" })).stdout).toBe("g=null\n");
    await run(m, env(), { language: "py", code: cell({ set: ["r", 1] }), root: 0 });
    const other = await run(m, env(), { language: "py", code: cell({ get: "r" }), root: 1 }, { cwd: join(base, "r1") });
    expect(other.stdout).toBe("r=null\n");
    expect(m.sessions(env()).map((s) => s.rootUri).sort()).toEqual([base, join(base, "r1")].sort());
    expect(py.kernels.at(-1)!.spec.cwd).toBe(join(base, "r1"));
  });

  it("js and ts cells of one session share the Bun kernel, py cells never do", async () => {
    const m = manager();
    await run(m, env(), { language: "js", code: cell({ set: ["a", 1] }), sessionId: "s" });
    const r = await run(m, env(), { language: "ts", code: cell({ get: "a" }), sessionId: "s" });
    expect(r.stdout).toBe("a=1\n");
    expect(r).toMatchObject({ runtime: "bun", language: "ts" });
    expect((await run(m, env(), { language: "py", code: cell({ get: "a" }), sessionId: "s" })).stdout).toBe("a=null\n");
    expect(js.kernels.length).toBe(1);
  });

  it("a throw-away kernel is stopped with its cell, shares nothing and is not listed afterwards", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const r = await run(m, e, { language: "py", code: cell({ get: "x" }), persistent: false });
    expect(r.stdout).toBe("x=null\n");
    expect(r.sessionId).toBe("throwaway");
    expect(py.kernels.filter((k) => k.disposed).length).toBe(1);
    expect(m.sessions(e).map((s) => s.sessionId)).toEqual(["default"]);
  });
});

describe("queues and limits", () => {
  it("runs the cells of one session one at a time, in submission order", async () => {
    const m = manager();
    const e = env();
    const rs = await Promise.all([1, 2, 3].map((i) => py1(m, e, { sleep: 40 }, { out: `c${i}\n` })));
    expect(rs.map((r) => r.stdout)).toEqual(["c1\n", "c2\n", "c3\n"]);
    expect(py.maxRunning).toBe(1);
    const starts = py.log.filter((l) => l.startsWith("start")).length;
    expect(py.log.map((l) => l.split(" ")[0])).toEqual(Array.from({ length: starts }, () => ["start", "end"]).flat());
  });

  it("runs different sessions at the same time up to the cap, and the rest wait their turn", async () => {
    const m = manager({ maxConcurrentRuns: 2 });
    const e = env();
    const rs = await Promise.all([1, 2, 3, 4].map((i) => run(m, e, { language: "py", code: cell({ sleep: 80 }, { out: `s${i}` }), sessionId: `s${i}` })));
    expect(rs.every((r) => r.state === "completed")).toBe(true);
    expect(py.maxRunning).toBe(2);
    const wide = manager({ maxConcurrentRuns: 4 });
    py.maxRunning = 0;
    await Promise.all([1, 2, 3].map((i) => run(wide, env({ callerId: `u${i}` }), { language: "py", code: cell({ sleep: 80 }) })));
    expect(py.maxRunning).toBe(3);
  });

  it("refuses a cell when too many already wait for the session", async () => {
    const m = manager({ maxQueuedPerKernel: 2 });
    const e = env();
    const first = py1(m, e, { hang: true });
    await busy(m);
    const q = [py1(m, e, { out: "q1" }), py1(m, e, { out: "q2" })];
    await queued(m, e, 2);
    await expect(py1(m, e, { out: "q3" })).rejects.toMatchObject({ code: "RateLimited" });
    await m.interrupt(e, sel("py"));
    expect((await first).state).toBe("cancelled");
    expect((await Promise.all(q)).map((r) => r.stdout)).toEqual(["q1", "q2"]);
  });

  it("caps kernels per caller: the least recently used idle one is stopped and its session is told, busy kernels are never evicted", async () => {
    const m = manager({ maxKernelsPerOwner: 2 });
    const e = env();
    await run(m, e, { language: "py", code: cell({ set: ["v", 1] }), sessionId: "a" });
    await run(m, e, { language: "py", code: cell({ set: ["v", 2] }), sessionId: "b" });
    await run(m, e, { language: "py", code: cell({ set: ["v", 3] }), sessionId: "c" });
    expect(py.kernels[0]!.disposed).toBe(true);
    expect(m.sessions(e).map((s) => s.sessionId).sort()).toEqual(["b", "c"]);
    const back = await run(m, e, { language: "py", code: cell({ get: "v" }), sessionId: "a" });
    expect(back).toMatchObject({ stdout: "v=null\n", stateLost: true });
    expect(back.warnings.join(" ")).toMatch(/earlier kernel of this session ended \(its kernel was stopped to make room/);
    // every kernel busy: nothing can be evicted
    const tight = manager({ maxKernelsPerOwner: 1 });
    const h = py1(tight, env({ callerId: "z" }), { hang: true });
    await busy(tight);
    await expect(run(tight, env({ callerId: "z" }), { language: "py", code: cell({ out: "x" }), sessionId: "other" })).rejects.toMatchObject({ code: "RateLimited" });
    await tight.interrupt(env({ callerId: "z" }), sel("py"));
    await h;
  });

  it("caps kernels in total and never takes another caller's busy kernel", async () => {
    const m = manager({ maxKernelsTotal: 2 });
    const a = env({ callerId: "a" });
    const b = env({ callerId: "b" });
    const hang = py1(m, a, { hang: true });
    const hang2 = py1(m, b, { hang: true });
    await busy(m, 2);
    await expect(py1(m, env({ callerId: "c" }), { out: "x" })).rejects.toMatchObject({ code: "RateLimited" });
    await m.interrupt(a, sel("py"));
    await m.interrupt(b, sel("py"));
    await Promise.all([hang, hang2]);
    expect((await py1(m, env({ callerId: "c" }), { out: "x" })).state).toBe("completed");
  });

  it("starts a kernel once for concurrent first cells and never twice", async () => {
    py.startDelayMs = 50;
    const m = manager();
    const e = env();
    const rs = await Promise.all([1, 2, 3].map((i) => py1(m, e, { out: `${i}` })));
    expect(rs.map((r) => r.stdout)).toEqual(["1", "2", "3"]);
    expect(py.starts).toBe(1);
  });
});

describe("reset and dead kernels", () => {
  it("resets only the selected runtime and session", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["a", 1] });
    await js1(m, e, { set: ["a", 2] });
    await run(m, e, { language: "py", code: cell({ set: ["a", 9] }), sessionId: "other" });
    expect(await m.reset(e, sel("py"))).toMatchObject({ found: true, stopped: false });
    expect((await py1(m, e, { get: "a" })).stdout).toBe("a=null\n");
    expect((await js1(m, e, { get: "a" })).stdout).toBe("a=2\n");
    expect((await run(m, e, { language: "py", code: cell({ get: "a" }), sessionId: "other" })).stdout).toBe("a=9\n");
    expect(await m.reset(e, sel("py", "nothing"))).toMatchObject({ found: false });
  });

  it("reset:true clears globals before the cell, and not on a fresh kernel", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const r = await run(m, e, { language: "py", code: cell({ get: "x" }), reset: true });
    expect(r.stdout).toBe("x=null\n");
    expect(py.kernels[0]!.resets).toBe(1);
    await run(m, env({ callerId: "fresh" }), { language: "py", code: cell({ out: "1" }), reset: true });
    expect(py.kernels[1]!.resets).toBe(0);
  });

  it("a call that is cancelled while reset:true restarts the kernel never runs its cell", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["a", 1] });
    const k = py.live[0]!;
    let finish: (() => void) | undefined;
    k.reset = () => new Promise<void>((r) => (finish = r));
    const ac = new AbortController();
    const second = run(m, e, { language: "py", code: cell({ out: "ran\n" }), reset: true }, { signal: ac.signal });
    await until(() => finish !== undefined, "the reset to be under way");
    ac.abort();
    finish!();
    await expect(second).rejects.toMatchObject({ code: "Cancelled" });
    expect(k.executed).toHaveLength(1);
  });

  it("a reset stops the running cell and drops the cells that waited, then the session starts empty", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const running = py1(m, e, { hang: true });
    await busy(m);
    const waiting = py1(m, e, { out: "never" });
    await queued(m, e, 1);
    const settled = waiting.then(() => "ran", (err: { code: string }) => err.code);
    const r = await m.reset(e, sel("py"));
    expect(r).toMatchObject({ found: true, stopped: true, outcome: "ended" });
    expect((await running).state).toBe("cancelled");
    expect(await settled).toBe("Cancelled");
    expect(py.kernels[0]!.executed.some((c) => c.includes("never"))).toBe(false);
    expect((await py1(m, e, { get: "x" })).stdout).toBe("x=null\n");
  });

  it("reports a crash as died with the state lost, never runs the cell again, and starts a fresh kernel for the next one", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const crashing = py1(m, e, { out: "before\n" }, { crash: true });
    const behind = py1(m, e, { out: "behind" });
    const behindSettled = behind.then(() => "ran", (err: { code: string }) => err.code);
    const r = await crashing;
    expect(r).toMatchObject({ state: "died", stateLost: true, stdout: "before\n" });
    expect(r.warnings.join(" ")).toMatch(/NOT run again/);
    expect(await behindSettled).toBe("Conflict");
    const crashed = py.kernels[0]!;
    expect(crashed.executed.filter((c) => c.includes("crash")).length).toBe(1);
    expect(crashed.disposed).toBe(true);
    expect(m.sessions(e)).toEqual([]);
    const next = await py1(m, e, { get: "x" });
    expect(next).toMatchObject({ state: "completed", stdout: "x=null\n", stateLost: true });
    expect(next.warnings.join(" ")).toMatch(/earlier kernel of this session ended \(its kernel process ended during a cell/);
    expect(py.kernels.length).toBe(2);
    expect(py.kernels.flatMap((k) => k.executed).filter((c) => c.includes("crash")).length).toBe(1);
    expect(py.kernels.flatMap((k) => k.executed).some((c) => c.includes("behind"))).toBe(false);
    expect((await py1(m, e, { out: "again" })).stateLost).toBe(false);
  });

  it("removes a kernel that died during a cell even when its backend already swept the tree and reported the termination", async () => {
    const m = manager();
    const e = env();
    const died = await py1(m, e, { out: "before\n" }, { crashSwept: true });
    expect(died).toMatchObject({ state: "died", stateLost: true, termination: { outcome: "gone" } });
    expect(m.sessions(e)).toEqual([]);
    const next = await py1(m, e, { get: "x" });
    expect(next, JSON.stringify(next)).toMatchObject({ state: "completed", stateLost: true });
    expect(py.kernels.length).toBe(2);
    expect(py.kernels[0]!.disposed).toBe(true);
  });

  it("a kernel killed from outside while idle is dropped and the next cell says so", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    py.kernels[0]!.killExternally();
    await until(() => m.sessions(e).length === 0, "the kernel to be dropped");
    expect(m.sessions(e)).toEqual([]);
    const r = await py1(m, e, { get: "x" });
    expect(r).toMatchObject({ stdout: "x=null\n", stateLost: true });
    expect(r.warnings.join(" ")).toMatch(/process ended while idle/);
  });

  it("a kernel that never answers after it exited is ended with died instead of hanging the call", async () => {
    const m = manager();
    const e = env();
    const r = await py1(m, e, { out: "a" }, { exitKernel: true }, { hang: true });
    expect(r.state).toBe("died");
  });
});

describe("timeout, interrupt and kill", () => {
  it("a cooperative timeout ends only the cell: the kernel and its globals stay", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const t0 = Date.now();
    const r = await run(m, e, { language: "py", code: cell({ hang: true }), timeoutMs: 60 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r).toMatchObject({ state: "timedOut", stateLost: false });
    expect(r.warnings.join(" ")).toMatch(/interrupted; globals it set before that remain/);
    expect((await py1(m, e, { get: "x" })).stdout).toBe("x=1\n");
    expect(py.kernels.length).toBe(1);
  });

  it("a kernel that ignores the stop is killed after the grace period and the result says so truthfully", async () => {
    py.stubborn = true;
    const m = manager({ graceMs: 100 });
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const r = await run(m, e, { language: "py", code: cell({ hang: true }), timeoutMs: 50 });
    expect(r).toMatchObject({ state: "timedOut", stateLost: true, termination: { outcome: "gone", survivors: 0 } });
    expect(py.kernels[0]!.disposed).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/kernel with it/);
    py.stubborn = false;
    const next = await py1(m, e, { get: "x" });
    expect(next).toMatchObject({ stdout: "x=null\n", stateLost: true });
    expect(next.warnings.join(" ")).toMatch(/killed because a cell did not stop in time/);
  });

  it("an interrupt that works leaves the kernel alive; one that does not kills it and reports what the kill left behind", async () => {
    const m = manager({ graceMs: 100 });
    const e = env();
    const first = py1(m, e, { hang: true });
    await busy(m);
    expect(await m.interrupt(e, sel("py"))).toMatchObject({ found: true, stopped: true, outcome: "ended" });
    expect((await first).state).toBe("cancelled");
    expect(m.sessions(e).length).toBe(1);

    py.stubborn = true;
    py.termination = { outcome: "survivors", survivors: 2, method: "process-group" };
    const second = py1(m, e, { hang: true });
    await busy(m);
    const out = await m.interrupt(e, sel("py"));
    expect(out).toMatchObject({ found: true, stopped: true, outcome: "survivors", termination: { outcome: "survivors", survivors: 2 } });
    const r2 = await second;
    expect(r2).toMatchObject({ state: "cancelled", stateLost: true, termination: { outcome: "survivors", survivors: 2 } });
    expect(r2.warnings.join(" ")).toMatch(/left 2 process\(es\) running/);

    py.termination = { outcome: "unknown", survivors: 0, method: "taskkill" };
    const third = py1(m, e, { hang: true });
    await busy(m);
    expect(await m.interrupt(e, sel("py"))).toMatchObject({ outcome: "unknown" });
    expect((await third).warnings.join(" ")).toMatch(/could not be confirmed/);
    expect(await m.interrupt(e, sel("py"))).toMatchObject({ found: false });
  });

  it("an interrupt with nothing running says so, and a cancelled call that was still waiting never starts its cell", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { out: "x" });
    expect(await m.interrupt(e, sel("py"))).toMatchObject({ found: true, stopped: false });
    const blocker = py1(m, e, { hang: true });
    await busy(m);
    const ac = new AbortController();
    const waiting = run(m, e, { language: "py", code: cell({ out: "late" }) }, { signal: ac.signal });
    await queued(m, e, 1);
    ac.abort();
    await m.interrupt(e, sel("py"));
    await blocker;
    await expect(waiting).rejects.toMatchObject({ code: "Cancelled" });
    expect(py.kernels[0]!.executed.some((c) => c.includes("late"))).toBe(false);
  });

  /** The code of the error a call ended in, or `ran`. */
  const fate = (p: Promise<EvalOutput>): Promise<string> => p.then(() => "ran", (e: { code: string }) => e.code);
  const executed = (): string[] => [...py.kernels, ...js.kernels].flatMap((k) => k.executed);

  it("an interrupt while the kernel starts stops the first cell for good and leaves the kernel to the next one", async () => {
    py.startDelayMs = 300;
    const m = manager();
    const e = env();
    const first = fate(py1(m, e, { out: "never" }));
    const second = py1(m, e, { out: "second" });
    await until(() => py.starts === 1, "the start");
    expect(await m.interrupt(e, sel("py"))).toEqual({ found: true, stopped: true, outcome: "ended" });
    expect(await first).toBe("Cancelled");
    expect((await second).stdout).toBe("second");
    expect(py.starts).toBe(1);
    expect(executed().join()).not.toContain("never");
  });

  it("an interrupt or a reset of a lone starting cell leaves no kernel behind", async () => {
    py.startDelayMs = 10_000;
    const m = manager();
    const e = env();
    for (const stop of [() => m.interrupt(e, sel("py")), () => m.reset(e, sel("py"))]) {
      const starts = py.starts;
      const p = fate(py1(m, e, { out: "never" }));
      await until(() => py.starts === starts + 1, "the start");
      const t0 = Date.now();
      expect(await stop()).toMatchObject({ found: true, stopped: true, outcome: "ended" });
      expect(await p).toBe("Cancelled");
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(m.stats().kernels).toBe(0);
    }
    expect(executed()).toEqual([]);
  });

  it("a reset while the kernel starts drops every cell of the session", async () => {
    py.startDelayMs = 200;
    const m = manager();
    const e = env();
    const cells = [fate(py1(m, e, { out: "never1" })), fate(py1(m, e, { out: "never2" }))];
    await until(() => py.starts === 1, "the start");
    await m.reset(e, sel("py"));
    expect(await Promise.all(cells)).toEqual(["Cancelled", "Cancelled"]);
    expect((await py1(m, e, { out: "fresh" })).stdout).toBe("fresh");
    expect(executed()).toEqual([cell({ out: "fresh" })]);
  });

  it("an interrupt or a reset reaches a cell that waits for a run slot, without waiting for the cells that hold them", async () => {
    const m = manager({ maxConcurrentRuns: 1 });
    const e = env();
    const busyOwner = env({ callerId: "bob" });
    await py1(m, e, { set: ["x", 1] });
    const holder = js1(m, busyOwner, { hang: true });
    await busy(m);
    for (const stop of [() => m.interrupt(e, sel("py")), () => m.reset(e, sel("py"))]) {
      const p = fate(py1(m, e, { out: "never" }));
      await until(() => m.counts().waitingForSlot === 1, "the cell to wait for a slot");
      expect(await stop()).toMatchObject({ found: true, stopped: true, outcome: "ended" });
      expect(await p).toBe("Cancelled");
    }
    await m.interrupt(busyOwner, sel("js"));
    await holder;
    expect((await py1(m, e, { get: "x" })).stdout).toBe("x=null\n");
    expect(executed().join()).not.toContain("never");
  });

  it("killing the kernel ends its whole process tree, checked against the operating system", async () => {
    py.stubborn = true;
    let tree: { pid: number; grandchild: number } | undefined;
    py.onStart = async (k) => {
      tree = await k.spawnTree();
    };
    const m = manager({ graceMs: 100 });
    const e = env();
    const running = run(m, e, { language: "py", code: cell({ hang: true }) });
    await until(() => tree !== undefined, "the kernel's process tree to start");
    await busy(m);
    expect(alive(tree!.pid) && alive(tree!.grandchild)).toBe(true);
    const out = await m.interrupt(e, sel("py"));
    expect(out).toMatchObject({ outcome: "killed", termination: { outcome: "gone" } });
    const r = await running;
    expect(r).toMatchObject({ state: "cancelled", stateLost: true });
    expect(alive(tree!.pid)).toBe(false);
    expect(alive(tree!.grandchild)).toBe(false);
  }, 30_000);

  it("a call that is aborted (deadline, client cancel) stops its running cell", async () => {
    const m = manager();
    const ac = new AbortController();
    const running = run(m, env(), { language: "py", code: cell({ hang: true }) }, { signal: ac.signal });
    await busy(m);
    ac.abort();
    expect((await running).state).toBe("cancelled");
  });
});

describe("activation, lease and disposal", () => {
  it("ending the activation stops every kernel and its private directory and fails the call that was running", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    await js1(m, env({ callerId: "bob" }), { set: ["y", 1] });
    const dirs = [py.kernels[0]!.spec.dir, js.kernels[0]!.spec.dir];
    expect(dirs.every((d) => existsSync(d))).toBe(true);
    const outcome = py1(m, e, { hang: true }).catch((err: unknown) => err);
    await busy(m);
    await m.fence();
    expect(await outcome).toMatchObject({ code: "WorkspaceChanged" });
    expect([...py.kernels, ...js.kernels].every((k) => k.disposed)).toBe(true);
    expect(dirs.some((d) => existsSync(d))).toBe(false);
    expect(m.sessions(e)).toEqual([]);
    // the next activation starts clean and is told nothing about the old one
    const again = await py1(m, e, { get: "x" });
    expect(again).toMatchObject({ stdout: "x=null\n", stateLost: false, warnings: [] });
  });

  it("a call whose lease was lost during the cell gets no result, even when the cell finished", async () => {
    const m = manager();
    let current = true;
    const p = run(m, env(), { language: "py", code: cell({ sleep: 200 }, { out: "done" }) }, { isCurrent: () => current });
    await busy(m);
    current = false;
    await expect(p).rejects.toMatchObject({ code: "WorkspaceChanged", message: expect.stringContaining("may have changed files") });
  });

  it("a call started with a lost lease never touches a kernel", async () => {
    const m = manager();
    await expect(run(m, env(), { language: "py", code: cell({ out: "x" }) }, { isCurrent: () => false })).rejects.toMatchObject({ code: "WorkspaceChanged" });
    expect(py.starts).toBe(0);
  });

  it("dispose stops everything, removes the private directory and refuses later calls", async () => {
    const m = manager();
    await py1(m, env(), { out: "x" });
    const dir = py.kernels[0]!.spec.dir;
    const root = join(dir, "..");
    await m.dispose();
    expect(py.kernels[0]!.disposed).toBe(true);
    expect(existsSync(root)).toBe(false);
    await expect(py1(m, env(), { out: "x" })).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });

  it("stops kernels that nobody used for the idle time and tells the session's next cell", async () => {
    const m = manager({ idleMs: 60_000 });
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const dir = py.kernels[0]!.spec.dir;
    clock += 30_000;
    await m.sweep();
    expect(py.kernels[0]!.disposed).toBe(false);
    clock += 31_000;
    await m.sweep();
    expect(py.kernels[0]!.disposed).toBe(true);
    expect(existsSync(dir)).toBe(false);
    const r = await py1(m, e, { get: "x" });
    expect(r.stateLost).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/stopped after being idle/);
  });

  it("a failed start leaves nothing behind and reports the reason", async () => {
    py.failStart = new Error("boom: C:\\secret\\path");
    const m = manager();
    await expect(py1(m, env(), { out: "x" })).rejects.toMatchObject({ code: "Internal" });
    expect(m.stats().kernels).toBe(0);
    py.failStart = undefined;
    expect((await py1(m, env(), { out: "x" })).state).toBe("completed");
  });

  it("never removes the directory of a host that still runs, however old it is, and removes those of dead ones", async () => {
    clock = Date.now();
    const m1 = manager();
    await py1(m1, env(), { out: "x" });
    const mine = dirname(py.kernels[0]!.spec.dir);
    const root = dirname(mine);
    const dead = [join(root, `host-${spawnSync(process.execPath, ["-e", "0"]).pid}-00`), join(root, "host-0123456789abcdef")];
    for (const d of dead) mkdirSync(d);
    const old = new Date(clock - 3 * 24 * 60 * 60_000);
    for (const d of [mine, ...dead]) utimesSync(d, old, old);
    await py1(manager(), env(), { out: "x" });
    expect(dead.map((d) => existsSync(d))).toEqual([false, false]);
    expect(existsSync(py.kernels[0]!.spec.dir)).toBe(true);
  });

  it("starts kernels again after its private directory was removed from outside", async () => {
    const m = manager();
    await py1(m, env(), { out: "x" });
    rmSync(dirname(py.kernels[0]!.spec.dir), { recursive: true });
    expect((await py1(m, env({ callerId: "bob" }), { out: "again" })).stdout).toBe("again");
    expect(existsSync(py.kernels[1]!.spec.dir)).toBe(true);
  });

  it("leaves a runtime that is still being prepared to its backend and passes the reason on without paths", async () => {
    js.status = { runtime: "bun", state: "provisioning", reason: "installing", retryable: true, installable: true };
    js.failStart = new ProtocolError("TransportUnavailable", "JavaScript runtime provisioning: being installed at C:\\Users\\me\\bun.exe; try again shortly");
    const m = manager();
    const err = await js1(m, env(), { out: "x" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "UnsupportedCapability", message: "JavaScript runtime provisioning: being installed at <path> try again shortly" });
    js.failStart = undefined;
    expect((await js1(m, env(), { out: "x" })).state).toBe("completed");
  });

  it("a runtime that is not ready is refused with its reason and without starting anything", async () => {
    js.status = { runtime: "bun", state: "unavailable", reason: "the download at C:\\Users\\me\\bun.exe could not be verified", retryable: false };
    const m = manager();
    const err = await js1(m, env(), { out: "x" }).catch((e: unknown) => e as Error & { code: string });
    expect(err).toMatchObject({ code: "UnsupportedCapability" });
    expect((err as Error).message).toMatch(/unavailable: the download at <path> could not be verified/);
    expect(js.starts).toBe(0);
    const status = await m.runtimes(new AbortController().signal);
    expect(status.find((s) => s.runtime === "bun")).toMatchObject({ state: "unavailable", retryable: false });
    expect(JSON.stringify(status)).not.toContain("Users");
  });

  it("a runtime that a kernel start installs is started instead of refused", async () => {
    js.status = { runtime: "bun", state: "unavailable", reason: "not downloaded yet", retryable: true, installable: true };
    expect((await js1(manager(), env(), { out: "x" })).state).toBe("completed");
    expect(js.starts).toBe(1);
  });

  it("a runtime without a backend is unavailable, not silently another one", async () => {
    const m = new EvalManager({ backends: { python: py }, storageDir: base });
    managers.push(m);
    await expect(js1(m, env(), { out: "x" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect((await m.runtimes(new AbortController().signal)).find((s) => s.runtime === "bun")?.state).toBe("unsupported");
  });
});

describe("kernel environment and the tool bridge", () => {
  it("starts kernels with an allow-listed environment, a private directory and a per-kernel nonce", async () => {
    const baseEnv = { PATH: "/bin", HOME: "/home/x", SYSTEMROOT: "C:\\Windows", LANG: "en", CODEMCP_GATEWAY_TOKEN: "t1", CODEMCP_BRIDGE_PROOF: "p", OAUTH_CLIENT_SECRET: "o", GATEWAY_URL: "http://x", AWS_SECRET_ACCESS_KEY: "k", MY_API_TOKEN: SECRET, CLOUDFLARE_TUNNEL_TOKEN: "c", GITHUB_TOKEN: "g", RANDOM_OTHER: "1" };
    const m = manager({}, baseEnv);
    const r = await py1(m, env(), { spec: true });
    const spec = JSON.parse(r.stdout.trim()) as { env: string[]; dir: boolean };
    expect(spec.env.sort()).toEqual(["HOME", "LANG", "PATH", "SYSTEMROOT"]);
    expect(spec.dir).toBe(true);
    const k2 = await run(m, env({ callerId: "bob" }), { language: "py", code: cell({ out: "x" }) });
    expect(k2.state).toBe("completed");
    expect(py.kernels[0]!.spec.nonce).not.toBe(py.kernels[1]!.spec.nonce);
    expect(py.kernels[0]!.spec.dir).not.toBe(py.kernels[1]!.spec.dir);
    expect(py.kernels[0]!.spec.maxFrameBytes).toBeGreaterThan(0);
  });

  it("answers a tool call from a cell with a typed error until the bridge exists", async () => {
    const m = manager();
    const r = await py1(m, env(), { tool: "read_file" });
    expect(r.stdout).toBe("tool error UnsupportedCapability\n");
  });

  it("hands tool calls to the injected bridge with the call that runs the cell", async () => {
    let seen: BridgeCall | undefined;
    const answer = (): Promise<never> => Promise.reject(new Error("not used"));
    const bridge: ToolBridge = { limits: { enabled: true, maxCallsPerCell: 5, maxArgsBytes: 1000, maxArgsDepth: 8, maxResultBytes: 1000 }, revoke: () => undefined, definedTools: () => [], forCell: (c) => { seen = c; return { toolCall: () => Promise.resolve({ content: [], text: "ok", images: [] }), toolList: answer, toolRegister: answer, toolUnregister: answer }; } };
    const m = new EvalManager({ backends: { python: py }, storageDir: base, toolBridge: bridge });
    managers.push(m);
    const e = env();
    const r = await py1(m, e, { tool: "read_file" });
    expect(r.stdout).toBe("tool ok\n");
    expect(seen).toMatchObject({ env: e, kernelId: r.kernelId });
    expect(seen!.cellId).toMatch(/^evc-/);
  });
});

describe("operations", () => {
  it("lists a busy kernel and its running cell under the call that asked for them, and keeps their outcome afterwards", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { out: "idle" });
    expect(m.resources(1).filter((r) => r.state === "running")).toEqual([]);
    const running = run(m, e, { language: "py", code: cell({ hang: true }), title: "my cell" });
    await busy(m);
    const live = m.resources(1).filter((r) => r.state === "running");
    expect(live.map((r) => r.kind).sort()).toEqual(["eval_cell", "eval_kernel"]);
    const c = live.find((r) => r.kind === "eval_cell")!;
    const k = live.find((r) => r.kind === "eval_kernel")!;
    expect(c).toMatchObject({ state: "running", principal: "alice", generation: 1, parentId: e.operationId, tool: "execute", terminable: true, owner: "mcp", summary: "python cell: my cell" });
    expect(k).toMatchObject({ state: "running", parentId: expect.stringMatching(/^op-/), summary: "python kernel default" });
    expect(JSON.stringify(live)).not.toContain("hang");
    expect(m.resources(2)).toEqual([]);
    const stopped = await m.stopResource(1, "eval_cell", c.id);
    expect(stopped).toMatchObject({ state: "cancelled", confirmed: true });
    expect((await running).state).toBe("cancelled");
    const after = m.resources(1);
    expect(after.find((r) => r.id === c.id)).toMatchObject({ state: "cancelled", terminable: false });
    expect(m.resources(1).some((r) => r.state === "running")).toBe(false);
    expect(await m.stopResource(1, "eval_cell", c.id)).toMatchObject({ state: "cancelled" });
  });

  it("the operations list can stop a kernel of any owner of this activation, and nothing of another one", async () => {
    const m = manager();
    const e = env({ callerId: "bob" });
    await py1(m, e, { out: "x" });
    const running = py1(m, e, { hang: true });
    await busy(m);
    const k = m.resources(1).find((r) => r.kind === "eval_kernel")!;
    await expect(m.stopResource(2, "eval_kernel", k.id)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(await m.stopResource(1, "eval_kernel", k.id)).toEqual({ state: "cancelled", cancel: "confirmed", confirmed: true });
    expect((await running).stateLost).toBe(true);
    expect(m.sessions(e)).toEqual([]);
    expect(m.resources(1).find((r) => r.id === k.id)).toMatchObject({ state: "cancelled" });
  });

  it("never calls a stop confirmed when the process tree could not be shown to be gone", async () => {
    py.stubborn = true;
    py.termination = { outcome: "survivors", survivors: 1, method: "process-group" };
    const m = manager({ graceMs: 80 });
    const e = env();
    const running = py1(m, e, { hang: true });
    await busy(m);
    const c = m.resources(1).find((r) => r.kind === "eval_cell")!;
    const r = await m.stopResource(1, "eval_cell", c.id);
    expect(r).toMatchObject({ state: "unknown", confirmed: false });
    await running;
    expect(m.resources(1).find((x) => x.id === c.id)).toMatchObject({ state: "unknown", cancel: "unknown" });
    expect(m.resources(1).find((x) => x.kind === "eval_kernel")).toMatchObject({ state: "unknown" });
  });

  it("keeps an unproven end listed through age, count limits and the end of the activation, until it is reconciled", async () => {
    py.stubborn = true;
    py.termination = { outcome: "survivors", survivors: 1, method: "process-group" };
    const m = manager({ graceMs: 80, maxEnded: 2, retainEndedMs: 1000 });
    const e = env();
    const running = py1(m, e, { hang: true });
    await busy(m);
    const c = m.resources(1).find((r) => r.kind === "eval_cell")!;
    await m.stopResource(1, "eval_cell", c.id);
    await running;
    expect(m.stats().unproven).toBeGreaterThan(0);
    py.stubborn = false;
    py.termination = { outcome: "gone", survivors: 0, method: "process-group" };
    for (let i = 0; i < 5; i++) await py1(m, env({ callerId: `other-${i}` }), { out: "x" }); // proven ends fill and recycle the history
    clock += 60 * 60_000;
    await m.fence();
    expect(m.resources(1).find((x) => x.id === c.id), "still listed, and still unknown").toMatchObject({ state: "unknown", proof: "survivors" });
    expect(await m.stopResource(1, "eval_cell", c.id)).toMatchObject({ confirmed: false });
    expect(m.forgetEnded(2, "eval_cell", c.id), "another generation").toBe(false);
    expect(m.forgetEnded(1, "eval_cell", c.id)).toBe(true);
    expect(m.resources(1).find((x) => x.id === c.id)).toBeUndefined();
    const kernel = m.resources(1).find((x) => x.kind === "eval_kernel" && x.state === "unknown")!; // its own entry (same tree; the double has no pid to group them by)
    expect(m.forgetEnded(1, "eval_kernel", kernel.id)).toBe(true);
    expect(m.stats().unproven).toBe(0);
  });

  it("a timed-out cell is listed as failed and a crashed kernel as failed", async () => {
    const m = manager();
    const e = env();
    await run(m, e, { language: "py", code: cell({ hang: true }), timeoutMs: 40 });
    await py1(m, e, { crash: true });
    const res = m.resources(1);
    expect(res.filter((r) => r.kind === "eval_cell").map((r) => r.state)).toEqual(["failed", "failed"]);
    expect(res.find((r) => r.kind === "eval_kernel")).toMatchObject({ state: "failed" });
  });
});

describe("what the Center page may see and do (overview, reset, stop a runtime)", () => {
  it("lists every owner's live kernels of the activation as owner-safe facts: no code, session name or owner", async () => {
    const m = manager();
    await py1(m, env(), { set: ["secret_var", "SECRET-CODE-VALUE"] });
    await run(m, env({ callerId: "bob" }), { language: "py", code: cell({ out: "hi" }), sessionId: "bobs-private-session" });
    const hang = js1(m, env({ callerId: "carol" }), { hang: true });
    const hung = hang.catch(() => undefined); // the fence below rejects it; it must be observed before that
    await busy(m);
    const list = m.overview(1);
    expect(list.map((k) => [k.runtime, k.cellRunning]).sort()).toEqual([["bun", true], ["python", false], ["python", false]]);
    const text = JSON.stringify(list);
    expect(text).not.toMatch(/SECRET-CODE-VALUE|bobs-private-session|alice|bob|carol|secret_var/);
    expect(Object.keys(list[0]!).sort()).toEqual(["ageMs", "cellRunning", "idleMs", "kernelId", "persistent", "queued", "runtime", "state"]);
    expect(m.overview(2)).toEqual([]);
    await m.fence();
    await hung;
  });

  it("resets one kernel by its listed id, whoever owns it, and refuses an id of another activation", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    const id = m.overview(1)[0]!.kernelId;
    expect(await m.resetAny(2, id)).toEqual({ found: false });
    expect(await m.resetAny(1, "ek-0000000000000000")).toEqual({ found: false });
    expect(await m.resetAny(1, id)).toMatchObject({ found: true });
    expect((await py1(m, e, { get: "x" })).stdout).toBe("x=null\n");
  });

  it("turning a runtime off stops only its kernels and forgets its probe", async () => {
    const m = manager();
    const e = env();
    await py1(m, e, { set: ["x", 1] });
    await js1(m, e, { set: ["y", 1] });
    expect(await m.stopRuntime("python", "it was turned off in settings")).toBe(1);
    expect(m.overview(1).map((k) => k.runtime)).toEqual(["bun"]);
    expect(py.kernels[0]!.disposed).toBe(true);
    expect(js.kernels[0]!.disposed).toBe(false);
    expect((await py1(m, e, { get: "x" })).warnings.join(" ")).toContain("it was turned off in settings");
  });
});
