// What a cell reports must never cost the session its kernel: oversized or deeply nested messages, errors and data are cut, and values
// a JSON number cannot hold keep their digits. Real CPython and real Bun behind the real manager.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { narrate } from "../src/workspace/eval/tools.js";
import { answer, BUN_PATH, realRig, type RealRig } from "./support/eval-real.js";
import { writeWheel } from "./support/eval-python.js";

const T = 90_000;
const HUGE = 3 * 1024 * 1024;
const rigs: RealRig[] = [];
const rig = (runtime: "python" | "bun"): RealRig => {
  const r = realRig({ runtimes: [runtime] });
  rigs.push(r);
  return r;
};
afterAll(async () => {
  await Promise.all(rigs.map((r) => r.cleanup()));
}, T);

const LANGS = [
  {
    name: "python",
    language: "py" as const,
    runtime: "python" as const,
    skip: false,
    keep: "kept = 7",
    kept: "print(kept)",
    log: `log("m" * ${HUGE})`,
    phase: `phase("p" * ${HUGE})`,
    logData: `log("big data", {"a": "d" * ${HUGE}})`,
    deepData: "v = []\nfor _ in range(60):\n    v = [v]\nlog('deep data', v)\nw = []\nfor _ in range(100000):\n    w = [w]\nlog('deeper data', w)",
    error: `raise ValueError("e" * ${HUGE})`,
    errorName: "ValueError",
  },
  {
    name: "bun",
    language: "js" as const,
    runtime: "bun" as const,
    skip: !BUN_PATH,
    keep: "var kept = 7;",
    kept: "console.log(kept)",
    log: `log("m".repeat(${HUGE}))`,
    phase: `phase("p".repeat(${HUGE}))`,
    logData: `log("big data", { a: "d".repeat(${HUGE}) })`,
    deepData: "let v = [];\nfor (let i = 0; i < 60; i++) v = [v];\nlog('deep data', v);",
    error: `throw new RangeError("e".repeat(${HUGE}))`,
    errorName: "RangeError",
  },
];

for (const L of LANGS) {
  describe.skipIf(L.skip)(`oversized reports of a ${L.name} cell`, () => {
    it("cuts huge log, phase and error texts and huge or deeply nested log data, and keeps the globals", async () => {
      const r = rig(L.runtime);
      await r.run(L.language, L.keep);
      for (const [code, note] of [[L.log, { op: "log", message: "m".repeat(500) }], [L.phase, { op: "phase", message: "p".repeat(500) }]] as const) {
        const out = await r.run(L.language, code);
        expect(out.state, out.error?.message).toBe("completed");
        expect(out.notes).toEqual([note]);
      }
      for (const code of [L.logData, L.deepData]) { // the data is cut with its message at 500 characters
        const out = await r.run(L.language, code);
        expect(out.state, out.error?.message).toBe("completed");
        expect(out.notes?.[0]?.message).toMatch(/^(big|deep) data( .{1,491})?$/);
      }
      const failed = await r.run(L.language, L.error);
      expect(failed).toMatchObject({ state: "failed", stateLost: false, error: { name: L.errorName } });
      expect(failed.error!.message).toMatch(/^e{4000}$/);
      const after = await r.run(L.language, L.kept);
      expect(after).toMatchObject({ state: "completed", stateLost: false, stdout: "7\n" });
    }, T);
  });
}

describe.skipIf(!BUN_PATH)("displays of a bun cell near the frame limit", () => {
  it("drops a display that is only too large in bytes instead of ending the kernel", async () => {
    const r = rig("bun");
    const out = await r.run("js", "var kept = 1;\ndisplay.text('\u4f60'.repeat(450_000));");
    expect(out.state, out.error?.message).toBe("completed");
    expect(out.stderr).toMatch(/display of type text dropped/);
    expect((await r.run("js", "console.log(kept)")).stdout).toBe("1\n");
  }, T);
});

describe("integers a JSON number cannot hold", () => {
  const big = 2n ** 60n + 1n;

  it("keep every digit when a python cell shows them", async () => {
    const r = rig("python");
    const shown = await r.run("py", `{"id": 2**60 + 1, "small": 2**53 - 1, "in": [-(2**60 + 1), 5], "ok": True}`);
    expect(shown.displays[0]).toMatchObject({ type: "json", data: { id: String(big), small: Number.MAX_SAFE_INTEGER, in: [String(-big), 5], ok: true } });
    const json = await r.run("py", "display_json([2**60 + 1])\ndisplay_table([{'id': 2**60 + 1, 'n': 1}])");
    expect(json.displays[0]!.data).toEqual([String(big)]);
    expect((json.displays[1]!.data as { rows: unknown }).rows).toEqual([[String(big), 1]]);
  }, T);

  it("are refused as tool arguments of a python cell instead of being rounded, and strings pass", async () => {
    const r = rig("python");
    r.gw.handler = () => Promise.resolve(answer("ok"));
    const out = await r.run("py", `try:\n    await tool.read_file(path="a", id=2**60 + 1)\n    print("SENT")\nexcept ToolError as e:\n    print(e.code, "string" in e.message)\nprint((await tool.read_file(path="a", id=2**53 - 1, text=str(2**60 + 1))).text)`);
    expect(out.stdout).toBe("InvalidRequest True\nok\n");
    expect(r.gw.calls().map((c) => c.payload["args"])).toEqual([{ path: "a", id: Number.MAX_SAFE_INTEGER, text: String(big) }]);
  }, T);
});

describe("%pip in the result of a cell", () => {
  it("returns what a query prints as output and what an install says as notes", async () => {
    const r = rig("python");
    const wheels = join(r.root, "wheels");
    mkdirSync(wheels);
    writeWheel(wheels, "cmresultpkg", "1.2.3", "VALUE = 1\n");
    const installed = await r.run("py", `log("before")\n%pip install --no-index --find-links "${wheels.replace(/\\/g, "/")}" cmresultpkg`);
    expect(installed.state, installed.error?.message).toBe("completed");
    expect(installed.notes?.[0]).toEqual({ op: "log", message: "before" });
    expect(installed.notes?.some((n) => n.op === "install" && /Successfully installed cmresultpkg-1\.2\.3/.test(n.message))).toBe(true);
    expect(narrate(installed)).toContain("Successfully installed cmresultpkg");
    const listed = await r.run("py", "%pip list");
    expect(listed.stdout).toMatch(/cmresultpkg\s+1\.2\.3/);
    expect((await r.run("py", "%pip freeze")).stdout).toContain("cmresultpkg");
  }, T);
});
