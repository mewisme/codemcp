// Opt-in (CODEMCP_NET_TESTS=1): the pinned Camoufox release on the real GitHub. Unit tests never depend on it.
//  1. every mapped asset exists in the pinned release with exactly the size and SHA-256 GitHub publishes (recorded below);
//  2. the central directory of every platform's archive passes the extraction rules of the definition (only the directory is fetched,
//     with HTTP range requests, into a sparse file: no 2 GB of downloads);
//  3. this host's archive is downloaded, verified, unpacked and health-checked by the Asset Manager, and the installed browser is
//     launched headless by the Rust runtime (`cargo test -p codemcp-camoufox --test live`).
import { spawnSync } from "node:child_process";
import { mkdtempSync, openSync, closeSync, writeSync, ftruncateSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CAMOUFOX, CAMOUFOX_TAG, createAssetManager, isAssetError } from "../src/workspace/assets/index.js";
import { lookupRelease, pickAsset, requireDigest } from "../src/workspace/assets/github.js";
import { GITHUB_API_HOSTS, nodeTransport, type Transport } from "../src/workspace/assets/net.js";
import { detectHost, variantsFor } from "../src/workspace/assets/target.js";
import { inspectZip } from "../src/workspace/assets/zip.js";

const net = process.env.CODEMCP_NET_TESTS === "1";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** What GitHub published for v152.0.4-beta.30 when this slice was written: the pin is this exact release, so these never change. */
const PUBLISHED: Record<string, { size: number; sha256: string }> = {
  "win.x86_64": { size: 493141328, sha256: "ea52a02fb1cfb1813ef6a326bea03fb2b650c9774143d953a94a27bfc8f10072" },
  "lin.x86_64": { size: 663467670, sha256: "5720d45b894ce1770543de024c6f10d514b38be560fa2dc3226b3d8586caf672" },
  "lin.arm64": { size: 653870625, sha256: "60447260af8bebdb0ec3f2aa72f687b879e5598367303de2e3fdbc7a5be8c124" },
  "mac.x86_64": { size: 319886717, sha256: "f12f90a3650478e670064a2f071c13b998fdd1125f79dc9f6cad5a9b9395b4bc" },
  "mac.arm64": { size: 312665777, sha256: "3b43e766574f286a6a63296cf58b660b7a3120952086c869b4df4c9a71604bc3" },
};

/** The anonymous API limit (60 requests an hour per address) is easily used up on a shared address: with GITHUB_TOKEN set, the API host (and only it) gets the token. */
const transport: Transport = (req) => {
  const token = process.env["GITHUB_TOKEN"];
  return nodeTransport()(token !== undefined && token !== "" && new URL(req.url).hostname === "api.github.com" ? { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } } : req);
};

const policy = { transport, allowedHosts: GITHUB_API_HOSTS, maxRedirects: 3, headerTimeoutMs: 30_000, idleTimeoutMs: 30_000, userAgent: "codemcp-tests" };
const retry = { attempts: 2, baseMs: 500, maxMs: 2000, sleep: (ms: number) => new Promise<void>((x) => setTimeout(x, ms)), random: Math.random };

