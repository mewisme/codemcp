// The Camoufox asset definition against the real Asset Manager and a scripted GitHub: platform mapping, the pinned release and its
// digest rules, hostile archives, resume/cancel/supersede/offline of a large download. The archive is a small stand-in with the real
// shape (flat layout, helper files, executables); the real release is checked by the opt-in live test.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAMOUFOX, type AssetDefinition, type AssetStatus } from "../src/workspace/assets/index.js";
import { compareVersions } from "../src/workspace/assets/github.js";
import { namesVersion } from "../src/workspace/assets/smoke.js";
import { variantsFor, type HostFacts } from "../src/workspace/assets/target.js";
import { LINUX_GLIBC, fixtureSmoke, setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, buildZip, sha256, type FixtureRelease, type ZipEntry } from "./support/assets-fixture.js";

const TAG = "v159.0-beta.48";
const WIN: HostFacts = { platform: "win32", arch: "x64" };
const VERSION = "159.0-beta.48";

/** The shape of the real archive: program and helpers at the top, nothing wrapped in a root directory. */
const archive = (extra: ZipEntry[] = [], program: Buffer = GOOD_BINARY): Buffer =>
  buildZip([
    { name: "camoucat.exe", data: program, mode: 0o755 },
    { name: "camoufox.cfg", data: Buffer.from("// config\n".repeat(20)) },
    { name: "browser/", type: "dir" },
    { name: "browser/omni.ja", data: Buffer.alloc(5000, 3) },
    { name: "fonts/", type: "dir" },
    { name: "fonts/a.ttf", data: Buffer.alloc(40_000, 9) },
    { name: "helper", data: Buffer.from("#!helper"), mode: 0o755 },
    ...extra,
  ]);

const release = (tag = TAG, id = 380139564, zip = archive()): FixtureRelease => ({
  id,
  tag,
  repo: "mewisme/camoucat-mirror",
  assets: [{ name: `camoucat-${tag.slice(1)}-win.x86_64.zip`, archive: zip }, { name: `camoucat-${tag.slice(1)}-lin.x86_64.zip`, archive: zip }],
});

let env: Env;
const make = (over: Partial<AssetDefinition> = {}, host: HostFacts = WIN) =>
  env.make({ definitions: [{ ...CAMOUFOX, ...over }], host: () => host, smokeTests: { camoufox: async (c) => { env.smokeCalls.push(c.executable); await fixtureSmoke(c); } } });
beforeEach(() => { env = setupEnv(); });
afterEach(() => { env.cleanup(); });

const states = (m: ReturnType<typeof make>): AssetStatus["state"][] => { const out: AssetStatus["state"][] = []; m.onDidChange((e) => { if (out.at(-1) !== e.status.state) out.push(e.status.state); }); return out; };
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const dirOf = (): string => join(env.root, "camoufox");
const staged = (root: string): string[] => (existsSync(join(root, "camoufox", ".staging")) ? readdirSync(join(root, "camoufox", ".staging")) : []);
/** The downloads kept for a later run, by name and size. */
const kept = (): [string, number][] => (existsSync(join(dirOf(), ".downloads")) ? readdirSync(join(dirOf(), ".downloads")).map((n) => [n, statSync(join(dirOf(), ".downloads", n)).size]) : []);

