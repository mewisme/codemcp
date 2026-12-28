import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUN, createAssetManager, type AssetStatus } from "../src/workspace/assets/index.js";
import { readJson, writeJsonAtomic } from "../src/workspace/assets/store.js";
import { detectHost, variantsFor, type HostFacts } from "../src/workspace/assets/target.js";
import type { AssetDefinition } from "../src/workspace/assets/types.js";
import { bunResolverFromAssets, createBunBackend } from "../src/workspace/eval/bun/index.js";
import type { KernelSpec } from "../src/workspace/eval/types.js";
import { LINUX_GLIBC, setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, bunArchive, makeRelease, sha256, type FixtureRelease } from "./support/assets-fixture.js";

const ROOTS = ["bun-linux-x64", "bun-linux-x64-baseline"];
/** A release whose program differs per version, so two versions never share a digest. */
const rel = (version: string, id: number, binary: Buffer = Buffer.concat([GOOD_BINARY, Buffer.from(version)])): FixtureRelease => makeRelease(version, id, ROOTS, binary);
const DAY = 24 * 60 * 60 * 1000;

let env: Env;
beforeEach(() => { env = setupEnv(); });
afterEach(() => { env.cleanup(); });

const bunDir = (): string => join(env.root, "bun");
const states = (): AssetStatus["state"][] => { const out: AssetStatus["state"][] = []; env.mgr.onDidChange((e) => { if (out.at(-1) !== e.status.state) out.push(e.status.state); }); return out; };
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const untilTrue = async (f: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); expect(f()).toBe(true); };

describe("resolving and installing from GitHub releases", () => {
  it("installs the latest stable release, bound to the resolved tag, release id and asset digest", async () => {
    const r = rel("1.4.5", 451031435);
    env.gh.add(r);
    const seen = states();
    const h = await env.mgr.ensure("bun");
    expect(h).toMatchObject({ version: "1.4.5", tag: "bun-v1.4.5", digest: sha256(r.assets[0]!.archive) });
    expect(h.provenance).toMatchObject({ level: "github-digest", signed: false, releaseId: 451031435, tag: "bun-v1.4.5", assetName: "bun-linux-x64.zip", stale: false, source: "github.com/oven-sh/bun" });
    expect(readFileSync(h.path).equals(Buffer.concat([GOOD_BINARY, Buffer.from("1.4.5")]))).toBe(true);
    expect(h.path.replace(/\\/g, "/")).toMatch(/assets\/bun\/1\.4\.5\/linux-x64\/[0-9a-f]{64}\/bun$/);
    expect(seen).toEqual(["resolving", "downloading", "verifying", "extracting", "smokeTesting", "installed", "ready"]);
    expect(env.gh.count("api.github.com")).toBe(1);
    expect(env.gh.count("/download/")).toBe(1);
    const st = await env.mgr.status("bun");
    expect(st).toMatchObject({ state: "ready", target: "linux-x64", active: { version: "1.4.5", releaseId: 451031435 } });
    expect(JSON.stringify(st)).not.toContain(env.dir.replace(/\\/g, "\\\\"));
  });

  it("downloads from the github.com release URL and follows its CDN redirect only to allowed hosts, without credentials", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    const hosts = env.gh.hits.map((h) => new URL(h.url).hostname);
    expect(hosts).toEqual(["api.github.com", "github.com", "release-assets.githubusercontent.com"]);
    for (const h of env.gh.hits) expect(Object.keys(h.headers).join()).not.toMatch(/authorization|cookie/i);
  });

  it("refuses prerelease, draft, wrong-repository and non-version tags", async () => {
    for (const [mutate, code] of [
      [(r: FixtureRelease) => { r.prerelease = true; }, "prerelease"],
      [(r: FixtureRelease) => { r.draft = true; }, "metadata_invalid"],
      [(r: FixtureRelease) => { r.html = "https://github.com/evil/bun/releases/tag/bun-v1.4.5"; }, "metadata_invalid"],
      [(r: FixtureRelease) => { r.tag = "bun-v1.4.5-canary"; }, "metadata_invalid"],
    ] as const) {
      const e = setupEnv();
      const r = rel("1.4.5", 1);
      mutate(r);
      e.gh.add(r);
      await expect(e.mgr.ensure("bun"), code).rejects.toMatchObject({ code });
      expect(existsSync(join(e.root, "bun", "1.4.5"))).toBe(false);
      e.cleanup();
    }
  });

  it("refuses an asset whose download address belongs to another tag, and keeps the bound release when latest moves", async () => {
    const r = rel("1.4.5", 1);
    r.assets[0]!.url = "https://github.com/oven-sh/bun/releases/download/bun-v9.9.9/bun-linux-x64.zip";
    env.gh.add(r);
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "tag_mismatch" });
    expect(env.gh.count("/download/")).toBe(0);

    // latest moves to 1.5.0 while the 1.4.5 archive is streaming: the install is still 1.4.5
    const e2 = setupEnv();
    e2.gh.add(rel("1.4.5", 1));
    e2.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 1) { e2.gh.add(rel("1.5.0", 2)); } } };
    const h = await e2.mgr.ensure("bun");
    expect(h.tag).toBe("bun-v1.4.5");
    expect(h.provenance.releaseId).toBe(1);
    e2.cleanup();
  });

  it("fails closed when the digest is missing, malformed or duplicated, and when the asset is absent or ambiguous", async () => {
    const cases: [string, (r: FixtureRelease) => void, string][] = [
      ["missing", (r) => { r.assets[0]!.digest = null; }, "digest_missing"],
      ["md5", (r) => { r.assets[0]!.digest = "md5:" + "a".repeat(32); }, "digest_malformed"],
      ["short", (r) => { r.assets[0]!.digest = "sha256:abcd"; }, "digest_malformed"],
      ["bare hex", (r) => { r.assets[0]!.digest = "a".repeat(64); }, "digest_malformed"],
      ["duplicate name", (r) => { r.assets.push({ ...r.assets[0]! }); }, "ambiguous_asset"],
      ["no build for this host", (r) => { r.assets = r.assets.filter((a) => !a.name.startsWith("bun-linux-x64")); }, "asset_not_found"],
    ];
    for (const [label, mutate, code] of cases) {
      const e = setupEnv();
      const r = rel("1.4.5", 1);
      mutate(r);
      e.gh.add(r);
      await expect(e.mgr.ensure("bun"), label).rejects.toMatchObject({ code });
      expect(e.gh.count("/download/"), label).toBe(0);
      e.cleanup();
    }
  });

  it("rejects a SHA-256 mismatch after downloading and publishes nothing", async () => {
    const r = rel("1.4.5", 1);
    r.assets[0]!.digest = `sha256:${"0".repeat(64)}`;
    r.assets[1]!.digest = `sha256:${"0".repeat(64)}`;
    env.gh.add(r);
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "digest_mismatch" });
    expect(readdirSync(bunDir()).filter((n) => !n.startsWith("."))).toEqual(["state.json"].filter((n) => existsSync(join(bunDir(), n))));
    expect(readdirSync(join(bunDir(), ".staging"))).toEqual([]);
    await expect(env.mgr.ensure("bun", { channel: "installed" })).rejects.toMatchObject({ code: "not_installed" });
  });

  it("accepts an uppercase hex digest by comparing the canonical bytes", async () => {
    const r = rel("1.4.5", 1);
    r.assets[0]!.digest = `sha256:${sha256(r.assets[0]!.archive).toUpperCase()}`;
    env.gh.add(r);
    await expect(env.mgr.ensure("bun")).resolves.toMatchObject({ version: "1.4.5" });
  });
});

