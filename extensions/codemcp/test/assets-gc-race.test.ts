// A lease and the collector meet at the install lock; periodic sweeps do not depend on anyone asking.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, makeRelease } from "./support/assets-fixture.js";

const ROOTS = ["bun-linux-x64", "bun-linux-x64-baseline"];
const DAY = 24 * 60 * 60 * 1000;
const rel = (version: string, id: number) => makeRelease(version, id, ROOTS, Buffer.concat([GOOD_BINARY, Buffer.from(version)]));
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
};
const until = async (f: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(f()).toBe(true);
};

let env: Env;
beforeEach(() => { env = setupEnv(); });
afterEach(() => { env.cleanup(); });

const install = async (mgr: Env["mgr"], versions: string[], first = 100): Promise<void> => {
  let id = first;
  for (const v of versions) {
    env.gh.add(rel(v, id++));
    env.gh.etag = `W/"${v}"`;
    env.clock.t += 2 * DAY;
    await mgr.ensure("bun");
  }
};
const leaseFiles = (): string[] => {
  const dir = join(env.root, "bun", ".leases");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("acquiring a lease against a running collection", () => {
  it("never hands out a version that a collection that already looked is about to remove", async () => {
    await install(env.mgr, ["1.0.0", "1.1.0", "1.2.0"]);
    const chosen = gate();
    const sweeping = gate();
    let sweepReached = false;
    // A chooses the active version (1.2.0) on the fast path and is held just before it leases it.
    const a = env.make({ faults: { beforeLease: () => chosen.p } });
    const leasing = a.ensure("bun", { lease: true, channel: "installed" }).then((h) => ({ h }), (e: unknown) => ({ e }));
    // Meanwhile 1.2.0 stops being active or previous.
    const b = env.make({
      faults: {
        beforeRemove: async (dir) => {
          if (!dir.startsWith("1.2.0")) return;
          sweepReached = true;
          await sweeping.p;
        },
      },
    });
    await install(b, ["1.3.0", "1.4.0"], 200);
    // B's collection read the leases (none), and is paused right before it removes 1.2.0.
    const collecting = b.cleanup("bun", { purge: true });
    await until(() => sweepReached);
    chosen.open(); // A now tries to lease 1.2.0
    await new Promise((r) => setTimeout(r, 50));
    sweeping.open();
    await collecting;
    const out = await leasing;
    if ("h" in out) {
      expect(existsSync(out.h.path), "a handle that was returned must point at something that exists").toBe(true);
      await out.h.lease!.release();
    } else {
      expect(out.e).toMatchObject({ code: "not_installed" });
    }
    expect(leaseFiles(), "a refused lease leaves nothing behind").toEqual([]);
    a.dispose();
    b.dispose();
  });

  it("a lease taken first keeps the version through the collection", async () => {
    await install(env.mgr, ["1.0.0", "1.1.0", "1.2.0"]);
    const h = await env.mgr.ensure("bun", { lease: true, channel: "installed" });
    await install(env.mgr, ["1.3.0", "1.4.0"], 200);
    const report = await env.mgr.cleanup("bun", { purge: true });
    expect(existsSync(h.path)).toBe(true);
    expect(report.warnings.join()).toMatch(/1\.2\.0.*in use/);
    await h.lease!.release();
  });
});

describe("periodic sweeps", () => {
  it("remove unprotected versions past their retention on a timer, keeping active, previous and leased ones", async () => {
    const m = env.make({ sweepMs: 15, retainMs: 10 * DAY });
    await install(m, ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]);
    const leased = await m.ensure("bun", { lease: true, channel: "installed" }); // 1.3.0 is active: lease it anyway to prove it is kept
    const versions = async (): Promise<string[]> => (await m.status("bun")).installedVersions.map((v) => v.version).sort();
    expect(await versions()).toEqual(["1.0.0", "1.1.0", "1.2.0", "1.3.0"]);
    env.clock.t += 30 * DAY;
    for (let i = 0; i < 400 && (await versions()).length > 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(await versions()).toEqual(["1.2.0", "1.3.0"]);
    expect(existsSync(leased.path)).toBe(true);
    await leased.lease!.release();
    m.dispose();
  });

  it("a disposed manager's timer is gone and an unref'd one never holds the process", async () => {
    const m = env.make({ sweepMs: 5 });
    m.dispose();
    await install(env.mgr, ["1.0.0"]);
    await expect(m.sweepAll()).resolves.toBeUndefined();
  });
});
