// `subagent()`, `wait()` and `workpool()` on REAL kernels (CPython and Bun) through the real bridge broker. The gateway's subagent tools
// are a LABELLED DOUBLE (test/support/eval-agents.ts) that implements their contract; the gateway's own rules (scopes, ownership,
// budgets, limits) are tested in the gateway's suite.
import { afterAll, describe, expect, it } from "vitest";
import { fakeSubagents, type FakeSubagentsOptions, type RunScript } from "./support/eval-agents.js";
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
      lifecycle: `h = await subagent("summarise", title="Sum", workload="light", model="ep/m", effort="low", scopes=["read"], policy={"tools": {"deny": ["x"]}}, capabilities=["srv"], agent="writer", budget={"maxTurns": 3})
v0 = await h.status()
v = await h.wait(timeout_ms=10000)
r = await h.result()
c = await subagent("slow")
cx = await c.cancel()
again = await c.cancel()
J({"id": h.id, "s0": v0["state"], "ok0": v0["ok"], "title": v0["title"], "done": v["done"], "ok": v["ok"], "state": v["state"], "res": r, "cx": [cx["state"], cx["ok"], again["state"]], "keys": sorted(k for k in dir(h) if not k.startswith("_"))})`,
      blocking: `h = subagent("x").result()
v = h.wait(5000).result()
J({"state": v["state"], "text": h.result().result()["text"]})`,
      removed: `J([hasattr(builtins, "agent"), hasattr(builtins, "Agent"), hasattr(workpool(1), "agent")])
try:
    await subagent("x", backend="web")
    J("none")
except (TypeError, ToolError) as e:
    J("refused")`,
      unavailable: `try:
    await subagent("x")
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code, "help": tool.help(), "helpSub": tool.help("subagent"), "completion": tool.help("completion"), "rt": runtime()["completion"]["available"], "subagents": runtime()["subagents"]})
try:
    completion
    J({"completion": "defined"})
except NameError:
    J({"completion": "absent"})`,
      scopes: `try:
    await subagent("x", scopes=["write"])
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})
ok = await subagent("y", scopes=["read"])
J({"ok": ok.id})`,
      early: `h = await subagent("slow")
try:
    await h.result()
    J("none")
except ToolError as e:
    J(e.code)
f = await subagent("no result")
v = await f.wait()
try:
    await f.result()
    J("none")
except ToolError as e:
    J([v["state"], v["reason"], v["ok"], e.code])`,
      single: `h = await subagent("slow")
try:
    await h.wait(timeout_ms=400)
    J("none")
except ToolError as e:
    J(e.code)
ab = Abort()
asyncio.get_running_loop().call_later(0.3, ab.abort)
try:
    await h.wait(signal=ab)
    J("none")
except ToolError as e:
    J(e.code)
J((await h.status())["state"])`,
      outcomes: `hs = [await subagent(t) for t in ("unknown", "interrupted", "breaks")]
rows = await wait(hs)
J([[r["ok"], r["state"], r["error"]["code"]] for r in rows])
J([[v["ok"], v["done"], v["state"]] for v in [await h.wait() for h in hs]])
J((await hs[0].result())["state"])`,
      barrier: `a = await subagent("fast")
b = await subagent("breaks")
c = await subagent("slow")
rows = await wait([a, b, c], timeout_ms=1500)
J([{"id": r["id"], "ok": r["ok"], "state": r["state"], "err": (r.get("error") or {}).get("code"), "text": r["text"]} for r in rows])`,
      stagger: `hs = [await subagent("ms%d" % n) for n in (300, 600, 900)]
J([r["ok"] for r in await wait(hs)])`,
      separate: `hs = [await subagent("slow") for _ in range(3)] + [await subagent("fast")]
async def one(h):
    try:
        return (await h.wait(timeout_ms=1500))["state"]
    except ToolError as e:
        return e.code
J(await asyncio.gather(*[one(h) for h in hs]))`,
      large: `hs = [await subagent("large%d" % n) for n in range(3)]
J([[r["ok"], len(r["text"] or "")] for r in await wait(hs)])`,
      omitted: `hs = [await subagent(t) for t in ("left out", "limited")]
rows = await wait(hs)
J([rows[0]["text"], rows[1]["error"]["message"], (await hs[1].status())["detail"]])`,
      forgotten: `a = await subagent("gone")
b = await subagent("fast")
rows = await wait([a, b])
J([[r["ok"], (r.get("error") or {}).get("code")] for r in rows])`,
      abort: `slow = await subagent("slow")
ab = Abort()
asyncio.get_running_loop().call_later(0.3, ab.abort)
rows = await wait([slow], signal=ab)
J({"err": rows[0]["error"]["code"], "ok": rows[0]["ok"]})`,
      abortStart: `ab = Abort()
asyncio.get_running_loop().call_later(0.3, ab.abort)
try:
    await subagent("x", signal=ab)
    J("none")
except ToolError as e:
    J(e.code)`,
      keepAcrossReset: `builtins.keep = await subagent("x")
J({"made": builtins.keep.id})`,
      subPool: `pool = workpool(4)
for n in range(5):
    pool.subagent("task %d" % n, label="sub%d" % n, title="T%d" % n)
rows = await pool.join(timeout_ms=30000)
J({"ok": [r["ok"] for r in rows], "out": [r["value"] for r in rows]})`,
      subPoolBad: `pool = workpool(2)
pool.subagent("unknown")
rows = await pool.join(timeout_ms=5000)
J({"ok": rows[0]["ok"], "err": rows[0]["error"]["code"]})`,
      subPoolCancel: `pool = workpool(1)
j = pool.subagent("slow")
while j.subagent is None:
    await asyncio.sleep(0.02)
pool.cancel()
await asyncio.sleep(0.3)
J((await j.subagent.status())["state"])`,
      hangStart: `pool = workpool(1)
pool.subagent("never approved")
rows = await pool.join(timeout_ms=400)
before = rows[0]["error"]["code"]
pool.cancel()
rows = await pool.join(timeout_ms=3000)
J({"timeout": before, "after": rows[0]["state"]})`,
      depth: `try:
    await subagent("x")
    J({"code": "none"})
except ToolError as e:
    J({"code": e.code})`,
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
      hugePool: `ran = []
async def noop():
    pass
async def note(name):
    ran.append(name)
pool = workpool(4, max_queue=256)
for _ in range(5):
    for _ in range(256):
        pool.submit(noop)
    await pool.join()
y = pool.submit(lambda: note("y"))
x = pool.submit(lambda: note("x"), after=[y])
await x.wait()
await pool.join()
J([ran, x.state, pool.stats()["running"]])`,
      eightWaits: `hs = [await subagent("ms900") for _ in range(8)]
J([v["state"] for v in await asyncio.gather(*[h.wait() for h in hs])])`,
      stoppedWaits: `hs = [await subagent("slow") for _ in range(8)]
await asyncio.gather(*[h.wait() for h in hs])`,
      bigPool: `async def work(n):
    await asyncio.sleep(0)
    return n
pool = workpool(8, max_queue=256)
for n in range(200):
    pool.submit(lambda n=n: work(n))
rows = await pool.join()
J([r["value"] for r in rows if r["ok"]])
async def none():
    return 0
for _ in range(4):
    for n in range(250):
        pool.submit(none)
    rows = await pool.join()
J(len(rows) == len({r["id"] for r in rows}))`,
      poolOptions: `pool = workpool(1)
for bad in ({"backend": "web"}, {"signal": Abort()}):
    try:
        pool.subagent("x", **bad)
        J("accepted")
    except TypeError:
        J("refused")
pool.subagent("task", label="l", priority=1, title="T", workload="light", model="ep/m", effort="low", scopes=["read"], policy={"paths": {"deny": ["secret/**"]}, "tools": {"deny": ["x"]}}, capabilities=["srv"], agent="writer", budget={"maxTurns": 3})
J([r["ok"] for r in await pool.join()])`,
      selfWait: `pool = workpool(1)
box = []
async def me():
    return await box[0].wait()
box.append(pool.submit(me))
rows = await pool.join(timeout_ms=3000)
J({"state": rows[0]["state"], "err": rows[0]["error"]["code"]})`,
      endOfCell: `async def forever():
    await asyncio.sleep(60)
pool = workpool(1)
builtins.leftover = pool.submit(forever)
J({"started": True})`,
      afterEndOfCell: `J({"state": builtins.leftover.state, "pool": builtins.leftover.pool.stats()["cancelled"]})`,
    },
  },
  {
    name: "bun",
    language: "js",
    runtime: "bun",
    skip: !BUN_PATH,
    head: JS_HEAD,
    s: {
      lifecycle: `const h = await subagent("summarise", { title: "Sum", workload: "light", model: "ep/m", effort: "low", scopes: ["read"], policy: { tools: { deny: ["x"] } }, capabilities: ["srv"], agent: "writer", budget: { maxTurns: 3 } });
const v0 = await h.status();
const v = await h.wait({ timeoutMs: 10000 });
const r = await h.result();
const c = await subagent("slow");
const cx = await c.cancel();
const again = await c.cancel();
J({ id: h.id, s0: v0.state, ok0: v0.ok, title: v0.title, done: v.done, ok: v.ok, state: v.state, res: r, cx: [cx.state, cx.ok, again.state], keys: ["id", ...Object.getOwnPropertyNames(Object.getPrototypeOf(h)).filter((k) => !["constructor", "see", "row"].includes(k))].sort() });`,
      blocking: `const h = await subagent("x");
const v = await h.wait({ timeoutMs: 5000 });
J({ state: v.state, text: (await h.result()).text });`,
      removed: `J(["agent" in globalThis, "Agent" in globalThis, "agent" in workpool()]);
J(await subagent("x", { backend: "web" }).then(() => "none", () => "refused"));`,
      unavailable: `const code = await subagent("x").then(() => "none", (e) => e.code);
J({ code, help: await tool.help(), helpSub: await tool.help("subagent"), completion: await tool.help("completion"), rt: runtime().completion.available, subagents: runtime().subagents });
J({ completion: typeof completion === "undefined" ? "absent" : "defined" });`,
      scopes: `J({ code: await subagent("x", { scopes: ["write"] }).then(() => "none", (e) => e.code) });
const ok = await subagent("y", { scopes: ["read"] });
J({ ok: ok.id });`,
      early: `const h = await subagent("slow");
J(await h.result().then(() => "none", (e) => e.code));
const f = await subagent("no result");
const v = await f.wait();
J([v.state, v.reason, v.ok, await f.result().then(() => "none", (e) => e.code)]);`,
      single: `const h = await subagent("slow");
J(await h.wait({ timeoutMs: 400 }).then(() => "none", (e) => e.code));
const ab = new AbortController();
setTimeout(() => ab.abort(), 300);
J(await h.wait({ signal: ab.signal }).then(() => "none", (e) => e.code));
J((await h.status()).state);`,
      outcomes: `const hs = [];
for (const t of ["unknown", "interrupted", "breaks"]) hs.push(await subagent(t));
J((await wait(hs)).map((r) => [r.ok, r.state, r.error.code]));
J((await Promise.all(hs.map((h) => h.wait()))).map((v) => [v.ok, v.done, v.state]));
J((await hs[0].result()).state);`,
      barrier: `const a = await subagent("fast");
const b = await subagent("breaks");
const c = await subagent("slow");
const rows = await wait([a, b, c], { timeoutMs: 1500 });
J(rows.map((r) => ({ id: r.id, ok: r.ok, state: r.state, err: r.error?.code, text: r.text })));`,
      stagger: `const hs = [];
for (const n of [300, 600, 900]) hs.push(await subagent("ms" + n));
J((await wait(hs)).map((r) => r.ok));`,
      separate: `const hs = [];
for (const t of ["slow", "slow", "slow", "fast"]) hs.push(await subagent(t));
J(await Promise.all(hs.map((h) => h.wait({ timeoutMs: 1500 }).then((v) => v.state, (e) => e.code))));`,
      omitted: `const hs = [await subagent("left out"), await subagent("limited")];
const rows = await wait(hs);
J([rows[0].text, rows[1].error.message, (await hs[1].status()).detail]);`,
      large: `const hs = [];
for (let n = 0; n < 3; n++) hs.push(await subagent("large" + n));
J((await wait(hs)).map((r) => [r.ok, (r.text ?? "").length]));`,
      forgotten: `const a = await subagent("gone");
const b = await subagent("fast");
J((await wait([a, b])).map((r) => [r.ok, r.error?.code ?? null]));`,
      abort: `const slow = await subagent("slow");
const ab = new AbortController();
setTimeout(() => ab.abort(), 300);
const rows = await wait([slow], { signal: ab.signal });
J({ err: rows[0].error.code, ok: rows[0].ok });`,
      abortStart: `const ab = new AbortController();
setTimeout(() => ab.abort(), 300);
J(await subagent("x", { signal: ab.signal }).then(() => "none", (e) => e.code));`,
      subPool: `const pool = workpool({ concurrency: 4 });
for (let n = 0; n < 5; n++) pool.subagent("task " + n, { label: "sub" + n, title: "T" + n });
const rows = await pool.join({ timeoutMs: 30000 });
J({ ok: rows.map((r) => r.ok), out: rows.map((r) => r.value) });`,
      subPoolBad: `const pool = workpool({ concurrency: 2 });
pool.subagent("unknown");
const rows = await pool.join({ timeoutMs: 5000 });
J({ ok: rows[0].ok, err: rows[0].error.code });`,
      subPoolCancel: `const pool = workpool({ concurrency: 1 });
const j = pool.subagent("slow");
while (!j.subagent) await sleep(20);
pool.cancel();
await sleep(300);
J((await j.subagent.status()).state);`,
      hangStart: `const pool = workpool({ concurrency: 1 });
pool.subagent("never approved");
let rows = await pool.join({ timeoutMs: 400 });
const before = rows[0].error.code;
pool.cancel();
rows = await pool.join({ timeoutMs: 3000 });
J({ timeout: before, after: rows[0].state });`,
      depth: `J({ code: await subagent("x").then(() => "none", (e) => e.code) });`,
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
      hugePool: `const ran = [];
const pool = workpool({ concurrency: 4, maxQueue: 256 });
for (let i = 0; i < 5; i++) {
  for (let n = 0; n < 256; n++) pool.submit(async () => {});
  await pool.join();
}
const y = pool.submit(() => ran.push("y"));
const x = pool.submit(() => ran.push("x"), { after: [y] });
await x.wait();
await pool.join();
J([ran, x.state, pool.stats().running]);`,
      failsAtOnce: `const ran = [];
const pool = workpool({ concurrency: 2 });
const gate = pool.submit(() => sleep(20));
pool.submit(() => { ran.push("bad"); throw new Error("no"); }, { after: [gate] });
pool.submit(async () => { ran.push("next"); await sleep(20); }, { after: [gate] });
await pool.join();
J([ran, pool.stats().running]);`,
      eightWaits: `const hs = [];
for (let i = 0; i < 8; i++) hs.push(await subagent("ms900"));
J((await Promise.all(hs.map((h) => h.wait()))).map((v) => v.state));`,
      stoppedWaits: `const hs = [];
for (let i = 0; i < 8; i++) hs.push(await subagent("slow"));
await Promise.all(hs.map((h) => h.wait()));`,
      bigPool: `const pool = workpool({ concurrency: 8, maxQueue: 256 });
for (let n = 0; n < 200; n++) pool.submit(async () => n);
let rows = await pool.join();
J(rows.filter((r) => r.ok).map((r) => r.value));
for (let i = 0; i < 4; i++) {
  for (let n = 0; n < 250; n++) pool.submit(async () => 0);
  rows = await pool.join();
}
J(rows.length === new Set(rows.map((r) => r.id)).size);`,
      poolOptions: `const pool = workpool({ concurrency: 1 });
for (const bad of [{ backend: "web" }, { signal: new AbortController().signal }]) {
  try { pool.subagent("x", bad); J("accepted"); } catch (e) { J("refused"); }
}
pool.subagent("task", { label: "l", priority: 1, title: "T", workload: "light", model: "ep/m", effort: "low", scopes: ["read"], policy: { paths: { deny: ["secret/**"] }, tools: { deny: ["x"] } }, capabilities: ["srv"], agent: "writer", budget: { maxTurns: 3 } });
J((await pool.join()).map((r) => r.ok));`,
      selfWait: `const pool = workpool({ concurrency: 1 });
let me;
me = pool.submit(async () => { await sleep(10); return await me.wait(); });
const rows = await pool.join({ timeoutMs: 3000 });
J({ state: rows[0].state, err: rows[0].error.code });`,
      endOfCell: `globalThis.leftover = workpool({ concurrency: 1 }).submit(() => sleep(60000));
J({ started: true });`,
      afterEndOfCell: `J({ state: globalThis.leftover.state, pool: globalThis.leftover.pool.stats().cancelled });`,
    },
  },
];