describe("hostile network behaviour", () => {
  it("refuses a redirect to an unknown host without contacting it", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior.intercept = (req) => new URL(req.url).hostname === "github.com" ? { status: 302, headers: { get: (n) => (n === "location" ? "https://evil.example/bun.zip" : null) }, body: null } : undefined;
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "redirect_refused" });
    expect(env.gh.hits.some((h) => h.url.includes("evil.example"))).toBe(false);
  });

  it("refuses an HTTP downgrade, a look-alike host, credentials, other ports and redirect loops", async () => {
    for (const location of ["http://release-assets.githubusercontent.com/x", "https://release-assets.githubusercontent.com.evil.example/x", "https://user:pw@github.com/x", "https://github.com:8443/x", "ftp://github.com/x"]) {
      const e = setupEnv();
      e.gh.add(rel("1.4.5", 1));
      e.gh.behavior.intercept = (req) => new URL(req.url).hostname === "github.com" ? { status: 302, headers: { get: (n) => (n === "location" ? location : null) }, body: null } : undefined;
      await expect(e.mgr.ensure("bun"), location).rejects.toMatchObject({ code: expect.stringMatching(/redirect_refused|insecure_url|host_not_allowed/) as unknown });
      expect(e.gh.hits.length, location).toBeLessThanOrEqual(2);
      e.cleanup();
    }
    const loop = setupEnv();
    loop.gh.add(rel("1.4.5", 1));
    loop.gh.behavior.intercept = (req) => new URL(req.url).hostname === "github.com" ? { status: 302, headers: { get: (n) => (n === "location" ? req.url : null) }, body: null } : undefined;
    await expect(loop.mgr.ensure("bun")).rejects.toMatchObject({ code: "redirect_refused" });
    loop.cleanup();
  });

  it("caps the body at the size GitHub reported even when Content-Length lies or is absent", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior = { contentLength: false, extraBytes: 5_000_000, chunkSize: 4096 };
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "too_large" });
    expect(readdirSync(join(bunDir(), ".staging"))).toEqual([]);
  });

  it("refuses an archive larger than the definition allows before downloading it", async () => {
    const small: AssetDefinition = { ...BUN, maxArchiveBytes: 100 };
    const e = setupEnv({ definitions: [small] });
    e.gh.add(rel("1.4.5", 1));
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "too_large" });
    expect(e.gh.count("/download/")).toBe(0);
    e.cleanup();
  });

  it("retries transient 5xx and connection resets with backoff, and gives up after the attempt limit", async () => {
    env.gh.add(rel("1.4.5", 1));
    let fails = 2;
    env.gh.behavior.intercept = (req) => (req.url.includes("api.github.com") && fails-- > 0 ? { status: 503, headers: { get: () => null }, body: null } : undefined);
    await expect(env.mgr.ensure("bun")).resolves.toBeDefined();
    expect(env.gh.count("api.github.com")).toBe(3);

    const e = setupEnv();
    e.gh.add(rel("1.4.5", 1));
    e.gh.behavior.intercept = (req) => (req.url.includes("api.github.com") ? { status: 500, headers: { get: () => null }, body: null } : undefined);
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "http_error", retryable: true });
    expect(e.gh.count("api.github.com")).toBe(3);
    e.cleanup();
  });

  it("does not retry a 404 or a rate limit", async () => {
    env.gh.apiStatus = 404;
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "release_not_found" });
    expect(env.gh.count("api.github.com")).toBe(1);
  });

  it("applies backoff with jitter between attempts", async () => {
    const waits: number[] = [];
    const e = setupEnv({ retry: { attempts: 4, baseMs: 100, maxMs: 1000, random: () => 0.5, sleep: async (ms) => { waits.push(ms); } } });
    e.gh.add(rel("1.4.5", 1));
    e.gh.behavior.intercept = (req) => (req.url.includes("api.github.com") ? { status: 502, headers: { get: () => null }, body: null } : undefined);
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "http_error" });
    expect(waits).toEqual([50, 100, 200]);
    e.cleanup();
  });
});

