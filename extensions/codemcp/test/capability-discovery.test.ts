// Passive discovery over real directories, including hostile ones.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPayload, MAX_PAYLOAD_BYTES } from "../src/ui/capability-sync.js";
import { discoverSources, type DiscoveryRoot } from "../src/workspace/capabilities/discovery.js";
import { globalConfigDir } from "../src/workspace/capabilities/layout.js";

let base: string;
const write = (path: string, content: string | Uint8Array): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const at = (...p: string[]): string => join(base, ...p);
const roots = (...names: string[]): DiscoveryRoot[] => names.map((name, index) => ({ index, name, path: at(name) }));
const canLinkFiles = (() => {
  const d = mkdtempSync(join(tmpdir(), "cm-link-"));
  try {
    writeFileSync(join(d, "a"), "");
    symlinkSync(join(d, "a"), join(d, "b"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-disc-"));
  write(at("outside", "mcp.json"), "OUTSIDE SECRET");
  write(at("outside", "leak.md"), "OUTSIDE SECRET");
  write(at("p1", ".agents", "mcp.json"), "\uFEFF{\"schemaVersion\":1}");
  write(at("p1", ".cm", "capabilities.json"), "{}");
  write(at("p1", ".cm", "rules", "a.md"), "rule");
  write(at("p1", ".cm", "rules", "a.exe"), "binary");
  write(at("p1", ".cm", "config.json"), "not ours");
  write(at("p1", ".env"), "TOKEN=1");
  write(at("p2", ".agents", "mcp.json"), "x".repeat(300 * 1024));
  write(at("p2", ".cm", "mcp.json"), new Uint8Array([0xff, 0xfe, 0x00]));
  for (let i = 0; i < 70; i++) write(at("p2", ".agents", "prompts", `p${String(i).padStart(3, "0")}.md`), "p");
  // `.cm` of p3 leaves the root; so does the rules directory of p4.
  mkdirSync(at("p3"));
  symlinkSync(at("outside"), at("p3", ".cm"), "junction");
  mkdirSync(at("p4", ".agents"), { recursive: true });
  symlinkSync(at("outside"), at("p4", ".agents", "rules"), "junction");
  write(at("home", ".cm", "mcp.json"), "{}");
  write(at("home", ".cm", "config.json"), "another product");
  write(at("home", ".cm", "workspaces.json"), "another product");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("discoverSources", () => {
  it("reads only our names, global first, with the text's own digest", async () => {
    const out = await discoverSources(roots("p1"), globalConfigDir({}, at("home")));
    expect(out.files.map((f) => [f.scope, f.root, f.path])).toEqual([
      ["global", undefined, "mcp.json"],
      ["project", 0, ".agents/mcp.json"],
      ["projectLocal", 0, ".cm/capabilities.json"],
      ["projectLocal", 0, ".cm/rules/a.md"],
    ]);
    const bom = out.files[1]!;
    expect(bom.content.startsWith("{")).toBe(true);
    expect(bom.digest).toBe(`sha256:${createHash("sha256").update(bom.content).digest("hex")}`);
    expect(out.problems).toEqual([]);
  });

  it("reports oversized, non-UTF-8 and surplus files instead of sending them", async () => {
    const out = await discoverSources(roots("p2"), { dir: undefined, label: "~/.cm" });
    expect(out.problems.map((p) => [p.path, p.code]).sort()).toEqual([[".agents/mcp.json", "tooLarge"], [".agents/prompts", "tooManyFiles"], [".cm/mcp.json", "notUtf8"]]);
    expect(out.files).toHaveLength(64);
    expect(out.files.at(-1)!.path).toBe(".agents/prompts/p063.md");
  });

  it("never follows a configuration or definition directory out of its root", async () => {
    const out = await discoverSources(roots("p3", "p4"), { dir: undefined, label: "~/.cm" });
    expect(out.files).toEqual([]);
    expect(out.problems.map((p) => [p.path, p.code])).toEqual([[".cm/mcp.json", "escapesRoot"], [".agents/rules", "escapesRoot"]]);
    expect(JSON.stringify(out)).not.toContain("OUTSIDE SECRET");
  });

  it.runIf(canLinkFiles)("refuses file links that leave the root or name a credential file", async () => {
    mkdirSync(at("p5", ".cm"), { recursive: true });
    write(at("p5", ".env"), "TOKEN=in-root-secret");
    symlinkSync(at("outside", "mcp.json"), at("p5", ".cm", "mcp.json"), "file");
    symlinkSync(at("p5", ".env"), at("p5", ".cm", "capabilities.json"), "file");
    const out = await discoverSources(roots("p5"), { dir: undefined, label: "~/.cm" });
    expect(out.files).toEqual([]);
    expect(out.problems.map((p) => p.code)).toEqual(["escapesRoot", "sensitive"]);
  });

  it("reads a home folder opened as a workspace once, as global, and skips non-local roots", async () => {
    const out = await discoverSources([{ index: 0, name: "home", path: at("home") }, { index: 1, name: "virtual", path: null }], globalConfigDir({}, at("home")));
    expect(out.files.map((f) => f.scope)).toEqual(["global"]);
  });

  it("honours CODEMCP_CONFIG_DIR and refuses a relative one without falling back", async () => {
    expect((await discoverSources([], globalConfigDir({ CODEMCP_CONFIG_DIR: at("p1", ".cm") }, at("home")))).files.map((f) => f.path)).toEqual(["capabilities.json", "rules/a.md"]);
    const relative = await discoverSources([], globalConfigDir({ CODEMCP_CONFIG_DIR: "rel/dir" }, at("home")));
    expect(relative.files).toEqual([]);
    expect(relative.problems.map((p) => p.code)).toEqual(["invalidConfigDir"]);
  });
});

describe("buildPayload", () => {
  it("keeps the payload in budget, server files first, and names what it left out", () => {
    const file = (path: string) => ({ scope: "project" as const, root: 0, path, content: "\"".repeat(150 * 1024), digest: "sha256:x" });
    const files = [file(".agents/rules/1.md"), file(".agents/rules/2.md"), file(".agents/rules/3.md"), file(".agents/mcp.json")];
    const payload = buildPayload(1, true, roots("p1"), { files, problems: [] });
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(payload.files[0]!.path).toBe(".agents/mcp.json");
    expect(payload.files.length + payload.problems.length).toBe(4);
    expect(payload.problems.every((p) => p.code === "payloadTooLarge")).toBe(true);
  });
});