describe("the definition", () => {
  it("maps each supported host to the asset the release publishes and the executable inside it", () => {
    const want: [HostFacts, string, string, string][] = [
      [{ platform: "win32", arch: "x64" }, "win-x64", "camoucat-{version}-win.x86_64.zip", "camoucat.exe"],
      [{ platform: "linux", arch: "x64", glibc: true }, "linux-x64", "camoucat-{version}-lin.x86_64.zip", "camoucat"],
      [{ platform: "linux", arch: "arm64", glibc: true }, "linux-arm64", "camoucat-{version}-lin.arm64.zip", "camoucat"],
      [{ platform: "darwin", arch: "arm64" }, "darwin-arm64", "camoucat-{version}-mac.arm64.zip", "Camoucat.app/Contents/MacOS/camoucat"],
      [{ platform: "darwin", arch: "x64" }, "darwin-x64", "camoucat-{version}-mac.x86_64.zip", "Camoucat.app/Contents/MacOS/camoucat"],
    ];
    for (const [host, target, name, exe] of want) {
      const [v, ...fallbacks] = variantsFor(CAMOUFOX, host);
      expect(v, target).toMatchObject({ target, assetName: name, executable: exe, root: "" });
      expect(fallbacks).toEqual([]);
    }
  });

  it("follows the mirror's latest release, whose tag may have two or three version numbers", () => {
    expect(CAMOUFOX).toMatchObject({ channel: "latest", source: { owner: "mewisme", repo: "camoucat-mirror" }, verification: "github-digest" });
    expect(CAMOUFOX.releaseTag).toBeUndefined();
    expect(CAMOUFOX.source.tagPattern.exec(TAG)?.[1]).toBe(VERSION);
    expect(CAMOUFOX.source.tagPattern.exec("v158.0.1-beta.41")?.[1]).toBe("158.0.1-beta.41");
    for (const bad of ["159.0-beta.48", "v159.0", "v159.0-beta.48-evil", "v159.0-rc.1", "font-bundle-v2"]) expect(CAMOUFOX.source.tagPattern.test(bad), bad).toBe(false);
  });

  it("says plainly that a platform has no build instead of picking another browser", async () => {
    for (const host of [{ platform: "win32", arch: "arm64" }, { platform: "win32", arch: "ia32" }, { platform: "linux", arch: "x64", glibc: false }, { platform: "linux", arch: "arm", glibc: true }, { platform: "freebsd", arch: "x64" }] as HostFacts[]) {
      expect(() => variantsFor(CAMOUFOX, host), `${host.platform}-${host.arch}`).toThrowError(/no build for this system/);
      const e = setupEnv();
      const m = e.make({ definitions: [CAMOUFOX], host: () => host });
      await expect(m.ensure("camoufox", { userInitiated: true })).rejects.toMatchObject({ code: "unsupported_target" });
      expect(await m.status("camoufox")).toMatchObject({ state: "unsupported" });
      expect(e.gh.hits).toEqual([]);
      e.cleanup();
    }
  });

  it("allows what the real archives need: thousands of files, 2.6 GB unpacked, deep macOS bundles, one large file", () => {
    expect(CAMOUFOX.maxEntries).toBeGreaterThanOrEqual(2417);
    expect(CAMOUFOX.maxExtractedBytes).toBeGreaterThanOrEqual(2_653_328_572);
    expect(CAMOUFOX.maxArchiveBytes).toBeGreaterThanOrEqual(1_354_248_940);
    expect(CAMOUFOX.maxEntryBytes).toBeGreaterThanOrEqual(192_123_488);
    expect(CAMOUFOX.maxDepth).toBeGreaterThanOrEqual(10);
    expect(CAMOUFOX.maxEntryBytes).toBeLessThan(CAMOUFOX.maxExtractedBytes);
  });

  it("orders beta releases of one version by their number", () => {
    expect(compareVersions("152.0.4-beta.30", "152.0.4-beta.9")).toBe(1);
    expect(compareVersions("152.0.4-beta.30", "152.0.5-beta.1")).toBe(-1);
    expect(compareVersions("152.0.4-beta.30", "152.0.4-beta.30")).toBe(0);
    expect(compareVersions("1.4.5", "1.10.0")).toBe(-1);
    expect(compareVersions("159.0.1-beta.49", "159.0-beta.50")).toBe(1);
  });
});

