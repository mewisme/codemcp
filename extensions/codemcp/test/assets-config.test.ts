// The settings knobs of the Asset Manager (channel, pinned tag, update interval, cache size) and the facts the Runtimes page reads
// from it (size, verification, download speed), through the same fake GitHub the manager tests use.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, makeRelease, type FixtureRelease } from "./support/assets-fixture.js";

const ROOTS = ["bun-linux-x64", "bun-linux-x64-baseline"];
const rel = (version: string, id: number): FixtureRelease => makeRelease(version, id, ROOTS, Buffer.concat([GOOD_BINARY, Buffer.from(version)]));
const DAY = 24 * 60 * 60 * 1000;

let env: Env;
beforeEach(() => { env = setupEnv(); });
afterEach(() => { env.cleanup(); });

describe("configure", () => {
  it("pins an exact tag live: the next ensure installs that release, not the newest", async () => {
    env.gh.add(rel("1.0.0", 1), false).add(rel("2.0.0", 2));
    env.mgr.configure("bun", { channel: "pinned", releaseTag: "bun-v1.0.0" });
    expect((await env.mgr.status("bun")).channel).toBe("pinned");
    const h = await env.mgr.ensure("bun");
    expect(h.tag).toBe("bun-v1.0.0");
    // going back to latest installs the newest and keeps the pinned one as the earlier version
    env.mgr.configure("bun", { channel: "latest" });
    env.clock.t += 2 * DAY;
    const latest = await env.mgr.ensure("bun");
    expect(latest.tag).toBe("bun-v2.0.0");
    expect((await env.mgr.status("bun")).previous).toMatchObject({ tag: "bun-v1.0.0" });
  });

  it("refuses a pinned channel without a real release tag, an unknown channel and a tiny interval, and changes nothing", async () => {
    for (const patch of [
      { channel: "pinned" as const },
      { channel: "pinned" as const, releaseTag: "latest" },
      { channel: "pinned" as const, releaseTag: "bun-v1.2.3-canary" },
      { channel: "nightly" as never },
      { updateCheckIntervalMs: 1000 },
    ]) expect(() => env.mgr.configure("bun", patch), JSON.stringify(patch)).toThrow();
    expect((await env.mgr.status("bun")).channel).toBe("latest");
  });

  it("announces a channel change to listeners", async () => {
    const seen: string[] = [];
    env.mgr.onDidChange((e) => seen.push(e.status.channel));
    env.mgr.configure("bun", { channel: "installed" });
    env.mgr.configure("bun", { channel: "installed" });
    expect(seen).toEqual(["installed"]);
  });

  it("the installed channel never uses the network and says the program is missing", async () => {
    env.gh.add(rel("1.0.0", 1));
    env.mgr.configure("bun", { channel: "installed" });
    await expect(env.mgr.ensure("bun")).rejects.toMatchObject({ code: "not_installed" });
    expect(env.gh.hits).toHaveLength(0);
    expect(await env.mgr.status("bun")).toMatchObject({ state: "missing", channel: "installed" });
  });

  it("the update interval decides when GitHub is asked again", async () => {
    env.gh.add(rel("1.0.0", 1));
    env.mgr.configure("bun", { updateCheckIntervalMs: 2 * 60 * 60 * 1000 });
    await env.mgr.ensure("bun");
    const n = env.gh.hits.length;
    env.clock.t += 60 * 60 * 1000;
    await env.mgr.ensure("bun");
    expect(env.gh.hits.length).toBe(n);
    env.clock.t += 2 * 60 * 60 * 1000;
    env.gh.etag = 'W/"changed"';
    await env.mgr.ensure("bun");
    expect(env.gh.hits.length).toBeGreaterThan(n);
  });

  it("a smaller cache limit evicts older unprotected versions at the next cleanup", async () => {
    env.gh.add(rel("1.0.0", 1));
    await env.mgr.ensure("bun");
    for (const [v, i] of [["1.1.0", 2], ["1.2.0", 3], ["1.3.0", 4]] as const) {
      env.gh.add(rel(v, i));
      env.gh.etag = `W/"${v}"`;
      env.clock.t += 2 * DAY;
      await env.mgr.ensure("bun");
    }
    expect((await env.mgr.status("bun")).installedVersions.length).toBeGreaterThan(2);
    env.mgr.setMaxCacheBytes(1);
    await env.mgr.cleanup("bun");
    expect((await env.mgr.status("bun")).installedVersions.map((v) => v.version)).toEqual(["1.3.0", "1.2.0"]);
  });
});

describe("what status reports for the page", () => {
  it("carries the installed size and the verification exactly as recorded, with no path", async () => {
    const r = rel("1.4.5", 7);
    env.gh.add(r);
    const h = await env.mgr.ensure("bun");
    const st = await env.mgr.status("bun");
    expect(st.active?.size).toBe(Buffer.concat([GOOD_BINARY, Buffer.from("1.4.5")]).length);
    expect(st.provenance).toEqual(h.provenance);
    expect(JSON.stringify(st)).not.toContain(env.dir.replace(/\\/g, "\\\\"));
  });

  it("measures the download speed from the bytes received over time, only while downloading", async () => {
    env.gh.add(rel("1.4.5", 7));
    const speeds: (number | undefined)[] = [];
    env.mgr.onDidChange((e) => { if (e.status.progress?.phase === "downloading") speeds.push(e.status.progress.bytesPerSecond); else if (e.status.progress) expect(e.status.progress.bytesPerSecond).toBeUndefined(); });
    env.gh.behavior = { chunkSize: 64, beforeChunk: async () => { env.clock.t += 1000; } };
    await env.mgr.ensure("bun");
    const measured = speeds.filter((s): s is number => s !== undefined);
    expect(measured.length).toBeGreaterThan(0);
    expect(measured.every((s) => s > 0 && Number.isFinite(s))).toBe(true);
  });
});