describe("ETag, TTL, rate limits and offline behaviour", () => {
  it("makes no GitHub request while the installed version is inside its check interval", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    const before = env.gh.hits.length;
    for (let i = 0; i < 5; i++) await env.mgr.ensure("bun");
    env.clock.t += DAY / 2;
    await env.mgr.ensure("bun");
    // a second manager instance (a new activation) behaves the same: the check time is persisted
    await env.make().ensure("bun");
    expect(env.gh.hits.length).toBe(before);
  });

  it("revalidates with If-None-Match after the interval and downloads nothing on 304", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.clock.t += 2 * DAY;
    const h = await env.mgr.ensure("bun");
    const api = env.gh.hits.filter((x) => x.url.includes("api.github.com"));
    expect(api).toHaveLength(2);
    expect(api[1]!.headers["if-none-match"]).toBe(env.gh.etag);
    expect(env.gh.count("/download/")).toBe(1);
    expect(h.provenance.stale).toBe(false);
    // and the interval restarted
    await env.mgr.ensure("bun");
    expect(env.gh.count("api.github.com")).toBe(2);
  });

  it("installs a newer release when the answer changed and deletes the superseded one", async () => {
    env.gh.add(rel("1.4.5", 1));
    const old = await env.mgr.ensure("bun");
    env.gh.add(rel("1.5.0", 2));
    env.gh.etag = 'W/"etag-2"';
    env.clock.t += 2 * DAY;
    const h = await env.mgr.ensure("bun");
    expect(h.version).toBe("1.5.0");
    const st = await env.mgr.status("bun");
    expect(st.active?.version).toBe("1.5.0");
    expect(st.installedVersions.map((v) => v.version)).toEqual(["1.5.0"]);
    expect(existsSync(old.path)).toBe(false);
    expect(readdirSync(join(env.root, "bun")).filter((n) => !n.startsWith(".")).sort()).toEqual(["1.5.0", "state.json"]);
  });

  it("falls back to the installed version on a 403 rate limit and does not hammer GitHub afterwards", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.clock.t += 2 * DAY;
    env.gh.apiStatus = 403;
    env.gh.apiHeaders = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(env.clock.t / 1000) + 600) };
    const h = await env.mgr.ensure("bun");
    expect(h.provenance.stale).toBe(true);
    const st = await env.mgr.status("bun");
    expect(st).toMatchObject({ state: "ready", offline: true, error: { code: "rate_limited" } });
    const calls = env.gh.count("api.github.com");
    await env.mgr.ensure("bun");
    await env.mgr.ensure("bun");
    expect(env.gh.count("api.github.com")).toBe(calls);
    // a user asking explicitly bypasses the pause
    env.gh.apiStatus = undefined;
    const fresh = await env.mgr.ensure("bun", { userInitiated: true, force: true });
    expect(fresh.provenance.stale).toBe(false);
  });

  it("keeps running the installed version whatever GitHub answers instead of a release, and asks once", async () => {
    const page = Buffer.from("<html>Sign in to the network</html>");
    const cases: [string, string, () => void][] = [
      ["404", "release_not_found", () => { env.gh.apiStatus = 404; }],
      ["403 of a proxy", "http_error", () => { env.gh.apiStatus = 403; }],
      ["a sign-in page", "metadata_invalid", () => { env.gh.behavior.intercept = (req) => (req.url.includes("api.github.com") ? { status: 200, headers: { get: () => null }, body: (async function* () { yield page; })() } : undefined); }],
      ["a prerelease", "prerelease", () => { env.gh.add({ ...rel("1.5.0", 2), prerelease: true }); }],
    ];
    for (const [label, code, break_] of cases) {
      env.cleanup();
      env = setupEnv();
      env.gh.add(rel("1.4.5", 1));
      const first = await env.mgr.ensure("bun");
      env.clock.t += 2 * DAY;
      break_();
      const asked = env.gh.count("api.github.com");
      for (let i = 0; i < 3; i++) expect(await env.mgr.ensure("bun"), label).toMatchObject({ path: first.path, provenance: { stale: true } });
      expect(env.gh.count("api.github.com"), label).toBe(asked + 1);
      expect(await env.mgr.status("bun"), label).toMatchObject({ state: "ready", error: { code, retryAtMs: expect.any(Number) }, active: { version: "1.4.5" } });
    }
  });

  it("reports a rate limit with its reset time when nothing is installed", async () => {
    env.gh.apiStatus = 403;
    env.gh.apiHeaders = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" };
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "rate_limited", retryAtMs: 1_900_000_000_000 });
    env.gh.apiStatus = 429;
    env.gh.apiHeaders = { "retry-after": "30" };
    const e = setupEnv();
    e.gh.apiStatus = 429;
    e.gh.apiHeaders = { "retry-after": "30" };
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "rate_limited", retryAtMs: e.clock.t + 30_000 });
    e.cleanup();
  });

  it("offline on first use fails with a retryable error, then succeeds when the network returns", async () => {
    env.gh.add(rel("1.4.5", 1));
    let online = false;
    const real = env.gh.transport;
    const e = setupEnv({ transport: (req) => (online ? real(req) : Promise.reject(new TypeError("fetch failed"))) });
    e.gh.add(rel("1.4.5", 1));
    const real2 = e.gh.transport;
    const m = e.make({ transport: (req) => (online ? real2(req) : Promise.reject(new TypeError("fetch failed"))) });
    await expect(m.ensure("bun")).rejects.toMatchObject({ code: "network", retryable: true });
    expect(await m.status("bun")).toMatchObject({ state: "failed", offline: true, error: { code: "network" } });
    online = true;
    await expect(m.ensure("bun", { userInitiated: true })).resolves.toMatchObject({ version: "1.4.5" });
    expect(await m.status("bun")).toMatchObject({ state: "ready" });
    e.cleanup();
  });

  it("uses an installed version offline, and the installed channel never touches the network", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.clock.t += 5 * DAY;
    let online = true;
    const real = env.gh.transport;
    const m = env.make({ transport: (req) => (online ? real(req) : Promise.reject(new TypeError("fetch failed"))) });
    online = false;
    const h = await m.ensure("bun");
    expect(h).toMatchObject({ version: "1.4.5", provenance: { stale: true } });
    const hits = env.gh.hits.length;
    const probe = env.make({ transport: () => { throw new Error("network must not be used"); } });
    await expect(probe.ensure("bun", { channel: "installed" })).resolves.toMatchObject({ version: "1.4.5" });
    expect(env.gh.hits.length).toBe(hits);
  });

  it("honours the automatic-download switch: installed versions work, new downloads need a user action", async () => {
    let allow = false;
    const m = env.make({ allowNetwork: () => allow });
    env.gh.add(rel("1.4.5", 1));
    await expect(m.ensure("bun")).rejects.toMatchObject({ code: "disabled" });
    expect(env.gh.hits).toHaveLength(0);
    expect((await m.status("bun")).state).toBe("disabled");
    await expect(m.ensure("bun", { userInitiated: true })).resolves.toMatchObject({ version: "1.4.5" });
    env.clock.t += 5 * DAY;
    await expect(m.ensure("bun")).resolves.toMatchObject({ version: "1.4.5", provenance: { stale: true } });
    allow = true;
  });
});