describe("installing the latest release", () => {
  it("downloads the version-named asset, verifies it, unpacks everything and records the real size", async () => {
    const zip = archive();
    env.gh.add(release(TAG, 380139564, zip));
    const m = make();
    const seen = states(m);
    const ticks: { phase: string; received: number; total?: number }[] = [];
    m.onDidChange((e) => { const p = e.status.progress; if (p && p.phase === "extracting") ticks.push({ phase: p.phase, received: p.receivedBytes, ...(p.totalBytes === undefined ? {} : { total: p.totalBytes }) }); });
    const h = await m.ensure("camoufox");
    expect(h).toMatchObject({ version: VERSION, tag: TAG, digest: sha256(zip) });
    expect(h.provenance).toMatchObject({ level: "github-digest", signed: false, stale: false, source: "github.com/mewisme/camoucat-mirror", assetName: `camoucat-${VERSION}-win.x86_64.zip`, releaseId: 380139564 });
    expect(h.path.replace(/\\/g, "/")).toMatch(/assets\/camoufox\/159\.0-beta\.48\/win-x64\/[0-9a-f]{64}\/camoucat\.exe$/);
    expect(readFileSync(h.path).equals(GOOD_BINARY)).toBe(true);
    const dir = join(h.path, "..");
    expect(statSync(join(dir, "fonts", "a.ttf")).size).toBe(40_000);
    expect(existsSync(join(dir, "browser", "omni.ja"))).toBe(true);
    expect(seen).toEqual(["resolving", "downloading", "verifying", "extracting", "smokeTesting", "installed", "ready"]);
    expect(env.gh.hits.map((x) => new URL(x.url).pathname)).toEqual([
      "/repos/mewisme/camoucat-mirror/releases/latest",
      `/mewisme/camoucat-mirror/releases/download/v159.0-beta.48/camoucat-${VERSION}-win.x86_64.zip`,
      `/blob/v159.0-beta.48/camoucat-${VERSION}-win.x86_64.zip`,
    ]);
    const total = GOOD_BINARY.length + 200 + 5000 + 40_000 + 8;
    expect(await m.status("camoufox")).toMatchObject({ state: "ready", channel: "latest", target: "win-x64", active: { tag: TAG, size: total } });
    expect(ticks.at(-1)).toEqual({ phase: "extracting", received: total, total });
    expect(env.smokeCalls).toHaveLength(1);
  });

  it("does not ask the network again for a release that was checked recently", async () => {
    env.gh.add(release());
    const m = make();
    const first = await m.ensure("camoufox");
    const hits = env.gh.hits.length;
    expect((await m.ensure("camoufox")).path).toBe(first.path);
    expect((await make().ensure("camoufox")).path).toBe(first.path);
    expect(env.gh.hits.length).toBe(hits);
  });

  it("keeps the repository it was pinned to: a release that names another repository is refused", async () => {
    env.gh.add({ ...release(), html: `https://github.com/daijro/camoufox/releases/tag/${TAG}` });
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "metadata_invalid" });
    expect(env.gh.count("/download/")).toBe(0);
  });

  it("refuses a prerelease and a download address on another repository or release", async () => {
    env.gh.add({ ...release(), prerelease: true });
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "prerelease" });
    const e = setupEnv();
    const r = release();
    r.assets[0]!.url = `https://github.com/evil/camoucat-mirror/releases/download/${TAG}/${r.assets[0]!.name}`;
    e.gh.add(r);
    await expect(e.make({ definitions: [CAMOUFOX], host: () => WIN }).ensure("camoufox")).rejects.toMatchObject({ code: "tag_mismatch" });
    expect(e.gh.count("/download/")).toBe(0);
    e.cleanup();
  });

  it("fails closed without a usable SHA-256 and rejects a download that does not match it", async () => {
    for (const [digest, code] of [[null, "digest_missing"], ["md5:" + "a".repeat(32), "digest_malformed"], [`sha256:${"0".repeat(64)}`, "digest_mismatch"]] as const) {
      const e = setupEnv();
      const r = release();
      r.assets[0]!.digest = digest;
      e.gh.add(r);
      const m = e.make({ definitions: [CAMOUFOX], host: () => WIN, smokeTests: { camoufox: fixtureSmoke } });
      await expect(m.ensure("camoufox"), String(digest)).rejects.toMatchObject({ code });
      expect(e.gh.count("/download/") > 0, String(digest)).toBe(code === "digest_mismatch");
      await expect(m.ensure("camoufox", { channel: "installed" })).rejects.toMatchObject({ code: "not_installed" });
      expect(staged(e.root)).toEqual([]);
      e.cleanup();
    }
  });

  it("refuses a release that lacks the asset for this host", async () => {
    const r = release();
    r.assets = r.assets.filter((a) => !a.name.includes("win"));
    env.gh.add(r);
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "asset_not_found" });
  });

  it("refuses an archive larger than the asset allows before downloading it", async () => {
    env.gh.add(release());
    await expect(make({ maxArchiveBytes: 100 }).ensure("camoufox")).rejects.toMatchObject({ code: "too_large" });
    expect(env.gh.count("/download/")).toBe(0);
  });

  it("refuses before downloading when the archive and what it unpacks to cannot both fit on the disk", async () => {
    const zip = archive();
    env.gh.add(release(TAG, 1, zip));
    const on = (free: number) => env.make({ definitions: [CAMOUFOX], host: () => WIN, smokeTests: { camoufox: fixtureSmoke }, freeBytes: async () => free });
    await expect(on(zip.length * 2.8).ensure("camoufox")).rejects.toMatchObject({ code: "storage", message: expect.stringContaining("free disk space") });
    expect(env.gh.count("/download/")).toBe(0);
    await expect(on(zip.length * 3).ensure("camoufox")).resolves.toMatchObject({ tag: TAG });
  });

  it("a program that fails its health check is never published", async () => {
    env.gh.add(release(TAG, 1, archive([], Buffer.from("not the browser"))));
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "smoke_failed" });
    await expect(make().ensure("camoufox", { channel: "installed" })).rejects.toMatchObject({ code: "not_installed" });
    expect(readdirSync(dirOf()).filter((n) => /^\d/.test(n))).toEqual([]);
  });
});

