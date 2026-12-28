// Real NAPI module tests: loads the actual Rust addon built by `pnpm build:rust`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@codemcp/protocol";
import { loadNative } from "../src/workspace/native.js";

const here = dirname(fileURLToPath(import.meta.url));
const extPath = resolve(here, "..");
const version = (JSON.parse(readFileSync(join(extPath, "package.json"), "utf8")) as { version: string }).version;
const ID = { componentVersion: version, protocolVersion: PROTOCOL_VERSION };
const nodeRequire = createRequire(import.meta.url);
const deps = { load: (f: string) => nodeRequire(f) as unknown, platform: process.platform, arch: process.arch };
const storage = () => mkdtempSync(join(tmpdir(), "cm-native-real-"));

beforeAll(() => {
  if (!existsSync(join(extPath, "native", `${process.platform}-${process.arch}.node`))) {
    throw new Error("native module missing: run `pnpm build:rust` first");
  }
});

describe("native module (real Rust)", () => {
  it("loads, reports matching build info and runs async work", async () => {
    const r = loadNative(extPath, storage(), ID, deps);
    expect(r.state).toMatchObject({ state: "loaded", version });
    expect(r.api?.nativeInfo()).toMatchObject({ version, protocolVersion: PROTOCOL_VERSION });
    expect(await r.api?.echoAsync("hello")).toBe("hello");
  });

  it("classifies every shared fixture exactly like the TypeScript and Rust parsers", () => {
    const api = loadNative(extPath, storage(), ID, deps).api;
    expect(api).toBeDefined();
    const cases = JSON.parse(readFileSync(resolve(extPath, "../../packages/protocol/fixtures/cases.json"), "utf8")) as { name: string; raw: string; expect: string }[];
    for (const c of cases) {
      let got = "ok";
      try { api?.validateEnvelope(c.raw); } catch (e) { got = (JSON.parse((e as Error).message) as { code: string }).code; }
      expect(got, c.name).toBe(c.expect);
    }
  });

  it("finds a regular expression at the column a literal search gives, counted in UTF-16 units", () => {
    const text = "plain\r\nlet \u{1f600} = needle;\r\n\u00e9 needle\r\n";
    const { RegexSearch } = loadNative(extPath, storage(), ID, deps).api!;
    const found = JSON.parse(new RegexSearch("need[l]e", false).scan(text, 10)) as { line: number; column: number }[];
    const literal = text.split(/\r?\n/).flatMap((l, i) => (l.includes("needle") ? [{ line: i + 1, column: l.indexOf("needle") + 1 }] : []));
    expect(found.map(({ line, column }) => ({ line, column }))).toEqual(literal);
  });

  describe("path policy", () => {
    const LAYERS = JSON.stringify([{ read: ["src/**/*.ts"], write: ["src/**/*.ts"], deny: [".env"] }]);
    const policy = (caseInsensitive: boolean) => new (loadNative(extPath, storage(), ID, deps).api!.PathPolicy!)(LAYERS, caseInsensitive, false);

    it("names the class of a refusal, never the pattern", () => {
      const p = policy(false);
      expect(p.check("write", "src/a.ts").allow).toBe(true);
      expect(p.check("read", ".env")).toMatchObject({ allow: false, reason: "denied" });
      expect(p.check("write", "docs/a.md")).toMatchObject({ allow: false, reason: "notAllowed" });
      expect(p.check("read", "../x")).toMatchObject({ allow: false, reason: "invalidPath" });
    });

    it("prunes directories and folds case on request", () => {
      const p = policy(true);
      expect(p.mayDescend("list", "src/deep")).toBe(true);
      expect(p.mayDescend("list", "docs")).toBe(false);
      expect(p.check("read", "SRC/A.TS").allow).toBe(true);
      expect(policy(false).check("read", "SRC/A.TS").allow).toBe(false);
    });

    it("refuses unknown operations and layers it cannot compile", () => {
      const { PathPolicy } = loadNative(extPath, storage(), ID, deps).api!;
      expect(() => policy(false).check("delete" as "read", "src/a.ts")).toThrow(/InvalidRequest/);
      expect(() => new PathPolicy!("{}", false, false)).toThrow(/InvalidRequest/);
      expect(() => new PathPolicy!(JSON.stringify([{ read: ["a/../b"] }]), false, false)).toThrow(/InvalidRequest/);
    });
  });

  it("condenses the output of one command and keeps that of a pipe whole", () => {
    const { minimizeOutput } = loadNative(extPath, storage(), ID, deps).api!;
    const progress = `${Array.from({ length: 80 }, (_, i) => `   Compiling crate-${i} v0.1.${i} (/work/crate-${i})\n`).join("")}    Finished \`dev\` profile [unoptimized] target(s) in 3.21s\n`;
    const r = minimizeOutput!("cargo build", progress, 0);
    expect(r.changed).toBe(true);
    expect(r.text.length).toBeLessThan(progress.length / 4);
    expect(minimizeOutput!("cargo build | tee log", progress, 0)).toMatchObject({ changed: false, text: progress });
  });

  it("refuses to load against a different extension version", () => {
    expect(loadNative(extPath, storage(), { ...ID, componentVersion: "9.9.9" }, deps).state.state).toBe("unavailable");
  });

  it("never maps a truncated binary: it is rejected against its integrity record before anything is loaded", () => {
    // Loading a truncated shared library can kill the process (SIGBUS on Linux), so the check happens first.
    const file = `${process.platform}-${process.arch}.node`;
    const root = mkdtempSync(join(tmpdir(), "cm-corrupt-"));
    mkdirSync(join(root, "native"), { recursive: true });
    writeFileSync(join(root, "native", file), readFileSync(join(extPath, "native", file)).subarray(0, 2048));
    writeFileSync(join(root, "native", `${file}.sha256`), readFileSync(join(extPath, "native", `${file}.sha256`)));
    let loads = 0;
    const r = loadNative(root, storage(), ID, { ...deps, load: (f) => { loads++; return deps.load(f); } });
    expect(r.state.state).toBe("unavailable");
    expect(r.state.reason).toContain("integrity record");
    expect(r.state.reason).not.toMatch(/[A-Za-z]:\\|\/tmp\//);
    expect(loads, "the damaged file was never handed to the loader").toBe(0);
  });
});
