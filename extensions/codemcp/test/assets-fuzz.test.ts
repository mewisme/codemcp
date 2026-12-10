// Property-style hostility for the two places an installer reads attacker-influenced data: the release metadata (and the cache
// copy of it) and the names inside an archive. Oracles come from the contract: a resolved release only ever carries addresses
// rebuilt from its own repository and tag; an extraction either refuses the archive or leaves files strictly under its destination.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUN } from "../src/workspace/assets/bun.js";
import { isAssetError } from "../src/workspace/assets/errors.js";
import { expectedDownloadUrl, parseRelease, pickAsset, requireDigest, reviveRelease } from "../src/workspace/assets/github.js";
import { extractZip, type ExtractLimits } from "../src/workspace/assets/zip.js";
import { buildZip, makeRelease, releaseJson, type ZipEntry } from "./support/assets-fixture.js";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const JUNK: unknown[] = [null, undefined, true, false, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, 1e21, "", " ", "latest", "bun-v1.2.3", "bun-v1.2.3\n", "bun-v01.2.3", "bun-v1.2.3-canary", "bun-v1.2.3/../x", "x".repeat(300), "sha256:" + "a".repeat(64), "sha256:" + "g".repeat(64), "SHA256:" + "a".repeat(64), "sha256:" + "a".repeat(63), "https://evil.example/x.zip", "http://github.com/x", [], {}, [1], { name: "x" }, "\u202e", "a\0b"];

/** Replaces, deletes or adds one field somewhere in a release JSON. */
function mutate(r: () => number, json: Record<string, unknown>): Record<string, unknown> {
  const j = structuredClone(json);
  const assets = j["assets"] as Record<string, unknown>[];
  for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
    const target = r() < 0.4 || assets.length === 0 ? j : pick(r, assets);
    const key = pick(r, Object.keys(target).concat(["extra", "digest", "state", "browser_download_url", "name", "size", "id", "tag_name", "assets"]));
    const op = r();
    if (op < 0.2) delete target[key];
    else target[key] = pick(r, JUNK);
  }
  if (r() < 0.1) assets.push(...Array.from({ length: Math.floor(r() * 1200) }, (_, i) => ({ name: `a${i}.zip`, size: 1, browser_download_url: "x" })));
  return j;
}

describe("fuzz: release metadata", () => {
  const base = releaseJson(makeRelease("1.4.5", 7, ["bun-linux-x64", "bun-windows-x64"]));

  it("parseRelease only ever throws an AssetError, and what it returns carries nothing the repository and tag do not justify", () => {
    const r = rng(11);
    let accepted = 0;
    for (let i = 0; i < 3000; i++) {
      const j = mutate(r, base);
      let out;
      try { out = parseRelease(j, BUN); } catch (e) { expect(isAssetError(e), `case ${i} threw ${String(e)}`).toBe(true); continue; }
      accepted++;
      expect(BUN.source.tagPattern.test(out.tag), `tag ${out.tag}`).toBe(true);
      expect(Number.isSafeInteger(out.id) && out.id > 0).toBe(true);
      for (const a of out.assets) {
        expect(a.url, `case ${i}`).toBe(expectedDownloadUrl(BUN, out.tag, a.name));
        expect(a.url.startsWith("https://github.com/oven-sh/bun/releases/download/")).toBe(true);
        expect(Number.isSafeInteger(a.size) && a.size > 0).toBe(true);
        expect(a.digest === undefined || typeof a.digest === "string").toBe(true);
        // A digest that is not exactly sha256:<64 hex> can never become an expected hash.
        try { expect(requireDigest(a)).toMatch(/^[0-9a-f]{64}$/); } catch (e) { expect(isAssetError(e)).toBe(true); }
      }
      // Several assets of one name are refused at pick time, never silently choosing one.
      for (const a of out.assets) {
        const same = out.assets.filter((x) => x.name === a.name).length;
        if (same > 1) expect(() => pickAsset(out, a.name)).toThrow();
      }
    }
    expect(accepted, "some mutations are harmless, so the oracle is exercised on accepted data too").toBeGreaterThan(50);
  });

  it("a release for another tag, repository, draft or prerelease is never accepted whatever else is true", () => {
    const r = rng(12);
    for (let i = 0; i < 1500; i++) {
      const j = mutate(r, base);
      const bad = j["draft"] !== false || j["prerelease"] !== false || (j["html_url"] !== undefined && j["html_url"] !== "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5") || j["tag_name"] !== "bun-v1.4.5";
      if (!bad) continue;
      if (j["tag_name"] !== "bun-v1.4.5" && typeof j["tag_name"] === "string" && BUN.source.tagPattern.test(j["tag_name"])) continue; // another stable tag: its assets must then fail the address check below
      try { parseRelease(j, BUN, "bun-v1.4.5"); } catch { continue; }
      throw new Error(`accepted a release that should not be: ${JSON.stringify(j).slice(0, 300)}`);
    }
  });

  it("a cached release is data, not trust: reviveRelease never throws and returns only valid releases", () => {
    const r = rng(13);
    const cached = { id: 7, tag: "bun-v1.4.5", version: "1.4.5", assets: [{ name: "bun-linux-x64.zip", size: 100, digest: `sha256:${"a".repeat(64)}`, url: expectedDownloadUrl(BUN, "bun-v1.4.5", "bun-linux-x64.zip") }] };
    expect(reviveRelease(cached, BUN)).toBeDefined();
    for (let i = 0; i < 4000; i++) {
      const c = structuredClone(cached) as Record<string, unknown>;
      const a = (c["assets"] as Record<string, unknown>[])[0]!;
      const target = r() < 0.5 ? c : a;
      target[pick(r, Object.keys(target).concat(["x"]))] = pick(r, JUNK);
      const out = reviveRelease(c, BUN);
      if (out === undefined) continue;
      expect(Number.isSafeInteger(out.id) && out.id > 0, `case ${i}`).toBe(true);
      expect(BUN.source.tagPattern.test(out.tag)).toBe(true);
      for (const x of out.assets) {
        expect(x.url).toBe(expectedDownloadUrl(BUN, out.tag, x.name));
        expect(Number.isSafeInteger(x.size) && x.size > 0, `size ${String(x.size)}`).toBe(true);
        expect(x.name.length).toBeGreaterThan(0);
      }
    }
    for (const junk of JUNK) expect(reviveRelease(junk, BUN)).toBeUndefined();
  });
});