describe("hostile archives are refused whole, before anything is published", () => {
  const cases: [string, ZipEntry[], Partial<AssetDefinition>?][] = [
    ["a path that climbs out", [{ name: "../evil.dll", data: Buffer.from("x") }]],
    ["a nested climb", [{ name: "fonts/../../evil.dll", data: Buffer.from("x") }]],
    ["an absolute path", [{ name: "/etc/evil", data: Buffer.from("x") }]],
    ["a drive path", [{ name: "C:/evil.dll", data: Buffer.from("x") }]],
    ["a backslash path", [{ name: "fonts\\evil.dll", data: Buffer.from("x") }]],
    ["a reserved device name", [{ name: "fonts/NUL", data: Buffer.from("x") }]],
    ["a symbolic link", [{ name: "fonts/link", type: "symlink", data: Buffer.from("/etc/passwd") }]],
    ["a fifo", [{ name: "pipe", type: "fifo" }]],
    ["a Windows junction", [{ name: "junction", data: Buffer.from("x"), host: 0, dosAttrs: 0x400 }]],
    ["a duplicate of the program", [{ name: "camoucat.exe", data: Buffer.from("other") }]],
    ["a case-folded duplicate", [{ name: "CAMOUCAT.EXE", data: Buffer.from("other") }]],
    ["a file used as a directory", [{ name: "helper/inside", data: Buffer.from("x") }]],
    ["a header that lies about the size", [{ name: "fonts/bomb.ttf", data: Buffer.alloc(300_000), lieUsize: 10 }]],
    ["more entries than the definition allows", [{ name: "a", data: Buffer.from("1") }, { name: "b", data: Buffer.from("2") }], { maxEntries: 8 }],
    ["more bytes than the definition allows", [{ name: "fonts/big.ttf", data: Buffer.alloc(80_000, 1), method: 0 }], { maxExtractedBytes: 100_000, maxEntryBytes: 100_000 }],
    ["one file above the per-file cap", [{ name: "fonts/big.ttf", data: Buffer.alloc(80_000, 1), method: 0 }], { maxEntryBytes: 60_000 }],
    ["nesting deeper than allowed", [{ name: "a/b/c/d/e/f/g/h/i/j/k/l/m/x.txt", data: Buffer.from("x") }]],
  ];
  for (const [label, extra, over] of cases) {
    it(label, async () => {
      env.gh.add(release(TAG, 1, archive(extra)));
      const m = make(over);
      await expect(m.ensure("camoufox"), label).rejects.toMatchObject({ code: "unsafe_archive" });
      await expect(m.ensure("camoufox", { channel: "installed" })).rejects.toMatchObject({ code: "not_installed" });
      expect(readdirSync(dirOf()).filter((n) => /^\d/.test(n))).toEqual([]);
    });
  }

  it("an implausible compression ratio is a bomb even with honest headers", async () => {
    env.gh.add(release(TAG, 1, archive([{ name: "fonts/zeros.bin", data: Buffer.alloc(8_000_000) }])));
    await expect(make({ maxExtractedBytes: 50_000_000, maxEntryBytes: 50_000_000 }).ensure("camoufox")).rejects.toMatchObject({ code: "unsafe_archive" });
  });

  it("a rooted archive is not the layout this build ships: only a flat archive is accepted", async () => {
    const rooted = buildZip([{ name: "camoufox/", type: "dir" }, { name: "camoufox/camoucat.exe", data: GOOD_BINARY, mode: 0o755 }]);
    env.gh.add(release(TAG, 1, rooted));
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "unsafe_archive" });
  });
});

