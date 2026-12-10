// Host side of the Bun control channel against scripted workers (real Bun processes that misbehave on purpose): every violation of
// the frame contract must stop the kernel and be reported, never be believed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUN_PATH, makeRig, type Rig } from "./support/bun-eval.js";

/** A worker that completes the handshake (it learns the nonce from `hello`) and then runs `body` with `send(type, extra)` and the raw channel. */
const fakeWorker = (body: string): string => `
const rawSend = process.send.bind(process);
let nonce; let seq = 0;
const frame = (t, extra = {}, override = {}) => rawSend(JSON.stringify({ v: 1, n: nonce, q: ++seq, t, ...extra, ...override }));
process.on('message', (m) => {
  const f = JSON.parse(m);
  if (f.t === 'hello') { nonce = f.n; frame('ready', { repl: true }); return; }
  if (f.t === 'execute') { (async () => { const cell = f.c; ${body} })(); }
});
`;

describe.skipIf(!BUN_PATH)("Bun control channel violations", () => {
  const rigs: Rig[] = [];
  afterAll(async () => {
    await Promise.all(rigs.map((r) => r.cleanup()));
  }, 60000);

  const withWorker = (body: string, extra = {}): Rig => {
    const base = makeRig(extra);
    const path = join(base.root, "fake-worker.js");
    mkdirSync(base.root, { recursive: true });
    writeFileSync(path, fakeWorker(body));
    base.backendDeps.workerPath = path;
    rigs.push(base);
    return base;
  };

  const attacks: [string, string][] = [
    ["a wrong nonce", "frame('stdout', { c: 'x', text: 'forged' }, { n: 'not-the-nonce' }); await new Promise(() => {});"],
    ["a repeated sequence number", "frame('stdout', { c: 'x', text: 'a' }); seq--; frame('stdout', { c: 'x', text: 'b' }); await new Promise(() => {});"],
    ["a skipped sequence number", "seq += 5; frame('stdout', { c: 'x', text: 'a' }); await new Promise(() => {});"],
    ["a frame type only the host may send", "frame('execute', { c: 'x' }); await new Promise(() => {});"],
    ["an oversized frame", "frame('stdout', { c: 'x', text: 'z'.repeat(2 * 1024 * 1024) }); await new Promise(() => {});"],
    ["a non-string message", "rawSend({ t: 'done' }); await new Promise(() => {});"],
    ["a frame nested too deeply", "let o = {}; for (let i = 0; i < 100; i++) o = { o }; frame('display', { c: 'x', d: o }); await new Promise(() => {});"],
    ["a wrong protocol version", "frame('stdout', { c: 'x', text: 'a' }, { v: 2 }); await new Promise(() => {});"],
  ];

  for (const [name, body] of attacks) {
    it(`stops the kernel on ${name}`, async () => {
      const r = withWorker(body);
      const k = await r.start();
      const pid = k.pid;
      const { result, out } = await r.run(k, "1");
      expect(result.state).toBe("died");
      expect(result.stateLost).toBe(true);
      expect(result.error?.name).toBe("ProtocolViolation");
      expect(result.termination?.outcome).not.toBe("survivors");
      expect(out.stdout).toBe("");
      expect(pid).toBeDefined();
      // the kernel is still usable as a handle: the next cell gets a fresh (equally scripted) worker
      const again = await r.run(k, "1");
      expect(again.result.state).toBe("died");
    }, 30000);
  }

  it("accepts the honest version of the same frames", async () => {
    const r = withWorker("frame('started', { c: cell }); frame('stdout', { c: cell, text: 'hi\\n' }); frame('display', { c: cell, d: { type: 'text', data: 'v' } }); frame('done', { c: cell, state: 'completed' });");
    const k = await r.start();
    const { result, out } = await r.run(k, "1");
    expect(result).toMatchObject({ state: "completed", stateLost: false });
    expect(out.stdout).toBe("hi\n");
    expect(out.displays).toEqual([{ type: "text", data: "v" }]);
  }, 30000);

  it("ignores frames that name another cell", async () => {
    const r = withWorker("frame('stdout', { c: 'someone-else', text: 'x' }); frame('done', { c: cell, state: 'completed' });");
    const k = await r.start();
    const { result, out } = await r.run(k, "1");
    expect(result.state).toBe("completed");
    expect(out.stdout).toBe("");
  }, 30000);

  it("fails start when the worker never completes the handshake", async () => {
    const base = makeRig({ handshakeTimeoutMs: 800 });
    rigs.push(base);
    const path = join(base.root, "mute.js");
    writeFileSync(path, "setInterval(() => {}, 1000);\n");
    base.backendDeps.workerPath = path;
    await expect(base.start()).rejects.toMatchObject({ name: "ProtocolError", code: "Internal" });
  }, 30000);

  it("fails start when the worker exits at once", async () => {
    const base = makeRig();
    rigs.push(base);
    const path = join(base.root, "crash.js");
    writeFileSync(path, "process.exit(3);\n");
    base.backendDeps.workerPath = path;
    await expect(base.start()).rejects.toMatchObject({ name: "ProtocolError", code: "Internal" });
  }, 30000);

  it("fails start when the worker speaks before it knows the nonce", async () => {
    const base = makeRig();
    rigs.push(base);
    const path = join(base.root, "early.js");
    writeFileSync(path, "process.send(JSON.stringify({ v: 1, n: 'guess', q: 1, t: 'ready' })); setInterval(() => {}, 1000);\n");
    base.backendDeps.workerPath = path;
    await expect(base.start()).rejects.toMatchObject({ name: "ProtocolError" });
  }, 30000);
});

describe.skipIf(!BUN_PATH)("Bun capability check", () => {
  it("refuses a Bun that cannot keep declarations between cells", async () => {
    const base = makeRig();
    const path = join(base.root, "old-bun.js");
    writeFileSync(path, "const send = process.send.bind(process); let n; process.on('message', (m) => { const f = JSON.parse(m); if (f.t === 'hello') { n = f.n; send(JSON.stringify({ v: 1, n, q: 1, t: 'ready', bun: '0.0.1', repl: false })); } });\n");
    base.backendDeps.workerPath = path;
    await expect(base.start()).rejects.toMatchObject({ name: "ProtocolError", code: "UnsupportedCapability" });
    await base.cleanup();
  }, 30000);
});