describe("targets", () => {
  // names of the non-profile assets published on oven-sh/bun v1.4.5, copied from the real release
  const PUBLISHED = new Set(["bun-darwin-aarch64.zip", "bun-darwin-x64-baseline.zip", "bun-darwin-x64.zip", "bun-linux-aarch64-musl.zip", "bun-linux-aarch64.zip", "bun-linux-x64-baseline.zip", "bun-linux-x64-musl-baseline.zip", "bun-linux-x64-musl.zip", "bun-linux-x64.zip", "bun-windows-aarch64.zip", "bun-windows-x64-baseline.zip", "bun-windows-x64.zip"]);
  const host = (platform: NodeJS.Platform, arch: string, extra: Partial<HostFacts> = {}): HostFacts => ({ platform, arch, ...extra });

  it("maps every supported host to published official asset names", () => {
    const table: [HostFacts, string[]][] = [
      [host("win32", "x64"), ["bun-windows-x64.zip", "bun-windows-x64-baseline.zip"]],
      [host("win32", "arm64"), ["bun-windows-aarch64.zip"]],
      [host("linux", "x64", { glibc: true }), ["bun-linux-x64.zip", "bun-linux-x64-baseline.zip"]],
      [host("linux", "x64", { glibc: false }), ["bun-linux-x64-musl.zip", "bun-linux-x64-musl-baseline.zip"]],
      [host("linux", "arm64", { glibc: true }), ["bun-linux-aarch64.zip"]],
      [host("linux", "arm64", { glibc: false }), ["bun-linux-aarch64-musl.zip"]],
      [host("darwin", "x64"), ["bun-darwin-x64.zip", "bun-darwin-x64-baseline.zip"]],
      [host("darwin", "arm64"), ["bun-darwin-aarch64.zip"]],
    ];
    for (const [h, names] of table) {
      expect(variantsFor(BUN, h).map((v) => v.assetName as string), `${h.platform} ${h.arch}`).toEqual(names);
      for (const n of names) expect(PUBLISHED.has(n), n).toBe(true);
    }
    for (const v of Object.values(BUN.targets).flat()) {
      const name = v.assetName as string;
      expect(v.root).toBe(name.replace(/\.zip$/, ""));
      expect(v.executable).toBe(name.includes("windows") ? "bun.exe" : "bun");
      expect(PUBLISHED.has(name)).toBe(true);
    }
  });

  it("starts with the baseline build on a CPU without AVX2 and prefers a build that worked before", () => {
    expect(variantsFor(BUN, host("linux", "x64", { glibc: true, avx2: false }))[0]!.assetName).toBe("bun-linux-x64-baseline.zip");
    expect(variantsFor(BUN, host("win32", "x64"), "windows-x64-baseline")[0]!.target).toBe("windows-x64-baseline");
  });

  it("is unsupported before any request on 32-bit, FreeBSD and other hosts", async () => {
    for (const h of [host("win32", "ia32"), host("freebsd", "x64"), host("linux", "arm"), host("android", "arm64"), host("linux", "riscv64")]) {
      const e = setupEnv({ host: () => h });
      e.gh.add(rel("1.4.5", 1));
      await expect(e.mgr.ensure("bun"), `${h.platform} ${h.arch}`).rejects.toMatchObject({ code: "unsupported_target" });
      expect(e.gh.hits).toHaveLength(0);
      expect(existsSync(join(e.root, "bun", "1.4.5"))).toBe(false);
      expect(await e.mgr.status("bun")).toMatchObject({ state: "unsupported" });
      e.cleanup();
    }
  });

  it("falls back to the baseline build when the first build fails its smoke test, and remembers it", async () => {
    const bad = Buffer.from("NOT-RUNNABLE");
    const r = makeRelease("1.4.5", 1, ROOTS);
    r.assets[0] = { name: "bun-linux-x64.zip", archive: bunArchive("bun-linux-x64", "bun", bad) };
    env.gh.add(r);
    const h = await env.mgr.ensure("bun");
    expect(h.provenance.assetName).toBe("bun-linux-x64-baseline.zip");
    expect(h.path.replace(/\\/g, "/")).toContain("/linux-x64-baseline/");
    expect(existsSync(join(bunDir(), "1.4.5", "linux-x64"))).toBe(false);
    const downloads = (): [number, number] => [env.gh.count("/download/bun-v1.4.5/bun-linux-x64.zip"), env.gh.count("/download/bun-v1.4.5/bun-linux-x64-baseline.zip")];
    expect(downloads()).toEqual([1, 1]);
    // the same release at the next check: neither build is fetched again
    env.clock.t += 2 * DAY;
    expect((await env.mgr.ensure("bun")).path).toBe(h.path);
    expect(downloads()).toEqual([1, 1]);
    // a newer release, also after a restart: only the build that works here
    env.gh.add(rel("1.5.0", 2));
    env.clock.t += 2 * DAY;
    expect((await env.make().ensure("bun")).path.replace(/\\/g, "/")).toContain("/1.5.0/linux-x64-baseline/");
    expect(env.gh.count("/download/bun-v1.5.0/bun-linux-x64.zip")).toBe(0);
  });

  it("publishes nothing and keeps the active version when every build fails its smoke test", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.gh.add(makeRelease("1.5.0", 2, ROOTS, Buffer.from("BROKEN")));
    env.clock.t += 2 * DAY;
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "smoke_failed" });
    const failed = { state: "ready", error: { code: "smoke_failed" }, active: { version: "1.4.5" } };
    expect(await env.mgr.status("bun")).toMatchObject(failed);
    expect((await env.mgr.ensure("bun")).version).toBe("1.4.5");
    expect(await env.mgr.status("bun")).toMatchObject(failed);
    expect(existsSync(join(bunDir(), "1.5.0"))).toBe(false);
    expect((await env.mgr.ensure("bun", { channel: "installed" })).version).toBe("1.4.5");
  });
});