describe("a large download", () => {
  it("continues a dropped transfer from where it stopped and still verifies the whole file", async () => {
    const zip = archive([{ name: "fonts/more.ttf", data: Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7 + (i >> 3)) & 255)), method: 0 }]);
    env.gh.add(release(TAG, 1, zip));
    env.gh.behavior = { chunkSize: 4096, failAfterBytes: 30_000, failTimes: 1, supportRange: true };
    const h = await make().ensure("camoufox");
    expect(h.digest).toBe(sha256(zip));
    expect(env.gh.ranges).toHaveLength(1);
    expect(env.gh.ranges[0]!).toBeGreaterThan(0);
    expect(env.gh.ranges[0]!).toBeLessThan(zip.length);
    expect(env.gh.count("/download/")).toBe(2);
  });

  it("starts over when the server ignores the range, and never trusts a different range", async () => {
    const zip = archive();
    env.gh.add(release(TAG, 1, zip));
    env.gh.behavior = { chunkSize: 128, failAfterBytes: 400, failTimes: 1 };
    await expect(make().ensure("camoufox")).resolves.toMatchObject({ digest: sha256(zip) });
    expect(env.gh.ranges).toEqual([]);

    const e = setupEnv();
    e.gh.add(release(TAG, 1, zip));
    e.gh.behavior = { chunkSize: 128, failAfterBytes: 400, failTimes: 1, intercept: (req) => (req.headers["range"] !== undefined ? { status: 206, headers: { get: (n: string) => (n === "content-range" ? "bytes 0-99/100" : null) }, body: null } : undefined) };
    await expect(e.make({ definitions: [CAMOUFOX], host: () => WIN, smokeTests: { camoufox: fixtureSmoke } }).ensure("camoufox")).rejects.toMatchObject({ code: "http_error" });
    expect(staged(e.root)).toEqual([]);
    e.cleanup();
  });

  it("continues in a later run from what an interrupted one kept: a failing connection, or a window that closed", async () => {
    const zip = archive();
    env.gh.add(release(TAG, 1, zip));
    env.gh.behavior = { chunkSize: 128, failAfterBytes: 400, failTimes: 3 };
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "network" });
    expect(kept()).toEqual([[`${sha256(zip)}.partial`, 400]]);

    let reached = false;
    env.gh.behavior = { chunkSize: 128, supportRange: true, beforeChunk: async (i, signal) => { if (i === 2) { reached = true; await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })); } } };
    const closing = make();
    const cut = closing.ensure("camoufox").catch((e: unknown) => e);
    for (let i = 0; i < 400 && !reached; i++) await new Promise((r) => setTimeout(r, 5));
    closing.dispose();
    expect(await cut).toMatchObject({ code: "cancelled" });
    expect(env.gh.ranges).toEqual([400]);
    const [[, size]] = kept() as [[string, number]];
    expect(size).toBeGreaterThan(400);

    env.gh.behavior = { supportRange: true };
    await expect(make().ensure("camoufox")).resolves.toMatchObject({ digest: sha256(zip) });
    expect(env.gh.ranges).toEqual([400, size]);
    expect(kept()).toEqual([]);
  });

  it("does not count attempts that got further towards giving up", async () => {
    const zip = archive([{ name: "fonts/more.ttf", data: Buffer.from(Array.from({ length: 9000 }, (_, i) => (i * 7 + (i >> 3)) & 255)), method: 0 }]);
    env.gh.add(release(TAG, 1, zip));
    env.gh.behavior = { chunkSize: 500, failAfterBytes: 1000, supportRange: true };
    await expect(make().ensure("camoufox")).resolves.toMatchObject({ digest: sha256(zip) });
    expect(env.gh.ranges.length).toBeGreaterThan(5);
  });

  it("starts over once when the kept part does not fit, and drops one of another archive or one nobody continued", async () => {
    const zip = archive();
    env.gh.add(release(TAG, 1, zip));
    env.gh.behavior = { chunkSize: 128, failAfterBytes: 400, failTimes: 3 };
    await expect(make().ensure("camoufox")).rejects.toMatchObject({ code: "network" });
    const file = join(dirOf(), ".downloads", `${sha256(zip)}.partial`);
    writeFileSync(file, Buffer.alloc(400, 1));
    writeFileSync(join(dirOf(), ".downloads", `${"a".repeat(64)}.partial`), "other");
    env.gh.behavior = { supportRange: true };
    await expect(make().ensure("camoufox")).resolves.toMatchObject({ digest: sha256(zip) });
    expect(env.gh.ranges).toEqual([400]);
    expect(kept()).toEqual([]);

    writeFileSync(file, "x");
    await make().cleanup("camoufox");
    expect(kept()).toHaveLength(1);
    utimesSync(file, 1, 1);
    await make().cleanup("camoufox");
    expect(kept()).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses to reinstall a browser that is running before it downloads anything", async () => {
    env.gh.add(release());
    const m = make();
    const h = await m.ensure("camoufox");
    const downloads = env.gh.count("/download/");
    const running = await openFile(join(h.path, "..", "fonts", "a.ttf"), "r");
    try {
      await expect(m.reinstall("camoufox")).rejects.toMatchObject({ code: "in_use", message: expect.stringContaining("browser windows") });
    } finally {
      await running.close();
    }
    expect(env.gh.count("/download/")).toBe(downloads);
    expect(await m.installedPath("camoufox")).toBe(h.path);
    expect(await m.status("camoufox")).toMatchObject({ error: { code: "in_use" }, active: { tag: TAG } });
    await expect(m.reinstall("camoufox")).resolves.toMatchObject({ path: h.path });
    expect(env.gh.count("/download/")).toBe(downloads + 1);
  });

  it("gives up honestly when the connection keeps failing, and publishes nothing", async () => {
    env.gh.add(release());
    env.gh.behavior = { chunkSize: 128, failAfterBytes: 400 };
    const m = make();
    await expect(m.ensure("camoufox")).rejects.toMatchObject({ code: "network" });
    const st = await m.status("camoufox");
    expect(st).toMatchObject({ state: "failed", error: { code: "network" } });
    expect(staged(env.root)).toEqual([]);
  });

  it("cancel stops the transfer, keeps what was installed and reports cancelled", async () => {
    env.gh.add(release());
    const open = gate();
    env.gh.behavior = { chunkSize: 512, beforeChunk: async (i) => { if (i === 2) await open.p; } };
    const m = make();
    const p = m.ensure("camoufox").catch((e: unknown) => e);
    for (let i = 0; i < 400 && m.operations().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(m.operations()[0]).toMatchObject({ kind: "asset", id: "asset:camoufox", cancellable: true });
    expect(m.cancel("camoufox")).toBe(true);
    open.open();
    expect(await p).toMatchObject({ code: "cancelled" });
    expect(await m.status("camoufox")).toMatchObject({ state: "cancelled" });
    expect(m.operations()).toEqual([]);
    expect(staged(env.root)).toEqual([]);
    expect(kept()).toEqual([]);
    // the same call works again afterwards
    env.gh.behavior = {};
    await expect(m.ensure("camoufox", { userInitiated: true })).resolves.toMatchObject({ tag: TAG });
  });

  it("two callers (and two windows) share one download", async () => {
    env.gh.add(release());
    const m = make();
    const other = make();
    const [a, b, c] = await Promise.all([m.ensure("camoufox"), m.ensure("camoufox"), other.ensure("camoufox")]);
    expect(new Set([a.path, b.path, c.path]).size).toBe(1);
    expect(env.gh.count("/download/")).toBe(1);
  });
});

