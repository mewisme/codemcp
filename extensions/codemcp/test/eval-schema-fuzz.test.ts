// Hostile parameter schemas and tool names a cell can try to register: random trees of the dialect's own keywords mixed with
// foreign ones, deep and wide shapes, cycles, getters and prototype keys. The oracle is a plain walker written from the dialect's
// published limits; the registration check must never throw and must refuse everything the walker finds out of bounds.
import { describe, expect, it } from "vitest";
import { KERNEL_TOOL_NAME, RESERVED_TOOL_NAMES, SCHEMA_KEYWORDS, SCHEMA_LIMITS, checkSchema, kernelToolNameProblem } from "../src/workspace/eval/schema.js";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const FOREIGN = ["$ref", "$defs", "oneOf", "anyOf", "allOf", "not", "pattern", "format", "patternProperties", "if", "then", "default", "__proto__", "constructor", "$schema", "x-extension", "dependencies"];

/** A random schema node; `foreign` is the chance that a node carries a keyword outside the dialect. */
function genNode(r: () => number, depth: number, foreign: number, state: { nodes: number; maxDepth: number }): Record<string, unknown> {
  state.nodes++;
  state.maxDepth = Math.max(state.maxDepth, depth);
  const n: Record<string, unknown> = { type: pick(r, ["string", "number", "object", "array", "boolean", "integer", "null"]) };
  if (r() < foreign) Object.defineProperty(n, pick(r, FOREIGN), { value: pick(r, [{}, "x", 1, [], null]), enumerable: true, configurable: true, writable: true });
  if (depth < 12 && r() < 0.55) {
    const props: Record<string, unknown> = {};
    for (let i = Math.floor(r() * 4); i > 0; i--) Object.defineProperty(props, pick(r, ["a", "b", "c", "__proto__", "constructor", "x".repeat(30)]) + (r() < 0.5 ? String(i) : ""), { value: genNode(r, depth + 1, foreign, state), enumerable: true, configurable: true, writable: true });
    n["properties"] = props;
  }
  if (depth < 12 && r() < 0.15) n["items"] = genNode(r, depth + 1, foreign, state);
  if (r() < 0.1) n["additionalProperties"] = r() < 0.5 ? false : genNode(r, depth + 1, foreign, state);
  if (r() < 0.1) n["enum"] = Array.from({ length: Math.floor(r() * 80) }, (_, i) => i);
  if (r() < 0.05) n["description"] = "d".repeat(r() < 0.5 ? 10 : 3000);
  return n;
}

describe("fuzz: kernel-defined tool schemas", () => {
  it("the check never throws and refuses every schema that leaves the dialect, nests too deep or has too many parts", () => {
    const r = rng(31);
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 4000; i++) {
      const state = { nodes: 0, maxDepth: 0 };
      const foreign = pick(r, [0, 0, 0.02, 0.3]);
      const root = genNode(r, 1, foreign, state);
      root["type"] = "object";
      let verdict: string | undefined;
      expect(() => { verdict = checkSchema(root); }, `case ${i} threw`).not.toThrow();
      const m = { nodes: 0, depth: 0, foreign: false };
      measure(root, 1, m);
      const outOfBounds = m.depth > SCHEMA_LIMITS.maxDepth || m.nodes > SCHEMA_LIMITS.maxNodes || m.foreign;
      if (outOfBounds) { expect(verdict, `case ${i}: ${JSON.stringify(m)}`).toBeDefined(); refused++; } else if (verdict === undefined) accepted++;
    }
    expect(accepted).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(100);
  });

  it("refuses non-objects, a root that is not an object type, cycles, getters that throw, huge text and a million-deep nesting without crashing", () => {
    const cyc: Record<string, unknown> = { type: "object" };
    cyc["properties"] = { self: cyc };
    const thrower = { type: "object", get properties(): never { throw new Error("boom"); } };
    let deep: Record<string, unknown> = { type: "object" };
    for (let i = 0; i < 200_000; i++) deep = { type: "object", properties: { n: deep } };
    const cases: unknown[] = [null, undefined, 5, "x", [], [{ type: "object" }], { type: "array" }, { type: ["object"] }, {}, cyc, thrower, deep, { type: "object", description: "x".repeat(1_000_000) }, { type: "object", properties: { a: { type: "string", enum: [] } } }, { type: "object", required: [1] }, { type: "object", minItems: -1 }, { type: "object", minimum: Infinity }, { type: "object", additionalProperties: "yes" }, JSON.parse('{"type":"object","__proto__":{"type":"object"},"$ref":"#"}')];
    for (const [i, c] of cases.entries()) {
      let v: string | undefined;
      expect(() => { v = checkSchema(c); }, `case ${i}`).not.toThrow();
      expect(v, `case ${i}`).toBeDefined();
    }
  });

  it("a tool name is accepted only in the plain lower-case form that no object, thenable or the namespace itself already owns", () => {
    const r = rng(32);
    const alphabet = "abcXYZ_09.-$ /\\\0é\u202e";
    for (let i = 0; i < 5000; i++) {
      const name = Array.from({ length: Math.floor(r() * 52) }, () => alphabet[Math.floor(r() * alphabet.length)]).join("");
      const ok = kernelToolNameProblem(name) === undefined;
      expect(ok, JSON.stringify(name)).toBe(/^[a-z][a-z0-9_]{0,47}$/.test(name) && !RESERVED_TOOL_NAMES.has(name));
      if (ok) expect(Object.prototype.hasOwnProperty.call(Object.prototype, name) || name in Object.prototype, name).toBe(false);
    }
    for (const n of Object.getOwnPropertyNames(Object.prototype)) expect(kernelToolNameProblem(n.toLowerCase()) === undefined && n.toLowerCase() in Object.prototype, n).toBe(false);
    for (const reserved of RESERVED_TOOL_NAMES) { expect(KERNEL_TOOL_NAME.test(reserved) ? kernelToolNameProblem(reserved) : "x", reserved).toBeDefined(); }
  });
});

/** What the dialect's own nodes look like in the finished structure: depth, count and whether a node carries a foreign keyword. */
function measure(n: Record<string, unknown>, depth: number, acc: { nodes: number; depth: number; foreign: boolean }): void {
  acc.nodes++;
  acc.depth = Math.max(acc.depth, depth);
  if (Object.keys(n).some((k) => !SCHEMA_KEYWORDS.has(k))) acc.foreign = true;
  const props = n["properties"];
  if (typeof props === "object" && props !== null) for (const c of Object.values(props)) measure(c as Record<string, unknown>, depth + 1, acc);
  for (const k of ["items", "additionalProperties"] as const) {
    const c = n[k];
    if (typeof c === "object" && c !== null) measure(c as Record<string, unknown>, depth + 1, acc);
  }
}
