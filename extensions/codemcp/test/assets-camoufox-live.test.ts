// Opt-in (CODEMCP_NET_TESTS=1): the mirror’s latest Camoufox release on the real GitHub. Unit tests never depend on it.
//  1. every mapped asset exists in the latest release, has a SHA-256 and fits the download limit;
//  2. the central directory of every platform's archive passes the extraction rules of the definition (only the directory is fetched,
//     with HTTP range requests, into a sparse file: no 2 GB of downloads);
//  3. this host's archive is downloaded, verified, unpacked and health-checked by the Asset Manager, and every Rust test that needs a
//     real browser runs on the installed one: the runtime, the browser tools and the gateway around them. None may skip.
import { spawnSync } from "node:child_process";
import { mkdtempSync, openSync, closeSync, writeSync, ftruncateSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CAMOUFOX, createAssetManager, isAssetError } from "../src/workspace/assets/index.js";
import { lookupRelease, pickAsset, requireDigest } from "../src/workspace/assets/github.js";
import { GITHUB_API_HOSTS, nodeTransport, type Transport } from "../src/workspace/assets/net.js";
import { detectHost, variantsFor } from "../src/workspace/assets/target.js";
import { inspectZip } from "../src/workspace/assets/zip.js";

const net = process.env.CODEMCP_NET_TESTS === "1";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** The Rust test files that print SKIPPED without `CODEMCP_CAMOUFOX_EXE`. */
const BROWSER_TESTS = ["live", "live_ops", "live_screencast", "camoufox_net_policy", "camoufox_profiles", "camoufox_session", "camoufox_tools", "camoufox_viewer", "browsing"];

/** The anonymous API limit (60 requests an hour per address) is easily used up on a shared address: with GITHUB_TOKEN set, the API host (and only it) gets the token. */
const transport: Transport = (req) => {
  const token = process.env["GITHUB_TOKEN"];
  return nodeTransport()(token !== undefined && token !== "" && new URL(req.url).hostname === "api.github.com" ? { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } } : req);
};

const policy = { transport, allowedHosts: GITHUB_API_HOSTS, maxRedirects: 3, headerTimeoutMs: 30_000, idleTimeoutMs: 30_000, userAgent: "codemcp-tests" };
const retry = { attempts: 2, baseMs: 500, maxMs: 2000, sleep: (ms: number) => new Promise<void>((x) => setTimeout(x, ms)), random: Math.random };

async function latest() {
  const r = await lookupRelease(CAMOUFOX, { kind: "latest" }, policy, retry, new AbortController().signal);
  if (r.status !== "ok") throw new Error("expected a full answer");
  return r.release;
}

async function range(url: string, from: number, to: number): Promise<Buffer> {
  const r = await fetch(url, { headers: { range: `bytes=${from}-${to}` } });
  if (r.status !== 206) throw new Error(`range request answered HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

describe.skipIf(!net)("Camoufox from the real mewisme/camoucat-mirror release", () => {
  it("publishes every mapped asset in the latest release with a SHA-256 and within the download limit", async (ctx) => {
    let release;
    try { release = await latest(); }
    catch (e) {
      if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
      throw e;
    }
    for (const [host, list] of Object.entries(CAMOUFOX.targets)) {
      for (const v of list) {
        const a = pickAsset(release, (v.assetName as string).replace("{version}", release.version));
        expect(requireDigest(a), `${host}: ${a.name}`).toMatch(/^[0-9a-f]{64}$/);
        expect(a.size).toBeLessThanOrEqual(CAMOUFOX.maxArchiveBytes);
      }
    }
  }, 60_000);

  it("every platform's archive layout passes the definition's extraction rules and contains its executable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-cfx-dir-"));
    try {
      const release = await latest();
      for (const [host, list] of Object.entries(CAMOUFOX.targets)) {
        const v = list[0]!;
        const name = (v.assetName as string).replace("{version}", release.version);
        const key = v.target;
        const { size, url } = pickAsset(release, name);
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

  it("installs the real browser for this host, verifies and health-checks it, and every Rust browser test passes on it", async (ctx) => {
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
      const release = await latest();
      let h;
      try { h = await m.ensure("camoufox", { userInitiated: true }); }
      catch (e) {
        if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
        throw e;
      }
      const total = Date.now() - t0;
      phases[last.phase] = (phases[last.phase] ?? 0) + (Date.now() - last.at);
      expect(h.provenance).toMatchObject({ level: "github-digest", signed: false, stale: false, tag: release.tag, source: "github.com/mewisme/camoucat-mirror" });
      const published = pickAsset(release, variantsFor(CAMOUFOX, detectHost())[0]!.assetName.toString().replace("{version}", release.version));
      expect(h.digest).toBe(requireDigest(published));
      const st = await m.status("camoufox");
      expect(st).toMatchObject({ state: "ready", active: { tag: release.tag } });
      // nothing is received when the archive came from the local cache
      if (maxReceived > 0) expect(maxReceived).toBe(published.size);
      process.stderr.write(`install: archive ${published.size} bytes, unpacked ${st.active!.size} bytes, total ${total} ms, phases ${JSON.stringify(phases)}\n`);

      const again = createAssetManager({ root: join(dir, "browser"), definitions: [CAMOUFOX], transport: () => { throw new Error("no network on reuse"); } });
      expect((await again.ensure("camoufox")).path).toBe(h.path);
      again.dispose();

      const t1 = Date.now();
      const cargo = spawnSync("cargo", ["test", "--locked", "--no-fail-fast", "-p", "codemcp-camoufox", "-p", "codemcp-browser", "-p", "codemcp-gateway", ...BROWSER_TESTS.flatMap((name) => ["--test", name]), "--", "--nocapture", "--test-threads=1"], { cwd: repoRoot, env: { ...process.env, CODEMCP_CAMOUFOX_EXE: h.path }, encoding: "utf8", timeout: 2_400_000, maxBuffer: 64 * 1024 * 1024 });
      const lines = (cargo.stdout + cargo.stderr).split("\n");
      // What a panic says is on the lines after it, which a filter by words would drop.
      const panics = lines.flatMap((l, i) => (l.includes("panicked at") ? lines.slice(i, i + 6) : []));
      process.stderr.write(`launch: cargo exit ${cargo.status} in ${Date.now() - t1} ms\n${[...panics, ...lines.filter((l) => /test |SKIPPED|ok\.|FAILED|error/.test(l)).slice(-12)].join("\n")}\n`);
      expect(cargo.status).toBe(0);
      expect(cargo.stdout + cargo.stderr).not.toContain("SKIPPED");
    } finally {
      m.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 2_700_000);
});
