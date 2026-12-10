// `agent()`, `wait()` and `workpool()` on REAL kernels (CPython and Bun) through the real bridge broker. The managed-agent backend is a
// LABELLED DOUBLE (test/support/eval-agents.ts) that implements the real tool contract; the gateway's own rules (scopes, ownership,
// caps, cleanup when the eval call ends) are tested in crates/gateway/tests/eval_bridge.rs. AGT-01, AGT-02, AGT-03.
import { afterAll, describe, expect, it } from "vitest";
import { fakeAgents, type FakeAgentsOptions } from "./support/eval-agents.js";
import { BUN_PATH, envelope, realRig, until, type RealRig } from "./support/eval-real.js";

const T = 120_000;

interface Lang {
  name: string;
  language: "py" | "js";
  runtime: "python" | "bun";
  skip: boolean;
  /** Prints the JSON of an expression (`J(...)`). */
  head: string;
  s: Record<string, string>;
}

const PY_HEAD = "import asyncio, json, builtins\nJ = lambda v: print(json.dumps(v))\n";
const JS_HEAD = "const J = (v) => console.log(JSON.stringify(v));\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n";

const LANGS: Lang[] = [
  {
    name: "python",
    language: "py",
    runtime: "python",
    skip: false,
    head: PY_HEAD,
    s: {
      lifecycle: `h = await agent("summarise")
v0 = await h.status()
v = await h.wait(timeout_ms=10000)
o = await h.output()
c = await agent("second", timeout_ms=60000)
cx = await c.cancel()
snd = await h.send("more")
J({"id": h.id, "s0": v0["state"], "done": v["done"], "state": v["state"], "out": o["text"], "prov": o["provenance"], "cx": cx["state"], "exited": cx["exited"], "sent": snd["state"], "keys": sorted(k for k in dir(h) if not k.startswith("_"))})`,
      blocking: `h = agent("x").result()
v = h.wait(5000).result()
J({"state": v["state"], "text": h.output().result()["text"]})`,
      unavailable: `try:
    await agent("x")
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code, "help": tool.help(), "helpAgent": tool.help("agent"), "completion": tool.help("completion"), "rt": runtime()["completion"]["available"]})
try:
    completion
    J({"completion": "defined"})
except NameError:
    J({"completion": "absent"})`,
      scopes: `try:
    await agent("x", scopes=["write"])
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})
ok = await agent("y", scopes=["read"])
J({"ok": ok.id})`,
      barrier: `a = await agent("fast")
b = await agent("breaks")
c = await agent("slow")
rows = await wait([a, b, c], timeout_ms=700)
J([{"id": r["id"], "ok": r["ok"], "state": r["state"], "err": (r.get("error") or {}).get("code"), "out": r["output"]} for r in rows])`,
      abort: `slow = await agent("slow")
ab = Abort()
asyncio.get_running_loop().call_later(0.3, ab.abort)
rows = await wait([slow], signal=ab)
J({"err": rows[0]["error"]["code"], "ok": rows[0]["ok"]})`,
      keepAcrossReset: `builtins.keep = await agent("x")
J({"made": builtins.keep.id})`,
      useAfterReset: `try:
    await builtins.keep.status()
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})`,
      pool: `cur = peak = 0
async def work(n):
    global cur, peak
    cur += 1; peak = max(peak, cur)
    await asyncio.sleep(0.15)
    cur -= 1
    return n * 2
pool = workpool(2)
for n in range(5):
    pool.submit(lambda n=n: work(n), label="job%d" % n)
rows = await pool.join()
J({"peak": peak, "values": [r["value"] for r in rows], "labels": [r["label"] for r in rows], "ok": all(r["ok"] for r in rows)})`,
      waves: `order = []
async def step(name, fail=False):
    order.append(name)
    await asyncio.sleep(0.05)
    if fail:
        raise ToolError("Boom", "failed on purpose")
    return name
pool = workpool(4)
a = pool.submit(lambda: step("a"))
b = pool.submit(lambda: step("b"), after=[a])
c = pool.submit(lambda: step("c", True))
d = pool.submit(lambda: step("d"), after=[c])
rows = await pool.join()
J({"order": order, "states": [r["state"] for r in rows], "err": [(r.get("error") or {}).get("code") for r in rows]})`,
      priority: `order = []
async def step(name):
    order.append(name)
    await asyncio.sleep(0.1)
pool = workpool(1)
pool.submit(lambda: step("first"))
pool.submit(lambda: step("low"), priority=1)
pool.submit(lambda: step("high"), priority=9)
pool.submit(lambda: step("mid"), priority=5)
await pool.join()
J(order)`,
      queueFull: `async def slow():
    await asyncio.sleep(0.2)
pool = workpool(1, max_queue=2)
pool.submit(slow)
pool.submit(slow)
pool.submit(slow)
try:
    pool.submit(slow)
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})
await pool.join()`,
      cancel: `started = []
async def long(n):
    started.append(n)
    await asyncio.sleep(30)
pool = workpool(1)
j1 = pool.submit(lambda: long(1), label="running")
j2 = pool.submit(lambda: long(2), label="queued")
await asyncio.sleep(0.2)
pool.cancel()
rows = await pool.join(timeout_ms=3000)
try:
    pool.submit(lambda: long(3))
    late = "accepted"
except ToolError as e:
    late = e.code
J({"started": started, "states": [r["state"] for r in rows], "late": late})`,
      selfWait: `pool = workpool(1)
box = []
async def me():
    return await box[0].wait()
box.append(pool.submit(me))
rows = await pool.join(timeout_ms=3000)
J({"state": rows[0]["state"], "err": rows[0]["error"]["code"]})`,
      agentPool: `pool = workpool(4)
for n in range(5):
    pool.agent("task %d" % n, label="agent%d" % n)
rows = await pool.join(timeout_ms=30000)
J({"ok": [r["ok"] for r in rows], "out": [r["value"] for r in rows]})`,
      agentPoolUnavailable: `pool = workpool(2)
pool.agent("x")
rows = await pool.join(timeout_ms=5000)
J({"ok": rows[0]["ok"], "err": rows[0]["error"]["code"]})`,
      hangSpawn: `pool = workpool(1)
pool.agent("never approved")
rows = await pool.join(timeout_ms=400)
before = rows[0]["error"]["code"]
pool.cancel()
rows = await pool.join(timeout_ms=3000)
J({"timeout": before, "after": rows[0]["state"]})`,
      endOfCell: `async def forever():
    await asyncio.sleep(60)
pool = workpool(1)
builtins.leftover = pool.submit(forever)
J({"started": True})`,
      afterEndOfCell: `J({"state": builtins.leftover.state, "pool": builtins.leftover.pool.stats()["cancelled"]})`,
      depth: `try:
    await agent("x")
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})`,
    },
  },
  {
    name: "bun",
    language: "js",
    runtime: "bun",
    skip: !BUN_PATH,
    head: JS_HEAD,
    s: {
      lifecycle: `const h = await agent("summarise");
const v0 = await h.status();
const v = await h.wait({ timeoutMs: 10000 });
const o = await h.output();
const c = await agent("second", { timeoutMs: 60000 });
const cx = await c.cancel();
const snd = await h.send("more");
J({ id: h.id, s0: v0.state, done: v.done, state: v.state, out: o.text, prov: o.provenance, cx: cx.state, exited: cx.exited, sent: snd.state, keys: Object.getOwnPropertyNames(Object.getPrototypeOf(h)).filter((k) => k !== "constructor").sort() });`,
      blocking: `const h = await agent("x");
const v = await h.wait({ timeoutMs: 5000 });
J({ state: v.state, text: (await h.output()).text });`,
      unavailable: `let code = "none";
try { await agent("x"); } catch (e) { code = e.code; }
J({ code, help: await tool.help(), helpAgent: await tool.help("agent"), completion: await tool.help("completion"), rt: runtime().completion.available });
J({ completion: typeof completion === "undefined" ? "absent" : "defined" });`,
      scopes: `let code = "none";
try { await agent("x", { scopes: ["write"] }); } catch (e) { code = e.code; }
J({ code });
const ok = await agent("y", { scopes: ["read"] });
J({ ok: ok.id });`,
      barrier: `const a = await agent("fast");
const b = await agent("breaks");
const c = await agent("slow");
const rows = await wait([a, b, c], { timeoutMs: 700 });
J(rows.map((r) => ({ id: r.id, ok: r.ok, state: r.state, err: r.error?.code, out: r.output })));`,
      abort: `const slow = await agent("slow");
const ab = new AbortController();
setTimeout(() => ab.abort(), 300);
const rows = await wait([slow], { signal: ab.signal });
J({ err: rows[0].error.code, ok: rows[0].ok });`,
      pool: `let cur = 0, peak = 0;
const work = async (n) => { cur++; peak = Math.max(peak, cur); await sleep(150); cur--; return n * 2; };
const pool = workpool({ concurrency: 2 });
for (let n = 0; n < 5; n++) pool.submit(() => work(n), { label: "job" + n });
const rows = await pool.join();
J({ peak, values: rows.map((r) => r.value), labels: rows.map((r) => r.label), ok: rows.every((r) => r.ok) });`,
      waves: `const order = [];
const step = async (name, fail = false) => { order.push(name); await sleep(50); if (fail) throw new ToolError("Boom", "failed on purpose"); return name; };
const pool = workpool({ concurrency: 4 });
const a = pool.submit(() => step("a"));
const b = pool.submit(() => step("b"), { after: [a] });
const c = pool.submit(() => step("c", true));
const d = pool.submit(() => step("d"), { after: [c] });
const rows = await pool.join();
J({ order, states: rows.map((r) => r.state), err: rows.map((r) => r.error?.code) });`,
      priority: `const order = [];
const step = async (name) => { order.push(name); await sleep(100); };
const pool = workpool({ concurrency: 1 });
pool.submit(() => step("first"));
pool.submit(() => step("low"), { priority: 1 });
pool.submit(() => step("high"), { priority: 9 });
pool.submit(() => step("mid"), { priority: 5 });
await pool.join();
J(order);`,
      queueFull: `const slow = () => sleep(200);
const pool = workpool({ concurrency: 1, maxQueue: 2 });
pool.submit(slow);
pool.submit(slow);
pool.submit(slow);
let code = "none";
try { pool.submit(slow); } catch (e) { code = e.code; }
J({ code });
await pool.join();`,
      cancel: `const started = [];
const long = async (n, signal) => { started.push(n); await sleep(30000); };
const pool = workpool({ concurrency: 1 });
pool.submit(() => long(1), { label: "running" });
pool.submit(() => long(2), { label: "queued" });
await sleep(200);
pool.cancel();
const rows = await pool.join({ timeoutMs: 3000 });
let late;
try { pool.submit(() => long(3)); late = "accepted"; } catch (e) { late = e.code; }
J({ started, states: rows.map((r) => r.state), late });`,
      selfWait: `const pool = workpool({ concurrency: 1 });
let me;
me = pool.submit(async () => { await sleep(10); return await me.wait(); });
const rows = await pool.join({ timeoutMs: 3000 });
J({ state: rows[0].state, err: rows[0].error.code });`,
      agentPool: `const pool = workpool({ concurrency: 4 });
for (let n = 0; n < 5; n++) pool.agent("task " + n, { label: "agent" + n });
const rows = await pool.join({ timeoutMs: 30000 });
J({ ok: rows.map((r) => r.ok), out: rows.map((r) => r.value) });`,
      agentPoolUnavailable: `const pool = workpool({ concurrency: 2 });
pool.agent("x");
const rows = await pool.join({ timeoutMs: 5000 });
J({ ok: rows[0].ok, err: rows[0].error.code });`,
      hangSpawn: `const pool = workpool({ concurrency: 1 });
pool.agent("never approved");
let rows = await pool.join({ timeoutMs: 400 });
const before = rows[0].error.code;
pool.cancel();
rows = await pool.join({ timeoutMs: 3000 });
J({ timeout: before, after: rows[0].state });`,
      endOfCell: `globalThis.leftover = workpool({ concurrency: 1 }).submit(() => sleep(60000));
J({ started: true });`,
      afterEndOfCell: `J({ state: globalThis.leftover.state, pool: globalThis.leftover.pool.stats().cancelled });`,
      depth: `let code = "none";
try { await agent("x"); } catch (e) { code = e.code; }
J({ code });`,
    },
  },
];

