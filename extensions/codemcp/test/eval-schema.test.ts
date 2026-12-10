// The bounded JSON Schema dialect of kernel-defined tools: one fixture, three implementations (the host's registration check and the
// argument validators inside the Python and the Bun kernels) that must give the same verdicts.
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { checkSchema, kernelToolNameProblem } from "../src/workspace/eval/schema.js";
import { BUN_PATH, realRig, type RealRig } from "./support/eval-real.js";

interface Fixture {
  registration: { name: string; schema: unknown; ok: boolean; many?: number; deepen?: number; big?: number }[];
  values: { name: string; schema: Record<string, unknown>; value: Record<string, unknown>; valid: boolean }[];
}
const fx = JSON.parse(readFileSync(new URL("./fixtures/eval-schema-cases.json", import.meta.url), "utf8")) as Fixture;
const T = 90_000;

function expand(c: Fixture["registration"][number]): unknown {
  const s = structuredClone(c.schema) as Record<string, unknown>;
  if (c.many !== undefined) s["properties"] = Object.fromEntries(Array.from({ length: c.many }, (_, i) => [`p${i}`, { type: "string" }]));
  if (c.big !== undefined) s["description"] = "x".repeat(c.big);
  if (c.deepen !== undefined) {
    let cur = s;
    for (let i = 0; i < c.deepen; i++) {
      const next: Record<string, unknown> = { type: "object" };
      cur["properties"] = { n: next };
      cur = next;
    }
  }
  return s;
}

describe("registration of a kernel-defined tool", () => {
  for (const c of fx.registration) {
    it(`${c.ok ? "accepts" : "refuses"}: ${c.name}`, () => {
      expect(checkSchema(expand(c)) === undefined).toBe(c.ok);
    });
  }

  it("accepts only plain lower-case names that do not collide with objects' own properties", () => {
    for (const ok of ["add", "my_tool_2", "a"]) expect(kernelToolNameProblem(ok), ok).toBeUndefined();
    for (const bad of ["__proto__", "constructor", "prototype", "then", "list", "help", "call", "Add", "a.b", "a-b", "", "x".repeat(49), "2fast", "_x", 7, null]) expect(kernelToolNameProblem(bad), String(bad)).toBeDefined();
  });
});

const KERNELS = [
  {
    name: "python",
    language: "py" as const,
    skip: false,
    code: (cases: string) =>
      `import json\ncases = json.loads(${JSON.stringify(cases)})\nout = []\nfor i, c in enumerate(cases):\n    name = 't%d' % i\n    tool(lambda **k: 'ok', name=name, parameters=c['schema'])\n    try:\n        await tool.call(name, c['value'])\n        out.append('ok')\n    except ToolError as e:\n        out.append(e.code)\n    tool.remove(name)\nprint(json.dumps(out))`,
  },
  {
    name: "bun",
    language: "js" as const,
    skip: !BUN_PATH,
    code: (cases: string) =>
      `const cases = JSON.parse(${JSON.stringify(cases)});\nconst out = [];\nfor (let i = 0; i < cases.length; i++) {\n  const name = 't' + i;\n  await tool(() => 'ok', { name, parameters: cases[i].schema });\n  try { await tool.call(name, cases[i].value); out.push('ok'); } catch (e) { out.push(e.code); }\n  await tool.remove(name);\n}\nconsole.log(JSON.stringify(out));`,
  },
];

for (const K of KERNELS) {
  describe.skipIf(K.skip)(`the argument validator in the ${K.name} kernel`, () => {
    let rig: RealRig | undefined;
    afterAll(async () => rig?.cleanup(), T * 2);

    it("gives the verdicts of the shared fixture", async () => {
      rig = realRig({ runtimes: [K.name === "python" ? "python" : "bun"] });
      rig.gw.handler = (method) => (method === "eval.toolList" ? Promise.resolve({ tools: [{ name: "read_file", category: "read", description: "r" }] }) : Promise.reject(new ProtocolError("InvalidRequest", "unused")));
      const out = await rig.run(K.language, K.code(JSON.stringify(fx.values)));
      expect(out.state, out.error?.message).toBe("completed");
      const verdicts = JSON.parse(out.stdout.trim()) as string[];
      expect(verdicts).toHaveLength(fx.values.length);
      for (const [i, c] of fx.values.entries()) expect(verdicts[i], c.name).toBe(c.valid ? "ok" : "InvalidArguments");
    }, T);
  });
}
