import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadNative, type NativeApi } from "../src/workspace/native.js";

const ID = { componentVersion: "0.1.0", protocolVersion: 1 };
const nodeRequire = createRequire(import.meta.url);
const real = { load: (f: string) => nodeRequire(f) as unknown, platform: process.platform, arch: process.arch };

function ext(withBinary: Buffer | undefined) {
  const root = mkdtempSync(join(tmpdir(), "cm-native-"));
  const extPath = join(root, "ext");
  mkdirSync(join(extPath, "native"), { recursive: true });
  if (withBinary) writeFileSync(join(extPath, "native", `${process.platform}-${process.arch}.node`), withBinary);
  return { extPath, storage: join(root, "storage") };
}

const fakeApi = (version: string, protocolVersion = 1): NativeApi => ({
  nativeInfo: () => ({ version, protocolVersion, target: "t" }),
  validateEnvelope: (r) => r,
  echoAsync: async (v) => v,
  MemoryStore: class { call(): string { return "{}"; } close(): void {} } as unknown as NativeApi["MemoryStore"],
  AgentEngine: class {} as unknown as NativeApi["AgentEngine"],
  RegexSearch: class {} as unknown as NativeApi["RegexSearch"],
  astLanguageForPath: () => null,
  astSearch: () => { throw new Error("unused"); },
  astOutline: () => { throw new Error("unused"); },
  vcsParseDiff: () => "[]",
  isolationCreate: () => "{}",
  isolationReset: () => undefined,
  isolationApply: () => "[]",
  isolationRemove: () => undefined,
      vcsSelectPatch: () => "",
      vcsValidateMessage: () => "[]",
      vcsOrderGroups: () => "{}",
      vcsForbiddenPath: () => null,
      astResolveLanguage: () => null,
      astSetGrammarDir: () => undefined,
  astGrammarStatus: () => "{}",
  astGrammarInstall: () => "{}",
  astRewrite: () => { throw new Error("unused"); },
  editAnchoredView: () => "",
  editRevision: () => "",
  editDiff: () => "",
  editApplyAnchored: () => { throw new Error("unused"); },
});

describe("loadNative (real dlopen failures; fake loader only for version cases)", () => {
  it("degrades when the platform binary is missing", () => {
    const e = ext(undefined);
    expect(loadNative(e.extPath, e.storage, ID, real).state).toMatchObject({ state: "unavailable", reason: expect.stringContaining("no native module") });
  });

  it("degrades (never throws) on a corrupt binary and the reason has no absolute path", () => {
    const e = ext(Buffer.from("MZ definitely not a native addon"));
    const r = loadNative(e.extPath, e.storage, ID, real);
    expect(r.api).toBeUndefined();
    expect(r.state.state).toBe("unavailable");
    expect(r.state.reason).not.toMatch(/[A-Za-z]:\\|\/tmp\/|\/home\/|Users/);
  });

  it("rejects a module built for a different version", () => {
    const e = ext(Buffer.from("x"));
    const r = loadNative(e.extPath, e.storage, ID, { ...real, load: () => fakeApi("0.9.9") });
    expect(r.state).toMatchObject({ state: "unavailable", reason: expect.stringContaining("build mismatch") });
    const p = loadNative(e.extPath, e.storage, ID, { ...real, load: () => fakeApi("0.1.0", 2) });
    expect(p.state.state).toBe("unavailable");
  });

  it("accepts a matching module, stages it content-addressed and prunes stale copies", () => {
    const e = ext(Buffer.from("one"));
    const first = loadNative(e.extPath, e.storage, ID, { ...real, load: () => fakeApi("0.1.0") });
    expect(first.state).toMatchObject({ state: "loaded", version: "0.1.0" });
    writeFileSync(join(e.extPath, "native", `${process.platform}-${process.arch}.node`), Buffer.from("two"));
    loadNative(e.extPath, e.storage, ID, { ...real, load: () => fakeApi("0.1.0") });
    expect(readdirSync(e.storage).filter((f) => f.endsWith(".node"))).toHaveLength(1);
  });

  it("rejects a module with the wrong interface", () => {
    const e = ext(Buffer.from("x"));
    expect(loadNative(e.extPath, e.storage, ID, { ...real, load: () => ({}) }).state.state).toBe("unavailable");
  });
});