const lines = (stdout: string): unknown[] => stdout.trim().split("\n").map((l) => JSON.parse(l) as unknown);

for (const L of LANGS) {
  describe.skipIf(L.skip)(`agent(), wait() and workpool() on a real ${L.name} kernel`, () => {
    const rigs: RealRig[] = [];
    const rig = (agents: FakeAgentsOptions = {}) => {
      const r = realRig({ runtimes: [L.runtime] });
      rigs.push(r);
      const fake = fakeAgents(r.gw, { script: (p) => (p === "breaks" ? { end: "failed", result: "it broke", workMs: 50 } : p === "slow" ? { workMs: 60_000 } : p.startsWith("task") ? { workMs: 150 } : {}), ...agents });
      const run = async (code: string, o: Parameters<RealRig["run"]>[2] = {}) => {
        const out = await r.run(L.language, L.head + code, { timeoutMs: 60_000, ...o });
        if (out.state !== "completed") throw new Error(`cell ${out.state}: ${out.error?.message ?? ""} ${out.stderr}`);
        return lines(out.stdout);
      };
      return { r, fake, run };
    };
    afterAll(async () => {
      await Promise.all(rigs.map((r) => r.cleanup()));
    }, T * 2);

    it("starts a managed agent through agent_spawn and exposes status, wait, output, cancel and send", async () => {
      const { fake, run } = rig();
      const [v] = (await run(L.s["lifecycle"]!)) as Record<string, unknown>[];
      expect(v).toMatchObject({ id: "magent-1", s0: "working", done: true, state: "completed", out: "done: summarise", prov: "child-attested", cx: "cancelled", exited: true, sent: "completed" });
      // Only the members the backend really supports exist on a handle.
      expect((v!["keys"] as string[]).filter((k) => !k.startsWith("_"))).toEqual(expect.arrayContaining(["cancel", "output", "send", "status", "wait"]));
      expect(fake.spawns[0]).toEqual({ provider: "chatgpt-web", automation: "unattended", prompt: "summarise" });
      expect(fake.spawns[1]).toMatchObject({ prompt: "second", timeoutMs: 60000 });
      expect(fake.cancelled).toEqual(["magent-2"]);
    }, T);

    it("is one nested tool call per start: scopes are passed through for the gateway to decide, never widened here", async () => {
      const { fake, run } = rig({ ceiling: ["read"] });
      const out = (await run(L.s["scopes"]!)) as Record<string, unknown>[];
      expect(out[0]).toEqual({ code: "InvalidRequest" });
      expect(out[1]).toEqual({ ok: "magent-1" });
      expect(fake.spawns.map((s) => s["scopes"])).toEqual([["write"], ["read"]]);
      expect(fake.spawns.every((s) => s["provider"] === "chatgpt-web" && s["automation"] === "unattended")).toBe(true);
    }, T);

    it("fails with an explicit typed error and says so in tool.help when no managed-agent backend is available; completion() does not exist", async () => {
      const { fake, run } = rig({ available: false });
      const out = (await run(L.s["unavailable"]!)) as Record<string, unknown>[];
      expect(out[0]).toMatchObject({ code: "UnsupportedCapability", rt: false });
      expect(String(out[0]!["help"])).toMatch(/agent\(prompt.*unavailable \(managed agents are off\)/);
      expect(String(out[0]!["helpAgent"])).toMatch(/unavailable/);
      expect(String(out[0]!["completion"])).toMatch(/not available: CodeMCP has no model-completion capability/);
      expect(out[1]).toEqual({ completion: "absent" });
      expect(fake.agents).toHaveLength(0);
    }, T);

    it("refuses to start an agent from an agent's own cell (depth limit) without asking the gateway", async () => {
      const { fake, run } = rig();
      const out = await run(L.s["depth"]!, { env: envelope({ agentId: "magent-9", attemptGeneration: 1, callerId: "tunnel:child" }) });
      expect(out[0]).toEqual({ code: "InvalidRequest" });
      expect(fake.spawns).toHaveLength(0);
    }, T);

    it("waits on several handles in order, reports a failed and a timed-out agent as rows and never raises", async () => {
      const { run } = rig();
      const [rows] = (await run(L.s["barrier"]!)) as Record<string, unknown>[][];
      expect(rows!.map((r) => r["id"])).toEqual(["magent-1", "magent-2", "magent-3"]);
      expect(rows![0]).toMatchObject({ ok: true, state: "completed", out: "done: fast" });
      expect(rows![1]).toMatchObject({ ok: false, state: "failed", err: "AgentFailed" });
      expect(rows![2]).toMatchObject({ ok: false, err: "DeadlineExceeded" });
    }, T);

    it("aborts a wait cleanly and cancels the call that was in flight at the gateway", async () => {
      const { fake, run } = rig();
      const started = Date.now();
      const [v] = (await run(L.s["abort"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ err: "Cancelled", ok: false });
      expect(Date.now() - started).toBeLessThan(20_000);
      await until(() => fake.toolCancels >= 1, 5000);
    }, T);

    it("runs pool jobs with the concurrency bound, in labelled order, with a result row each", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["pool"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ peak: 2, values: [0, 2, 4, 6, 8], labels: ["job0", "job1", "job2", "job3", "job4"], ok: true });
    }, T);

    it("orders dependency waves and skips what depends on a failure", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["waves"]!)) as { order: string[]; states: string[]; err: (string | null)[] }[];
      expect(v!.order).not.toContain("d");
      expect(v!.order.indexOf("b")).toBeGreaterThan(v!.order.indexOf("a"));
      expect(v!.states).toEqual(["done", "done", "failed", "skipped"]);
      expect(v!.err).toEqual([null, null, "Boom", "DependencyFailed"]);
    }, T);

    it("starts the highest priority first once a slot is free", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["priority"]!)) as string[][];
      expect(v).toEqual(["first", "high", "mid", "low"]);
    }, T);

    it("bounds the queue: a full queue is an explicit RateLimited error", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["queueFull"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ code: "RateLimited" });
    }, T);

    it("gives cancellation priority: nothing queued starts, the running job is cancelled at once, the pool refuses more", async () => {
      const { run } = rig();
      const started = Date.now();
      const [v] = (await run(L.s["cancel"]!)) as { started: number[]; states: string[]; late: string }[];
      expect(v!.started).toEqual([1]);
      expect(v!.states).toEqual(["cancelled", "cancelled"]);
      expect(v!.late).toBe("InvalidRequest");
      expect(Date.now() - started).toBeLessThan(30_000);
    }, T);

    it("does not let a job wait for itself", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["selfWait"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ state: "failed", err: "Conflict" });
    }, T);

    it("limits agent jobs to what the backend reports it can run at once", async () => {
      const { fake, run } = rig({ parallel: 2 });
      const [v] = (await run(L.s["agentPool"]!)) as { ok: boolean[]; out: string[] }[];
      expect(v!.ok).toEqual([true, true, true, true, true]);
      expect(v!.out).toEqual(["done: task 0", "done: task 1", "done: task 2", "done: task 3", "done: task 4"]);
      expect(fake.maxWorking).toBeLessThanOrEqual(2);
      expect(fake.maxWorking).toBeGreaterThanOrEqual(2);
    }, T);

    it("reports an agent job as failed with the typed error when the backend is not available", async () => {
      const { fake, run } = rig({ available: false });
      const [v] = (await run(L.s["agentPoolUnavailable"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ ok: false, err: "UnsupportedCapability" });
      expect(fake.agents).toHaveLength(0);
    }, T);

    it("times out and cancels cleanly while a start waits for an approval nobody answers (no executor lock is held)", async () => {
      const { fake, r, run } = rig({ hangSpawn: true });
      const [v] = (await run(L.s["hangSpawn"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ timeout: "DeadlineExceeded", after: "cancelled" });
      await until(() => fake.toolCancels >= 1, 5000);
      // The kernel is free again: another cell runs at once.
      expect((await r.run(L.language, "1 + 1", { timeoutMs: 20_000 })).state).toBe("completed");
    }, T);

    it("ends pools with their cell: nothing a cell left running continues between cells", async () => {
      const { run } = rig();
      const e = envelope();
      await run(L.s["endOfCell"]!, { env: e, sessionId: "s" });
      const [v] = (await run(L.s["afterEndOfCell"]!, { env: e, sessionId: "s" })) as Record<string, unknown>[];
      expect(v).toEqual({ state: "cancelled", pool: 1 });
    }, T);
  });
}

describe.skipIf(!!BUN_PATH === false)("handles belong to the kernel state that made them", () => {
  it("python: a handle kept across a reset is refused with Cancelled", async () => {
    const r = realRig({ runtimes: ["python"] });
    try {
      fakeAgents(r.gw);
      const e = envelope();
      const first = await r.run("py", PY_HEAD + LANGS[0]!.s["keepAcrossReset"]!, { env: e, sessionId: "s", timeoutMs: 60_000 });
      expect(first.state).toBe("completed");
      // A reset that keeps a reference alive outside the user's globals: the generation, not the namespace, ends the handle.
      const sel = { runtime: "python" as const, sessionId: "s", root: 0 };
      await r.m.reset(e, sel);
      const after = await r.run("py", PY_HEAD + LANGS[0]!.s["useAfterReset"]!, { env: e, sessionId: "s", timeoutMs: 60_000 });
      expect(after.state).toBe("completed");
      expect(lines(after.stdout)).toEqual([{ code: "Cancelled" }]);
    } finally {
      await r.cleanup();
    }
  }, T);
});