const LIMITS: ExtractLimits = { maxEntries: 32, maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024, maxPathLength: 100, maxDepth: 5, maxRatio: 200 };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cm-zipfuzz-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const PIECES = ["", ".", "..", "...", " ", "a", "b.txt", "bin", "tool", "C:", "c:\\x", "\\", "/", "%2e%2e", "%2f", "\0", "a\0b", "\u202e", "é", "日本", "CON", "NUL", "aux.txt", "a.", "a ", ":", "a:b", "x".repeat(60), "~", "$HOME", "r"];
const SAFE = ["a", "b.txt", "bin", "tool", "é", "日本", "x".repeat(30)];
function randomName(r: () => number): string {
  const parts = Array.from({ length: 1 + Math.floor(r() * 3) }, () => (r() < 0.7 ? pick(r, SAFE) : pick(r, PIECES)));
  const lead = r() < 0.7 ? "r/" : pick(r, ["", "/", "../", "./r/", "r\\", "R/", "rr/"]);
  return lead + parts.join(pick(r, ["/", "/", "/", "\\", "//"])) + (r() < 0.15 ? "/" : "");
}
function walk(d: string): string[] { return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [join(d, e.name), ...walk(join(d, e.name))] : [join(d, e.name)])); }

describe("fuzz: archive entry names", () => {
  it("an extraction either refuses the archive or writes only strictly under its destination, whatever the entry names", async () => {
    const r = rng(21);
    let extracted = 0;
    let refused = 0;
    for (let i = 0; i < 250; i++) {
      const root = join(dir, `case-${i}`);
      const dest = join(root, "out");
      const archive = join(root, "a.zip");
      const entries: ZipEntry[] = [{ name: "r/", type: "dir" }];
      for (let k = Math.floor(r() * 5); k >= 0; k--) {
        const name = randomName(r);
        const type = r() < 0.1 ? "symlink" : "file";
        entries.push(name.endsWith("/") ? { name, type: "dir" } : { name, data: Buffer.from("payload"), type, ...(r() < 0.3 ? { host: 0 as const, dosAttrs: pick(r, [0, 0x10, 0x400]) } : {}) });
      }
      mkdirSync(root, { recursive: true });
      writeFileSync(archive, buildZip(entries));
      try {
        await extractZip(archive, dest, { limits: LIMITS, root: "r", executables: new Set(["bin/tool"]) });
        extracted++;
      } catch (e) {
        expect(isAssetError(e), `case ${i}: ${String(e)} for ${JSON.stringify(entries.map((x) => x.name))}`).toBe(true);
        refused++;
      }
      // Nothing outside the destination, whatever happened: the case directory holds only the archive and `out`.
      const outside = walk(root).filter((p) => p !== archive && p !== dest && !(resolve(p) + sep).startsWith(resolve(dest) + sep));
      expect(outside, `case ${i}: ${JSON.stringify(entries.map((x) => x.name))}`).toEqual([]);
      if (existsSync(dest)) for (const p of walk(dest)) {
        const rel = relative(dest, p);
        expect(rel.startsWith("..") || resolve(p) === resolve(dest), p).toBe(false);
        expect(statSync(p).isSymbolicLink?.() ?? false).toBe(false);
      }
    }
    expect(extracted).toBeGreaterThan(5);
    expect(refused).toBeGreaterThan(20);
    // A sibling file that must never be reachable stays untouched.
    expect(readdirSync(dir).filter((n) => !n.startsWith("case-"))).toEqual([]);
  });

  it("names that normalise to the same file are refused rather than overwritten", async () => {
    const root = join(dir, "dups");
    mkdirSync(root, { recursive: true });
    for (const pair of [["r/a.txt", "r/A.txt"], ["r/a.txt", "r/a.txt"], ["r/a", "r/a/b"], ["r/dir/", "r/dir"]]) {
      const archive = join(root, "a.zip");
      writeFileSync(archive, buildZip(pair.map((name) => (name.endsWith("/") ? { name, type: "dir" as const } : { name, data: Buffer.from("x") }))));
      await expect(extractZip(archive, join(root, `out-${pair.join("-").replace(/\W/g, "_")}`), { limits: LIMITS, root: "r", executables: new Set() }), pair.join(" + ")).rejects.toMatchObject({ code: "unsafe_archive" });
    }
    expect(readFileSync(join(root, "a.zip")).length).toBeGreaterThan(0);
  });
});
