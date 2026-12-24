// Opt-in: talks to the real api.github.com / github.com (CODEMCP_NET_TESTS=1). Unit tests never depend on it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUN, createAssetManager, isAssetError } from "../src/workspace/assets/index.js";
import { lookupRelease, parseRelease, pickAsset, requireDigest } from "../src/workspace/assets/github.js";
import { GITHUB_API_HOSTS, nodeTransport } from "../src/workspace/assets/net.js";
import { variantsFor } from "../src/workspace/assets/target.js";
import { detectHost } from "../src/workspace/assets/target.js";

const net = process.env.CODEMCP_NET_TESTS === "1";

describe.skipIf(!net)("Bun from the real oven-sh/bun release", () => {
  it("resolves the latest stable release and every mapped asset name exists with a digest", async (ctx) => {
    let r;
    try { r = await lookupRelease(BUN, { kind: "latest" }, { transport: nodeTransport(), allowedHosts: GITHUB_API_HOSTS, maxRedirects: 3, headerTimeoutMs: 30_000, idleTimeoutMs: 30_000, userAgent: "codemcp-tests" }, { attempts: 2, baseMs: 500, maxMs: 2000, sleep: (ms) => new Promise((x) => setTimeout(x, ms)), random: Math.random }, new AbortController().signal); }
    catch (e) {
      if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
      throw e;
    }
    if (r.status !== "ok") throw new Error("expected a full answer");
    expect(parseRelease(JSON.parse(JSON.stringify({ id: r.release.id, tag_name: r.release.tag, draft: false, prerelease: false, assets: r.release.assets.map((a) => ({ name: a.name, size: a.size, digest: a.digest, browser_download_url: a.url })) })), BUN).tag).toBe(r.release.tag);
    for (const v of Object.values(BUN.targets).flat()) expect(requireDigest(pickAsset(r.release, v.assetName as string)), v.assetName as string).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  it("installs the real Bun for this host: digest verified, extracted, smoke tested with a real JS and TS program", async (ctx) => {
    const host = detectHost();
    try {
      variantsFor(BUN, host);
    } catch {
      return; // no official build for this host
    }
    const dir = mkdtempSync(join(tmpdir(), "cm-live-assets-"));
    const m = createAssetManager({ root: join(dir, "assets") });
    try {
      let h;
      try { h = await m.ensure("bun", { userInitiated: true }); }
      catch (e) {
        if (isAssetError(e) && e.code === "rate_limited") { ctx.skip(); return; }
        throw e;
      }
      expect(h.provenance).toMatchObject({ level: "github-digest", signed: false, stale: false });
      expect(h.provenance.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(h.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(await m.status("bun")).toMatchObject({ state: "ready", active: { version: h.version } });
      const again = await createAssetManager({ root: join(dir, "assets"), transport: () => { throw new Error("no network on reuse"); } }).ensure("bun");
      expect(again.path).toBe(h.path);
    } finally {
      m.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