describe("single flight, cancellation, recovery", () => {
  it("is ready once another window installed what failed here, but not when the program is damaged", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior = { failAfterBytes: 100 };
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "network" });
    expect(await env.mgr.status("bun")).toMatchObject({ state: "failed", error: { code: "network" } });
    env.gh.behavior = {};
    const h = await env.make().ensure("bun");
    const now = await env.mgr.status("bun");
    expect(now.state).toBe("ready");
    expect(now.error).toBeUndefined();

    rmSync(h.path);
    env.gh.behavior = { failAfterBytes: 100 };
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "network" });
    expect((await env.mgr.status("bun")).state).toBe("failed");
  });

  it("a call that comes while a cancelled install is still ending gets its own install, unless it is aborted or the manager is gone", async () => {
    env.gh.add(rel("1.4.5", 1));
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 1) { reached = true; await g.p; } } };
    const first = new AbortController();
    const cut = env.mgr.ensure("bun", { signal: first.signal }).catch((e: unknown) => e);
    await untilTrue(() => reached);
    first.abort();
    expect(await cut).toMatchObject({ code: "cancelled" });
    expect(env.mgr.operations()[0]?.state).toBe("terminating");
    const again = env.mgr.ensure("bun");
    const second = new AbortController();
    const impatient = env.mgr.ensure("bun", { signal: second.signal }).catch((e: unknown) => e);
    second.abort();
    expect(await impatient).toMatchObject({ code: "cancelled" });
    env.gh.behavior = {};
    g.open();
    await expect(again).resolves.toMatchObject({ version: "1.4.5" });
  });

  it("starts nothing for a waiting call once the manager is disposed", async () => {
    env.gh.add(rel("1.4.5", 1));
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 1) { reached = true; await g.p; } } };
    const cut = env.mgr.ensure("bun").catch((e: unknown) => e);
    await untilTrue(() => reached);
    env.mgr.cancel("bun");
    const waiting = env.mgr.ensure("bun").catch((e: unknown) => e);
    env.mgr.dispose();
    const hits = env.gh.hits.length;
    g.open();
    expect(await cut).toMatchObject({ code: "cancelled" });
    expect(await waiting).toMatchObject({ code: "cancelled" });
    expect(env.gh.hits.length).toBe(hits);
  });

  it("shares one download and one smoke test between concurrent callers", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior.chunkSize = 64;
    const all = await Promise.all(Array.from({ length: 6 }, () => env.mgr.ensure("bun")));
    expect(new Set(all.map((h) => h.path)).size).toBe(1);
    expect(env.gh.count("/download/")).toBe(1);
    expect(env.smokeCalls).toHaveLength(1);
  });

  it("two managers on one storage (two windows in one process) install once", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior.chunkSize = 64;
    const other = env.make();
    await Promise.all([env.mgr.ensure("bun"), other.ensure("bun"), other.ensure("bun")]);
    expect(env.gh.count("/download/")).toBe(1);
    expect(env.smokeCalls).toHaveLength(1);
  });

  it("never exposes a half-written install while downloading, and shows a running operation with progress", async () => {
    env.gh.add(rel("1.4.5", 1));
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 2) { reached = true; await g.p; } } };
    const p = env.mgr.ensure("bun");
    await untilTrue(() => reached);
    expect(existsSync(join(bunDir(), "1.4.5"))).toBe(false);
    await expect(env.mgr.ensure("bun", { channel: "installed" })).rejects.toMatchObject({ code: "not_installed" });
    const ops = env.mgr.operations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "asset", id: "asset:bun", tool: "asset_install", state: "running", cancellable: true, progress: { phase: "downloading" } });
    expect((await env.mgr.status("bun")).state).toBe("downloading");
    g.open();
    await p;
    expect(env.mgr.operations()).toEqual([]);
  });

  it("a kernel gets the installed version at once while an update downloads, here or in another window", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.gh.add(rel("1.5.0", 2));
    env.clock.t += 2 * DAY;
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 2) { reached = true; await g.p; } } };
    const updating = env.mgr.ensure("bun");
    await untilTrue(() => reached);
    const other = env.make();
    for (const m of [env.mgr, other]) {
      const at = Date.now();
      const h = await m.ensure("bun", { lease: true });
      expect(Date.now() - at).toBeLessThan(1000);
      expect(h.version).toBe("1.4.5");
      await h.lease!.release();
      // nor does a clean-up wait for the download, or disturb it
      expect((await m.cleanup("bun")).removed).toEqual([]);
    }
    g.open();
    expect((await updating).version).toBe("1.5.0");
    other.dispose();
  });

  it("a kernel start begins a due update without waiting for it, and does not repeat one that failed", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.gh.add(makeRelease("1.5.0", 2, ROOTS, Buffer.from("BROKEN")));
    env.clock.t += 2 * DAY;
    for (let i = 0; i < 3; i++) {
      const h = await env.mgr.ensure("bun", { lease: true });
      expect(h.version).toBe("1.4.5");
      await h.lease!.release();
      await untilTrue(() => env.mgr.operations().length === 0);
    }
    expect(env.gh.count("/download/")).toBe(1 + 2); // the broken release was tried once, in both builds
    env.gh.add(rel("1.6.0", 3));
    env.clock.t += 2 * DAY;
    expect((await env.mgr.ensure("bun", { lease: true })).version).toBe("1.4.5");
    await untilTrue(() => env.mgr.operations().length === 0);
    expect((await env.mgr.status("bun")).active?.version).toBe("1.6.0");
  });

  it("looks at the host once and tells listeners about a download a few times, not once per chunk", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior = { chunkSize: 16 };
    let looks = 0;
    const m = env.make({ host: () => { looks++; return LINUX_GLIBC; } });
    const seen: number[] = [];
    m.onDidChange((e) => { if (e.status.progress?.phase === "downloading") seen.push(e.status.progress.receivedBytes); });
    await m.ensure("bun");
    const size = env.gh.releases.get("bun-v1.4.5")!.assets[0]!.archive.length;
    expect(size / 16).toBeGreaterThan(10);
    expect(looks).toBe(1);
    expect(seen.length).toBeLessThanOrEqual(3); // the clock stands still: the start, the first chunk, the end
    expect(seen.at(-1)).toBe(size);
    expect(detectHost()).toBe(detectHost());
  });

  it.runIf(process.platform === "win32")("finishes an install although something still has a new file open, without downloading again", async () => {
    env.gh.add(rel("1.4.5", 1));
    const m = env.make({ smokeTests: { bun: async ({ executable }) => { const fh = await open(executable, "r"); setTimeout(() => void fh.close(), 100); } } });
    await expect(m.ensure("bun")).resolves.toMatchObject({ version: "1.4.5" });
    expect(env.gh.count("/download/")).toBe(1);
  });

  it("cancelling a running update leaves the installed version usable and cleans the partial download", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    env.gh.add(rel("1.5.0", 2));
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i, signal) => { if (i === 2) { reached = true; await Promise.race([g.p, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]); } } };
    env.clock.t += 2 * DAY;
    const p = env.mgr.ensure("bun");
    const settled = p.then(() => "ok", (e: { code: string }) => e.code);
    await untilTrue(() => reached);
    expect(env.mgr.cancel("bun")).toBe(true);
    await expect(settled).resolves.toBe("cancelled");
    const st = await env.mgr.status("bun");
    expect(st).toMatchObject({ state: "ready", error: { code: "cancelled" }, active: { version: "1.4.5" } });
    expect(readdirSync(join(bunDir(), ".staging"))).toEqual([]);
    expect(readdirSync(join(bunDir(), ".downloads"))).toEqual([]);
    expect(existsSync(join(bunDir(), "1.5.0"))).toBe(false);
    const still = await env.mgr.ensure("bun", { channel: "installed" });
    expect(readFileSync(still.path).toString().endsWith("1.4.5")).toBe(true);
    g.open();
  });

  it("aborts only the caller that aborted while others still wait; the last one to leave stops the work", async () => {
    env.gh.add(rel("1.4.5", 1));
    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i, signal) => { if (i === 1) { reached = true; await Promise.race([g.p, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]); } } };
    const a = new AbortController();
    const b = new AbortController();
    const pa = env.mgr.ensure("bun", { signal: a.signal }).then(() => "ok", (e: { code: string }) => e.code);
    const pb = env.mgr.ensure("bun", { signal: b.signal }).then(() => "ok", (e: { code: string }) => e.code);
    await untilTrue(() => reached);
    a.abort();
    await expect(pa).resolves.toBe("cancelled");
    expect(env.mgr.operations()).toHaveLength(1);
    g.open();
    await expect(pb).resolves.toBe("ok");

    const e2 = setupEnv();
    e2.gh.add(rel("1.4.5", 1));
    const g2 = gate();
    let r2 = false;
    e2.gh.behavior = { chunkSize: 64, beforeChunk: async (i, signal) => { if (i === 1) { r2 = true; await Promise.race([g2.p, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]); } } };
    const c = new AbortController();
    const pc = e2.mgr.ensure("bun", { signal: c.signal }).then(() => "ok", (e: { code: string }) => e.code);
    await untilTrue(() => r2);
    c.abort();
    await expect(pc).resolves.toBe("cancelled");
    await untilTrue(() => e2.mgr.operations().length === 0);
    expect(existsSync(join(e2.root, "bun", "1.4.5"))).toBe(false);
    e2.cleanup();
  });

  it("recovers from an interrupted download: the partial file is never installed and the next run succeeds", async () => {
    env.gh.add(rel("1.4.5", 1));
    env.gh.behavior = { chunkSize: 32, failAfterBytes: 100 };
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "network" });
    expect(env.gh.count("/download/")).toBe(3); // every attempt requests the asset again
    expect(readdirSync(join(bunDir(), ".staging")).flatMap((d) => readdirSync(join(bunDir(), ".staging", d)))).toEqual([]);
    expect(existsSync(join(bunDir(), "1.4.5"))).toBe(false);
    env.gh.behavior = {};
    await expect(env.mgr.ensure("bun", { userInitiated: true })).resolves.toMatchObject({ version: "1.4.5" });
  });

  it("recovers from a crashed installer: leftover staging directories and trash are swept under the lock", async () => {
    env.gh.add(rel("1.4.5", 1));
    mkdirSync(join(bunDir(), ".staging", "deadbeef", "tree"), { recursive: true });
    writeFileSync(join(bunDir(), ".staging", "deadbeef", "archive.partial"), "half");
    mkdirSync(join(bunDir(), ".trash", "old"), { recursive: true });
    await env.mgr.ensure("bun");
    expect(readdirSync(join(bunDir(), ".staging"))).toEqual([]);
    expect(existsSync(join(bunDir(), ".trash", "old"))).toBe(false);
  });

  it("a size short of what GitHub reported is retried and then refused", async () => {
    const r = rel("1.4.5", 1);
    r.assets[0]!.size = r.assets[0]!.archive.length + 10;
    r.assets[1]!.size = r.assets[1]!.archive.length + 10;
    env.gh.add(r);
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "size_mismatch" });
  });
});