describe("updating, offline and the download policy", () => {
  const NEXT = "v159.0.1-beta.49";
  const second = (): FixtureRelease => release(NEXT, 380139999, archive([], Buffer.concat([GOOD_BINARY, Buffer.from("next")])));

  it("a superseded version is deleted at once on Windows and kept for a day elsewhere (the gateway runs it unleased)", async () => {
    for (const host of [WIN, LINUX_GLIBC]) {
      env.cleanup();
      env = setupEnv();
      env.gh.add(release()).add(second(), false);
      const m = make({ targets: { ...CAMOUFOX.targets, "linux-x64-gnu": CAMOUFOX.targets["win32-x64"]! } }, host);
      const first = await m.ensure("camoufox");
      m.configure("camoufox", { channel: "pinned", releaseTag: NEXT });
      expect((await m.ensure("camoufox")).tag).toBe(NEXT);
      expect(existsSync(first.path), host.platform).toBe(host.platform !== "win32");
      env.clock.t += 25 * 60 * 60 * 1000;
      await m.cleanup("camoufox");
      expect(existsSync(first.path), host.platform).toBe(false);
      expect((await m.status("camoufox")).installedVersions.map((v) => v.tag)).toEqual([NEXT]);
    }
  });

  it("a newer latest release is installed when someone asks for the update", async () => {
    env.gh.add(release());
    const m = make();
    await m.ensure("camoufox");
    env.gh.add(second());
    expect((await m.ensure("camoufox", { userInitiated: true, force: true })).tag).toBe(NEXT);
  });

  it("keeps the installed version when the latest release moves back to an older one", async () => {
    env.gh.add(second());
    const m = make();
    const newer = await m.ensure("camoufox");
    env.gh.add(release());
    expect((await m.ensure("camoufox", { userInitiated: true, force: true })).path).toBe(newer.path);
    expect(await m.status("camoufox")).toMatchObject({ state: "ready", active: { tag: NEXT } });
    expect(env.gh.count("/download/")).toBe(1);
  });

  it("refuses a pinned tag that is not a Camoufox beta tag", () => {
    const m = make();
    for (const bad of ["v152.0.4", "152.0.4-beta.30", "main", "v159.0-beta.48/../x"]) expect(() => m.configure("camoufox", { channel: "pinned", releaseTag: bad }), bad).toThrowError(/exact release tag/);
  });

  it("offline with a release installed: it keeps running, even when a check is forced", async () => {
    env.gh.add(release());
    const m = make();
    const first = await m.ensure("camoufox");
    env.gh.behavior.intercept = () => { throw new Error("offline"); };
    expect((await m.ensure("camoufox", { userInitiated: true, force: true })).path).toBe(first.path);
    expect((await make().ensure("camoufox")).path).toBe(first.path);
    expect(await m.status("camoufox")).toMatchObject({ state: "ready" });
  });

  it("offline while moving to another pinned release: the new one fails with a network error and the working install stays", async () => {
    env.gh.add(release()).add(second(), false);
    const m = make();
    const first = await m.ensure("camoufox");
    env.gh.behavior.intercept = () => { throw new Error("offline"); };
    m.configure("camoufox", { channel: "pinned", releaseTag: NEXT });
    await expect(m.ensure("camoufox")).rejects.toMatchObject({ code: "network" });
    expect(await m.status("camoufox")).toMatchObject({ state: "ready", offline: true, error: { code: "network" }, active: { tag: TAG } });
    expect((await m.ensure("camoufox", { channel: "installed" })).path).toBe(first.path);
  });

  it("offline with nothing installed: fails with the network error and says so", async () => {
    env.gh.add(release());
    env.gh.behavior.intercept = () => { throw new Error("offline"); };
    const m = make();
    await expect(m.ensure("camoufox")).rejects.toMatchObject({ code: "network" });
    expect(await m.status("camoufox")).toMatchObject({ state: "failed", offline: true });
  });

  it("automatic downloads off: nothing is fetched until a person asks", async () => {
    env.gh.add(release());
    const m = env.make({ definitions: [CAMOUFOX], host: () => WIN, allowNetwork: () => false, smokeTests: { camoufox: fixtureSmoke } });
    await expect(m.ensure("camoufox")).rejects.toMatchObject({ code: "disabled" });
    expect(await m.status("camoufox")).toMatchObject({ state: "disabled" });
    expect(env.gh.hits).toEqual([]);
    await expect(m.ensure("camoufox", { userInitiated: true })).resolves.toMatchObject({ tag: TAG });
  });

  it("a damaged program is reinstalled by repair, an intact one is left alone", async () => {
    env.gh.add(release());
    const m = make();
    const h = await m.ensure("camoufox");
    expect(await m.repair("camoufox")).toEqual({ action: "none" });
    rmSync(h.path);
    expect(await m.repair("camoufox", { userInitiated: true })).toEqual({ action: "reinstalled" });
    expect(existsSync(h.path)).toBe(true);
  });
});

describe("the health check", () => {
  it("accepts only an answer that names the release version as a whole word", () => {
    expect(namesVersion(`Camoucat Camoucat ${VERSION}\r\n`, VERSION)).toBe(true);
    for (const other of [VERSION.slice(0, -1), `${VERSION}0`, `1${VERSION}`, VERSION.split("-")[0]!]) expect(namesVersion(`Camoucat Camoucat ${other}\r\n`, VERSION), other).toBe(false);
    expect(namesVersion("", VERSION)).toBe(false);
  });
});
