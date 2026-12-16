import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUN } from "../src/workspace/assets/index.js";
import { setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, makeRelease, sha256 } from "./support/assets-fixture.js";

const rel = () => makeRelease("1.4.5", 451031435, ["bun-linux-x64", "bun-linux-x64-baseline"], Buffer.concat([GOOD_BINARY, Buffer.from("1.4.5")]));

let env: Env;
let cache: string;
beforeEach(() => { env = setupEnv(); cache = mkdtempSync(join(tmpdir(), "cm-archive-cache-")); });
afterEach(() => { env.cleanup(); rmSync(cache, { recursive: true, force: true }); });

describe("the archive cache that test harnesses may turn on", () => {
  it("keeps a verified download and serves the next install from it without a download", async () => {
    const r = rel();
    env.gh.add(r);
    const digest = sha256(r.assets[0]!.archive);
    await env.make({ archiveCache: cache }).ensure("bun");
    expect(env.gh.count("/download/")).toBe(1);
    expect(readdirSync(cache)).toEqual([`${digest}.zip`]);

    const fresh = setupEnv({ archiveCache: cache });
    try {
      fresh.gh.add(r);
      const h = await fresh.mgr.ensure("bun");
      expect(h.digest).toBe(digest);
      expect(fresh.gh.count("/download/")).toBe(0);
    } finally { fresh.cleanup(); }
  });

  it("hashes a cached archive again: a damaged entry is dropped and downloaded afresh, never installed", async () => {
    const r = rel();
    env.gh.add(r);
    const archive = r.assets[0]!.archive;
    const file = join(cache, `${sha256(archive)}.zip`);
    writeFileSync(file, Buffer.alloc(archive.length, 7));
    const h = await env.make({ archiveCache: cache }).ensure("bun");
    expect(h.digest).toBe(sha256(archive));
    expect(env.gh.count("/download/")).toBe(1);
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(cache)).toEqual([`${sha256(archive)}.zip`]);
  });

  it("keeps what GitHub said about a pinned release, so a later run asks the API for nothing", async () => {
    const r = rel();
    const pinned = [{ ...BUN, channel: "pinned" as const, releaseTag: "bun-v1.4.5" }];
    env.gh.add(r);
    await env.make({ archiveCache: cache, definitions: pinned }).ensure("bun");
    expect(env.gh.count("api.github.com")).toBe(1);
    expect(readdirSync(cache)).toContain("bun-bun-v1.4.5.release.json");

    const fresh = setupEnv({ archiveCache: cache, definitions: pinned });
    try {
      fresh.gh.add(r);
      const h = await fresh.mgr.ensure("bun");
      expect(h.digest).toBe(sha256(r.assets[0]!.archive));
      expect(fresh.gh.count("api.github.com")).toBe(0);
      expect(fresh.gh.count("/download/")).toBe(0);
    } finally { fresh.cleanup(); }
  });

  it("is off unless a directory is given: nothing is written anywhere", async () => {
    env.gh.add(rel());
    await env.mgr.ensure("bun");
    expect(readdirSync(cache)).toEqual([]);
  });
});