const lines = (stdout: string): unknown[] => stdout.trim().split("\n").map((l) => JSON.parse(l) as unknown);

for (const L of LANGS) {
  describe.skipIf(L.skip)(`subagent(), wait() and workpool() on a real ${L.name} kernel`, () => {
    const rigs: RealRig[] = [];
    const script = (t: string): RunScript => {
      if (t === "breaks") return { end: "failed", reason: "provider_auth", result: "it broke", workMs: 50 };
      if (t === "no result") return { end: "failed", reason: "no_completion", result: null, workMs: 50 };
      if (t === "unknown") return { end: "unknown", reason: "tool_fate_unknown", result: "partly", workMs: 50 };
      if (t === "interrupted") return { end: "interrupted", reason: "shutdown", workMs: 50 };
      if (t === "slow") return { workMs: 60_000 };
      if (t === "left out") return { omitted: true };
      if (t === "limited") return { end: "failed", reason: "provider_rate_limited", detail: "try again in 5 min", result: null };
      if (t.startsWith("large")) return { result: "x".repeat(100_000) };
      return { workMs: t.startsWith("task") ? 150 : t.startsWith("ms") ? Number(t.slice(2)) : 100 };
    };
    const rig = (o: FakeSubagentsOptions = {}) => {
      const r = realRig({ runtimes: [L.runtime] });
      rigs.push(r);
      const fake = fakeSubagents(r.gw, { script, ...o });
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

    it("starts a run with the given options and exposes id, status, wait, cancel and result only", async () => {
      const { fake, run } = rig();
      const [v] = (await run(L.s["lifecycle"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ id: "run-1", s0: "running", ok0: false, title: "Sum", done: true, ok: true, state: "completed", res: { runId: "run-1", text: "done: summarise", truncated: false, state: "completed" }, cx: ["cancelled", false, "cancelled"], keys: ["cancel", "id", "result", "status", "wait"] });
      expect(fake.starts).toEqual([
        { task: "summarise", title: "Sum", workload: "light", model: "ep/m", effort: "low", scopes: ["read"], policy: { tools: { deny: ["x"] } }, capabilities: ["srv"], agent: "writer", budget: { maxTurns: 3 } },
        { task: "slow" },
      ]);
      expect(fake.cancelled).toEqual(["run-2", "run-2"]);
      expect(fake.waits.map((w) => w.runIds)).toEqual([["run-1"]]);
    }, T);

    it("waits and reads a result in the blocking form of the language", async () => {
      const { run } = rig();
      expect(await run(L.s["blocking"]!)).toEqual([{ state: "completed", text: "done: x" }]);
    }, T);

    it("has no agent() alias and refuses the options of the former backends", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["removed"]!)).toEqual([[false, false, false], "refused"]);
      expect(fake.starts).toHaveLength(0);
    }, T);

    it("passes scopes through for the gateway to decide and rejects with its refusal", async () => {
      const { fake, run } = rig({ ceiling: ["read"] });
      expect(await run(L.s["scopes"]!)).toEqual([{ code: "InvalidRequest" }, { ok: "run-2" }]);
      expect(fake.starts.map((s) => s["scopes"])).toEqual([["write"], ["read"]]);
    }, T);

    it("fails with a typed error and says so in tool.help when subagents are not available; completion() does not exist", async () => {
      const { fake, run } = rig({ ready: false });
      const out = (await run(L.s["unavailable"]!)) as Record<string, unknown>[];
      expect(out[0]).toMatchObject({ code: "UnsupportedCapability", rt: false, subagents: { depth: 0, startedInThisCell: 1 } });
      expect(String(out[0]!["help"])).toMatch(/subagent\(task.*unavailable \(subagents are off\)/);
      expect(String(out[0]!["helpSub"])).toMatch(/unavailable \(subagents are off\)/);
      expect(String(out[0]!["helpSub"])).toMatch(/end as cancelled when its execute call ends/);
      expect(String(out[0]!["completion"])).toMatch(/not available: CodeMCP has no model-completion capability/);
      expect(out[1]).toEqual({ completion: "absent" });
      expect(fake.runs).toHaveLength(0);
    }, T);

    it("refuses to start a subagent from a subagent's own cell without asking the gateway", async () => {
      const { fake, run } = rig();
      const out = await run(L.s["depth"]!, { env: envelope({ agentId: "run-9", attemptGeneration: 1, callerId: "tunnel:child" }) });
      expect(out[0]).toEqual({ code: "InvalidRequest" });
      expect(fake.starts).toHaveLength(0);
    }, T);

    it("rejects result() with Conflict before the end and when the run ended without one", async () => {
      const { run } = rig();
      expect(await run(L.s["early"]!)).toEqual(["Conflict", ["failed", "no_completion", false, "Conflict"]]);
    }, T);

    it("times out and aborts one wait without cancelling the run, and ends the call at the gateway", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["single"]!)).toEqual(["DeadlineExceeded", "Cancelled", "running"]);
      expect(fake.cancelled).toEqual([]);
      await until(() => fake.toolCancels >= 2, 5000);
    }, T);

    it("reports unknown, interrupted and failed as such, never as success, and starts nothing again", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["outcomes"]!)).toEqual([
        [[false, "unknown", "SubagentUnknown"], [false, "interrupted", "SubagentInterrupted"], [false, "failed", "SubagentFailed"]],
        [[false, true, "unknown"], [false, true, "interrupted"], [false, true, "failed"]],
        "unknown",
      ]);
      expect(fake.starts).toHaveLength(3);
    }, T);

    it("waits on several handles in order, reports a failed and a timed-out run as rows and never raises", async () => {
      const { fake, run } = rig();
      const [rows] = (await run(L.s["barrier"]!)) as Record<string, unknown>[][];
      expect(rows!.map((r) => r["id"])).toEqual(["run-1", "run-2", "run-3"]);
      expect(rows![0]).toMatchObject({ ok: true, state: "completed", text: "done: fast" });
      expect(rows![1]).toMatchObject({ ok: false, state: "failed", err: "SubagentFailed" });
      expect(rows![2]).toMatchObject({ ok: false, err: "DeadlineExceeded" });
      expect(fake.cancelled).toEqual([]);
    }, T);

    it("asks once for all runs and drops the ended ones before asking again, so it does not spin", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["stagger"]!)).toEqual([[true, true, true]]);
      expect(fake.waits.length).toBeLessThanOrEqual(3);
      expect(fake.waits[0]!.runIds).toEqual(["run-1", "run-2", "run-3"]);
      expect(fake.waits.at(-1)!.runIds).toEqual(["run-3"]);
    }, T);

    it("sees a run that ended although every turn to wait was taken until the deadline", async () => {
      const { run } = rig();
      expect(await run(L.s["separate"]!)).toEqual([["DeadlineExceeded", "DeadlineExceeded", "DeadlineExceeded", "completed"]]);
    }, T);

    it("reads long results one by one when they do not fit into one answer", async () => {
      const { run } = rig();
      expect(await run(L.s["large"]!)).toEqual([[[true, 100_000], [true, 100_000], [true, 100_000]]]);
    }, T);

    it("reads a result that an answer about several runs left out, and says why a run failed", async () => {
      const { run } = rig();
      expect(await run(L.s["omitted"]!)).toEqual([["done: left out", "the run ended as failed (provider_rate_limited): try again in 5 min", "try again in 5 min"]]);
    }, T);

    it("does not let one unknown id spoil the wait for the others", async () => {
      const { fake, r, run } = rig();
      const inner = r.gw.handler;
      r.gw.handler = (method, payload) => {
        if (payload["tool"] === "subagent_wait") fake.forget("run-1");
        return inner(method, payload);
      };
      expect(await run(L.s["forgotten"]!)).toEqual([[[false, "InvalidRequest"], [true, null]]]);
    }, T);

    it("aborts a wait cleanly and cancels the call that was in flight at the gateway", async () => {
      const { fake, run } = rig();
      const started = Date.now();
      const [v] = (await run(L.s["abort"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ err: "Cancelled", ok: false });
      expect(Date.now() - started).toBeLessThan(20_000);
      await until(() => fake.toolCancels >= 1, 5000);
    }, T);

    it("gives up on a start nobody approves when its signal aborts", async () => {
      const { fake, run } = rig({ hangStart: true });
      expect(await run(L.s["abortStart"]!)).toEqual(["Cancelled"]);
      await until(() => fake.toolCancels >= 1, 5000);
    }, T);

    it("runs pool jobs with the concurrency bound, in labelled order, with a result row each", async () => {
      const { run } = rig();
      const [v] = (await run(L.s["pool"]!)) as Record<string, unknown>[];
      expect(v).toEqual({ peak: 2, values: [0, 2, 4, 6, 8], labels: ["job0", "job1", "job2", "job3", "job4"], ok: true });
    }, T);

    it("joins a pool of any size, one row per job in submission order", async () => {
      const { run } = rig();
      expect(await run(L.s["bigPool"]!)).toEqual([Array.from({ length: 200 }, (_, n) => n), true]);
    }, T);

    it("runs a dependent job once in a pool that has seen more than a thousand jobs", async () => {
      const { run } = rig();
      expect(await run(L.s["hugePool"]!)).toEqual([[["y", "x"], "done", 0]]);
    }, T);

    it.skipIf(L.s["failsAtOnce"] === undefined)("runs a job once although one that became ready with it failed at once", async () => {
      const { run } = rig();
      expect(await run(L.s["failsAtOnce"]!)).toEqual([[["bad", "next"], 0]]);
    }, T);

    it("keeps to 3 waits at a time in the cell after one that was stopped while it waited", async () => {
      const { fake, r, run } = rig();
      const inner = r.gw.handler;
      let stoppedCell = true;
      let waiting = 0;
      let most = 0;
      r.gw.handler = async (method, payload) => {
        if (payload["tool"] !== "subagent_wait" || stoppedCell) return inner(method, payload);
        most = Math.max(most, ++waiting);
        try {
          return await inner(method, payload);
        } finally {
          waiting--;
        }
      };
      const e = envelope();
      const ac = new AbortController();
      const stopped = r.run(L.language, L.head + L.s["stoppedWaits"]!, { env: e, sessionId: "s", signal: ac.signal });
      await until(() => fake.waits.length === 3, 30_000);
      ac.abort();
      expect(await stopped).toMatchObject({ state: "cancelled", stateLost: false });
      stoppedCell = false;
      expect(await run(L.s["eightWaits"]!, { env: e, sessionId: "s" })).toEqual([Array.from({ length: 8 }, () => "completed")]);
      expect(most).toBe(3);
    }, T);

    it("passes every option of a pool's subagent on to the gateway and refuses the ones it does not know", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["poolOptions"]!)).toEqual(["refused", "refused", [true]]);
      expect(fake.starts).toEqual([{ task: "task", title: "T", workload: "light", model: "ep/m", effort: "low", scopes: ["read"], policy: { paths: { deny: ["secret/**"] }, tools: { deny: ["x"] } }, capabilities: ["srv"], agent: "writer", budget: { maxTurns: 3 } }]);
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

    it.each([2, 9])("limits subagent jobs to what the gateway runs at once (%i), and to 4", async (maxRunning) => {
      const { fake, run } = rig({ maxRunning });
      const [v] = (await run(L.s["subPool"]!)) as { ok: boolean[]; out: string[] }[];
      expect(v!.ok).toEqual([true, true, true, true, true]);
      expect(v!.out).toEqual(["done: task 0", "done: task 1", "done: task 2", "done: task 3", "done: task 4"]);
      expect(fake.maxWorking).toBeLessThanOrEqual(Math.min(4, maxRunning));
      expect(fake.maxWorking).toBeGreaterThanOrEqual(2);
      expect(fake.starts.map((s) => s["title"]).sort()).toEqual(["T0", "T1", "T2", "T3", "T4"]);
    }, T);

    it("fails a subagent job whose outcome is unknown and does not start it again", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["subPoolBad"]!)).toEqual([{ ok: false, err: "SubagentUnknown" }]);
      expect(fake.starts).toHaveLength(1);
    }, T);

    it("reports a subagent job as failed with the typed error when subagents are not available", async () => {
      const { fake, run } = rig({ ready: false });
      expect(await run(L.s["subPoolBad"]!)).toEqual([{ ok: false, err: "UnsupportedCapability" }]);
      expect(fake.starts).toHaveLength(0);
    }, T);

    it("cancels the run of a subagent job when its pool is cancelled", async () => {
      const { fake, run } = rig();
      expect(await run(L.s["subPoolCancel"]!)).toEqual(["cancelled"]);
      expect(fake.cancelled).toEqual(["run-1"]);
    }, T);

    it("times out and cancels cleanly while a start waits for an approval nobody answers (no executor lock is held)", async () => {
      const { fake, r, run } = rig({ hangStart: true });
      const [v] = (await run(L.s["hangStart"]!)) as Record<string, unknown>[];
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
      fakeSubagents(r.gw);
      const e = envelope();
      const first = await r.run("py", PY_HEAD + LANGS[0]!.s["keepAcrossReset"]!, { env: e, sessionId: "s", timeoutMs: 60_000 });
      expect(first.state).toBe("completed");
      // A reset that keeps a reference alive outside the user's globals: the generation, not the namespace, ends the handle.
      const sel = { runtime: "python" as const, sessionId: "s", rootUri: r.work };
      await r.m.reset(e, sel);
      const after = await r.run("py", PY_HEAD + LANGS[0]!.s["useAfterReset"]!, { env: e, sessionId: "s", timeoutMs: 60_000 });
      expect(after.state).toBe("completed");
      expect(lines(after.stdout)).toEqual([{ code: "Cancelled" }]);
    } finally {
      await r.cleanup();
    }
  }, T);
});