async function range(url: string, from: number, to: number): Promise<Buffer> {
  const r = await fetch(url, { headers: { range: `bytes=${from}-${to}` } });
  if (r.status !== 206) throw new Error(`range request answered HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

describe.skipIf(!net)("Camoufox from the real daijro/camoucat release", () => {
  it("publishes every mapped asset of the pinned tag with the recorded size and SHA-256", async (ctx) => {
    let r;
    try { r = await lookupRelease(CAMOUFOX, { kind: "tag", tag: CAMOUFOX_TAG }, policy, retry, new AbortController().signal); }
    catch (e) {
      if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
      throw e;
    }
    if (r.status !== "ok") throw new Error("expected a full answer");
    expect(r.release).toMatchObject({ tag: CAMOUFOX_TAG, version: "152.0.4-beta.30", id: 380139564 });
    const seen = new Set<string>();
    for (const [host, list] of Object.entries(CAMOUFOX.targets)) {
      for (const v of list) {
        const a = pickAsset(r.release, v.assetName.replace("{version}", r.release.version));
        const key = a.name.replace(/^camoufox-152\.0\.4-beta\.30-/, "").replace(/\.zip$/, "");
        expect(PUBLISHED[key], `${host}: ${a.name}`).toBeDefined();
        expect({ size: a.size, sha256: requireDigest(a) }, a.name).toEqual(PUBLISHED[key]);
        expect(a.size).toBeLessThanOrEqual(CAMOUFOX.maxArchiveBytes);
        seen.add(key);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(PUBLISHED).sort());
  }, 60_000);

  it("every platform's archive layout passes the definition's extraction rules and contains its executable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-cfx-dir-"));
    try {
      for (const [host, list] of Object.entries(CAMOUFOX.targets)) {
        const v = list[0]!;
        const name = v.assetName.replace("{version}", "152.0.4-beta.30");
        const key = name.replace(/^camoufox-152\.0\.4-beta\.30-/, "").replace(/\.zip$/, "");
        const size = PUBLISHED[key]!.size;
        const url = `https://github.com/daijro/camoucat/releases/download/${CAMOUFOX_TAG}/${name}`;
        const tail = await range(url, size - 65557, size - 1);
        let e = -1;
        for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
        expect(e, name).toBeGreaterThanOrEqual(0);
        const cdSize = tail.readUInt32LE(e + 12);
        const cdOffset = tail.readUInt32LE(e + 16);
        const cd = await range(url, cdOffset, cdOffset + cdSize - 1);
        // a sparse stand-in: the real size, only the central directory and the end record filled in
        const file = join(dir, `${key}.zip`);
        const fd = openSync(file, "w");
        ftruncateSync(fd, size);
        writeSync(fd, cd, 0, cd.length, cdOffset);
        writeSync(fd, tail, e, tail.length - e, size - (tail.length - e));
        closeSync(fd);
        const found = await inspectZip(file, {
          limits: { maxEntries: CAMOUFOX.maxEntries, maxEntryBytes: CAMOUFOX.maxEntryBytes ?? CAMOUFOX.maxExtractedBytes, maxTotalBytes: CAMOUFOX.maxExtractedBytes, maxPathLength: 200, maxDepth: CAMOUFOX.maxDepth ?? 8, maxRatio: 200 },
          root: v.root,
          executables: new Set([v.executable]),
        });
        expect(found.files, `${host} files`).toBeGreaterThan(300);
        expect(found.declaredBytes, `${host} unpacked`).toBeGreaterThan(500 * 1024 * 1024);
        expect(statSync(file).size).toBe(size);
        process.stderr.write(`layout ${host}: ${found.entries} entries, ${found.files} files, ${found.declaredBytes} bytes unpacked\n`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("installs the real browser for this host, verifies and health-checks it, and the Rust runtime launches it headless", async (ctx) => {
    try {
      variantsFor(CAMOUFOX, detectHost());
    } catch {
      return; // no official build for this host
    }
    const dir = mkdtempSync(join(tmpdir(), "cm-cfx-live-"));
    const m = createAssetManager({ root: join(dir, "browser"), definitions: [CAMOUFOX], transport, archiveCache: process.env["CODEMCP_ASSET_CACHE"] ?? join(repoRoot, ".local", "camoufox-cache") });
    try {
      const t0 = Date.now();
      const phases: Record<string, number> = {};
      let last = { phase: "", at: t0 };
      let maxReceived = 0;
      m.onDidChange((e) => {
        const p = e.status.progress;
        const phase = p?.phase ?? e.status.state;
        if (p?.phase === "downloading") maxReceived = Math.max(maxReceived, p.receivedBytes);
        if (phase !== last.phase) { phases[last.phase] = (phases[last.phase] ?? 0) + (Date.now() - last.at); last = { phase, at: Date.now() }; }
      });
      let h;
      try { h = await m.ensure("camoufox", { userInitiated: true }); }
      catch (e) {
        if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
        throw e;
      }
      const total = Date.now() - t0;
      phases[last.phase] = (phases[last.phase] ?? 0) + (Date.now() - last.at);
      expect(h.provenance).toMatchObject({ level: "github-digest", signed: false, stale: false, tag: CAMOUFOX_TAG, source: "github.com/daijro/camoucat" });
      const published = Object.values(PUBLISHED).find((p) => p.sha256 === h.digest);
      expect(published, "the installed archive is one of the recorded ones").toBeDefined();
      const st = await m.status("camoufox");
      expect(st).toMatchObject({ state: "ready", active: { tag: CAMOUFOX_TAG } });
      expect(maxReceived).toBe(published!.size);
      process.stderr.write(`install: archive ${published!.size} bytes, unpacked ${st.active!.size} bytes, total ${total} ms, phases ${JSON.stringify(phases)}\n`);

      const again = createAssetManager({ root: join(dir, "browser"), definitions: [CAMOUFOX], transport: () => { throw new Error("no network on reuse"); } });
      expect((await again.ensure("camoufox")).path).toBe(h.path);
      again.dispose();

      const t1 = Date.now();
      const cargo = spawnSync("cargo", ["test", "-p", "codemcp-camoufox", "--test", "live", "--", "--nocapture", "--test-threads=1"], { cwd: repoRoot, env: { ...process.env, CODEMCP_CAMOUFOX_EXE: h.path }, encoding: "utf8", timeout: 600_000 });
      process.stderr.write(`launch: cargo exit ${cargo.status} in ${Date.now() - t1} ms\n${(cargo.stdout + cargo.stderr).split("\n").filter((l) => /test |SKIPPED|ok\.|FAILED|error/.test(l)).slice(-12).join("\n")}\n`);
      expect(cargo.status).toBe(0);
      expect(cargo.stdout + cargo.stderr).not.toContain("SKIPPED");
    } finally {
      m.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 900_000);
});
