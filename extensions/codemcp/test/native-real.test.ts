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