describe("leases, cleanup, repair and storage", () => {
  const releaseVersions = async (versions: string[]): Promise<void> => {
    let id = 100;
    for (const v of versions) {
      env.gh.add(rel(v, id++));
      env.gh.etag = `W/"${v}"`;
      env.clock.t += 2 * DAY;
      await env.mgr.ensure("bun");
    }
  };

  it("deletes superseded versions at once but keeps a leased one until it is released", async () => {
    await releaseVersions(["1.0.0"]);
    const old = await env.mgr.ensure("bun", { lease: true });
    await releaseVersions(["1.1.0", "1.2.0", "1.3.0"]);
    const versions = async (): Promise<string[]> => (await env.mgr.status("bun")).installedVersions.map((v) => v.version);
    expect(await versions()).toEqual(["1.3.0", "1.0.0"]);
    expect((await env.mgr.cleanup("bun")).warnings.join()).toMatch(/1\.0\.0.*in use/);
    expect(existsSync(old.path)).toBe(true);
    await old.lease!.release();
    const after = await env.mgr.cleanup("bun");
    expect(after.removed.some((r) => r.startsWith("1.0.0"))).toBe(true);
    expect(existsSync(old.path)).toBe(false);
    expect(await versions()).toEqual(["1.3.0"]);
  });

  it("deletes versions and state files no record names, but not a leased version or the newest damaged state", async () => {
    await releaseVersions(["1.0.0"]);
    const h = await env.mgr.ensure("bun");
    const orphan = (version: string): string => {
      const at = join(bunDir(), version, "linux-x64", "a".repeat(64));
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "bun"), "12345");
      return at;
    };
    const cut = orphan("1.1.0");
    const leased = orphan("1.2.0");
    mkdirSync(join(bunDir(), ".leases"), { recursive: true });
    writeFileSync(join(bunDir(), ".leases", "held.json"), JSON.stringify({ pid: process.pid, host: hostname(), dir: `1.2.0/linux-x64/${"a".repeat(64)}` }));
    for (const n of ["state.json.0123456789ab.tmp", "state.json.corrupt-1700000000001", "state.json.corrupt-1700000000003", "state.json.corrupt-1700000000002"]) writeFileSync(join(bunDir(), n), "x");
    expect(await env.mgr.cleanup("bun")).toMatchObject({ removed: ["1.1.0 linux-x64"], freedBytes: 5, warnings: [] });
    expect(existsSync(cut)).toBe(false);
    expect(existsSync(leased)).toBe(true);
    expect(existsSync(h.path)).toBe(true);
    expect(readdirSync(bunDir()).filter((n) => !n.startsWith(".")).sort()).toEqual(["1.0.0", "1.2.0", "state.json", "state.json.corrupt-1700000000003"]);
  });

  it("gives up a lease nobody renews although its pid is alive or its host unknown, but not right after a sleep", async () => {
    await releaseVersions(["1.0.0"]);
    const held = await env.mgr.ensure("bun", { lease: true });
    const dir = join(bunDir(), ".leases");
    const [name] = readdirSync(dir);
    const { dir: version } = JSON.parse(readFileSync(join(dir, name!), "utf8")) as { dir: string };
    writeFileSync(join(dir, "gone.json"), JSON.stringify({ pid: process.pid, host: "a-container-that-was-rebuilt", dir: version }));
    await releaseVersions(["1.1.0"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const minutes = (n: number): void => { vi.setSystemTime(Date.now() + n * 60_000); };
      await held.lease!.release();
      minutes(60); // the first look after a long sleep proves nothing
      await env.mgr.cleanup("bun");
      expect(existsSync(held.path)).toBe(true);
      utimesSync(join(dir, "gone.json"), new Date(), new Date()); // renewed after waking up
      minutes(6);
      await env.mgr.cleanup("bun");
      expect(existsSync(held.path)).toBe(true);
      minutes(60);
      await env.mgr.cleanup("bun");
      minutes(6);
      await env.mgr.cleanup("bun");
      expect(existsSync(held.path)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a lease whose process is gone", async () => {
    await releaseVersions(["1.0.0"]);
    const m = env.make({ isLeaseLive: () => true });
    const old = await m.ensure("bun", { lease: true });
    await releaseVersions(["1.1.0"]);
    expect((await m.cleanup("bun")).warnings.join()).toContain("in use");
    const dead = env.make({ isLeaseLive: () => false });
    const r = await dead.cleanup("bun");
    expect(r.removed.some((x) => x.startsWith("1.0.0"))).toBe(true);
    expect(existsSync(old.path)).toBe(false);
  });

  it("repair verifies the active install by content, reinstalls a damaged one", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun");
    expect(await env.mgr.repair("bun")).toEqual({ action: "none" });
    const original = readFileSync(h.path);
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0]! ^ 0xff; // same size: the cheap check cannot see it
    chmodSync(h.path, 0o700);
    writeFileSync(h.path, tampered);
    expect(await env.mgr.repair("bun", { userInitiated: true })).toEqual({ action: "reinstalled" });
    const fixed = await env.mgr.ensure("bun", { channel: "installed" });
    expect(readFileSync(fixed.path).equals(original)).toBe(true);

    env.gh.add(rel("1.5.0", 2));
    env.gh.etag = 'W/"2"';
    env.clock.t += 2 * DAY;
    const v2 = await env.mgr.ensure("bun");
    writeFileSync(v2.path, Buffer.alloc(3));
    expect(await env.mgr.repair("bun")).toEqual({ action: "reinstalled" });
    expect((await env.mgr.ensure("bun", { channel: "installed" })).version).toBe("1.5.0");
  });

  it("reinstall downloads again and replaces the same version in place unless it is leased", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun", { lease: true });
    await expect(env.mgr.reinstall("bun")).rejects.toMatchObject({ code: "in_use" });
    expect(readFileSync(h.path).length).toBeGreaterThan(0);
    await h.lease!.release();
    const again = await env.mgr.reinstall("bun");
    expect(again.version).toBe("1.4.5");
    expect(env.gh.count("/download/")).toBe(2);
  });

  it("replaces a deleted or truncated executable on the next ensure", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun");
    rmSync(h.path);
    const again = await env.mgr.ensure("bun");
    expect(readFileSync(again.path).length).toBeGreaterThan(0);
    expect(env.gh.count("/download/")).toBe(1 + 1);
  });

  it("adopts installs found on disk when the state file is lost or corrupt", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun");
    writeFileSync(join(bunDir(), "state.json"), "{ not json");
    const m = env.make({ transport: () => { throw new Error("offline"); } });
    expect((await m.status("bun")).active?.version).toBe("1.4.5");
    const again = await m.ensure("bun", { channel: "installed" });
    expect(again.path).toBe(h.path);
    expect(readdirSync(bunDir()).some((n) => n.startsWith("state.json.corrupt-"))).toBe(true);
  });

  it("does not set aside a state file it merely could not read", async () => {
    env.gh.add(rel("1.4.5", 1));
    await env.mgr.ensure("bun");
    const state = join(bunDir(), "state.json");
    rmSync(state);
    mkdirSync(state); // exists, and no read of it succeeds
    const m = env.make({ transport: () => { throw new Error("offline"); } });
    expect((await m.status("bun")).active?.version).toBe("1.4.5");
    expect(readdirSync(bunDir()).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });

  it("writes the state while someone else is reading it", async () => {
    const file = join(env.dir, "state.json");
    await writeJsonAtomic(file, { n: 0 });
    // On Windows a file that is open cannot be replaced; the reader is gone a moment later.
    const reader = await open(file, "r");
    const closed = new Promise<void>((r) => setTimeout(() => void reader.close().then(r), 60));
    await writeJsonAtomic(file, { n: 1 });
    await closed;
    expect(await readJson(file)).toEqual({ n: 1 });
    expect(readdirSync(env.dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("creates private directories (0700) and files (0600) and refuses a symlinked or foreign storage root", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun");
    const mode = (p: string): number => statSync(p).mode & 0o777;
    expect(mode(env.root)).toBe(0o700);
    expect(mode(bunDir())).toBe(0o700);
    expect(mode(join(bunDir(), "state.json"))).toBe(0o600);
    expect(mode(h.path)).toBe(0o700);
    expect(mode(join(h.path, "..", ".codemcp-install.json"))).toBe(0o600);
    const evil = setupEnv();
    mkdirSync(join(evil.dir, "elsewhere"));
    symlinkSync(join(evil.dir, "elsewhere"), evil.root);
    evil.gh.add(rel("1.4.5", 1));
    await expect(evil.mgr.ensure("bun")).rejects.toMatchObject({ code: "storage" });
    expect(lstatSync(evil.root).isSymbolicLink()).toBe(true);
    evil.cleanup();
  });

  it.skipIf(process.platform === "win32")("does not trust an installed program another user could have modified", async () => {
    env.gh.add(rel("1.4.5", 1));
    const h = await env.mgr.ensure("bun");
    chmodSync(h.path, 0o777);
    const again = await env.mgr.ensure("bun");
    expect(statSync(again.path).mode & 0o022).toBe(0);
    expect(env.gh.count("/download/")).toBe(2);
  });
});

describe("the Bun backend on the managed Bun", () => {
  it("downloads for a kernel but never for a look, not even right after a cancelled install", async () => {
    env.gh.add(rel("1.4.5", 1));
    const backend = createBunBackend({ resolveBun: bunResolverFromAssets(env.mgr), workerPath: join(env.dir, "no-worker.js") });
    const signal = new AbortController().signal;
    expect(await backend.probe(signal)).toMatchObject({ state: "unavailable", installable: true, reason: expect.stringContaining("not been downloaded") });
    expect(env.gh.hits).toEqual([]);

    const g = gate();
    let reached = false;
    env.gh.behavior = { chunkSize: 64, beforeChunk: async (i) => { if (i === 1) { reached = true; await g.p; } } };
    const installing = env.mgr.ensure("bun").catch((e: unknown) => e);
    await untilTrue(() => reached);
    expect(await backend.probe(signal)).toMatchObject({ state: "provisioning", installable: true });
    env.mgr.cancel("bun");
    g.open();
    expect(await installing).toMatchObject({ code: "cancelled" });
    env.gh.behavior = {};
    const hits = env.gh.hits.length;
    expect(await backend.probe(signal)).toMatchObject({ state: "unavailable", installable: true });
    expect(env.gh.hits.length).toBe(hits);

    // starting a kernel is what installs it (this one then fails for want of a worker script)
    const spec: KernelSpec = { runtime: "bun", cwd: env.dir, dir: env.dir, env: {}, nonce: "n", maxFrameBytes: 1024 };
    await expect(backend.start(spec, signal)).rejects.toMatchObject({ message: expect.stringContaining("worker is missing") });
    expect((await env.mgr.status("bun")).active?.version).toBe("1.4.5");
    // and with it installed a look past the check interval still asks nobody
    env.clock.t += 5 * DAY;
    const after = env.gh.hits.length;
    await backend.probe(signal);
    expect(env.gh.hits.length).toBe(after);
  });
});

describe("channels", () => {
  it("pinned installs exactly the pinned tag via the tag endpoint and then never asks again", async () => {
    const pinned: AssetDefinition = { ...BUN, channel: "pinned", releaseTag: "bun-v1.0.0" };
    const e = setupEnv({ definitions: [pinned] });
    e.gh.add(rel("1.0.0", 1), false).add(rel("2.0.0", 2));
    const h = await e.mgr.ensure("bun");
    expect(h.version).toBe("1.0.0");
    expect(e.gh.hits[0]!.url).toBe("https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.0.0");
    e.clock.t += 30 * DAY;
    const n = e.gh.hits.length;
    await e.mgr.ensure("bun");
    expect(e.gh.hits.length).toBe(n);
    e.cleanup();
  });

  it("pinned refuses a response for a different tag than the one requested", async () => {
    const pinned: AssetDefinition = { ...BUN, channel: "pinned", releaseTag: "bun-v1.0.0" };
    const e = setupEnv({ definitions: [pinned] });
    e.gh.releases.set("bun-v1.0.0", rel("1.1.0", 5));
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "tag_mismatch" });
    e.cleanup();
  });

  it("compatible keeps an installed in-range version when latest is outside the range, and refuses when none is", async () => {
    const compat: AssetDefinition = { ...BUN, channel: "compatible", compatibleRange: ">=1.0.0 <2.0.0" };
    const e = setupEnv({ definitions: [compat] });
    e.gh.add(rel("2.1.0", 9));
    await expect(e.mgr.ensure("bun")).rejects.toMatchObject({ code: "incompatible" });
    e.gh.add(rel("1.5.0", 7));
    e.gh.etag = 'W/"x"';
    e.clock.t += 2 * DAY;
    await e.mgr.ensure("bun");
    e.gh.add(rel("2.2.0", 10));
    e.gh.etag = 'W/"y"';
    e.clock.t += 2 * DAY;
    const h = await e.mgr.ensure("bun");
    expect(h.version).toBe("1.5.0");
    expect(h.provenance.stale).toBe(false);
    e.cleanup();
  });

  it("resolve reports the release the channel would install without installing it", async () => {
    env.gh.add(rel("1.4.5", 77));
    const r = await env.mgr.resolve("bun");
    expect(r).toMatchObject({ tag: "bun-v1.4.5", releaseId: 77, assetName: "bun-linux-x64.zip", fromCache: false });
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(env.gh.count("/download/")).toBe(0);
    expect((await env.mgr.resolve("bun")).fromCache).toBe(true);
  });

  it("only knows the bundled definitions", async () => {
    await expect(env.mgr.ensure("deno")).rejects.toMatchObject({ code: "unknown_asset" });
    expect(() => createAssetManager({ root: env.root, definitions: [{ ...BUN, id: "../escape" }] })).toThrow();
  });
});

void LINUX_GLIBC;
