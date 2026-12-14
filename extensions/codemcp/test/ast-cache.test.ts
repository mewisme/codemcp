// The NAPI parse cache must give the answers of the uncached module functions, bounded and resettable.
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@codemcp/protocol";
import { astOf } from "../src/workspace/ast.js";
import { loadNative } from "../src/workspace/native.js";

const here = dirname(fileURLToPath(import.meta.url));
const api = loadNative(resolve(here, ".."), join(tmpdir(), "cm-astcache-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;

const src = (n: number): string => Array.from({ length: n }, (_, i) => `export function f${i}(a: number) {\r\n  return old(${i}, a) + old(a, "é😀");\r\n}\r\n`).join("");

describe.skipIf(api?.AstCache === undefined)("native AstCache", () => {
  it("returns exactly what the uncached functions return, warm or cold, and counts hits", () => {
    const cache = new api!.AstCache!(8, 8 * 1024 * 1024);
    const cached = astOf(api, cache)!;
    const plain = astOf(api)!;
    const s = src(50);
    for (let i = 0; i < 3; i++) {
      expect(JSON.parse(cached.search("typescript", s, "old($A, $B)", 100, 300, "0:a.ts"))).toEqual(JSON.parse(plain.search("typescript", s, "old($A, $B)", 100, 300)));
      expect(JSON.parse(cached.outline("typescript", s, 100, "0:a.ts"))).toEqual(JSON.parse(plain.outline("typescript", s, 100)));
      expect(JSON.parse(cached.rewrite("typescript", s, "old($A, $B)", "next($B, $A)", 100, "0:a.ts"))).toEqual(JSON.parse(plain.rewrite("typescript", s, "old($A, $B)", "next($B, $A)", 100)));
    }
    const st = JSON.parse(cache.stats()) as { hits: number; parses: number; entries: number };
    expect(st.parses).toBe(1);
    expect(st.hits).toBe(8);
    cache.reset();
    expect(JSON.parse(cache.stats())).toMatchObject({ entries: 0, retainedBytes: 0 });
  });

  it("never answers from a previous text of the same path and keeps its entry bound", () => {
    const cache = new api!.AstCache!(4, 2 * 1024 * 1024);
    for (let i = 0; i < 40; i++) {
      const text = `function g() { old(${i}); }\n${"// pad\n".repeat(1000 + i)}`;
      const r = JSON.parse(cache.search("javascript", text, "old($A)", 10, 100, "0:same.js")) as { matches: { captures: { A: { text: string } } }[] };
      expect(r.matches[0]!.captures.A.text).toBe(String(i));
    }
    expect((JSON.parse(cache.stats()) as { entries: number }).entries).toBeLessThanOrEqual(4);
  });

  it("reports errors the way the module functions do, without source text", () => {
    const cache = new api!.AstCache!(4, 2 * 1024 * 1024);
    expect(() => cache.search("typescript", "let x = 1;", "function (", 10, 100)).toThrowError(/InvalidRequest/);
    expect(() => cache.search("klingon", "x", "x", 10, 100)).toThrowError(/UnsupportedCapability/);
  });
});
