// A lease and the collector meet at the install lock; periodic sweeps do not depend on anyone asking.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    await install(env.mgr, ["1.2.0"]);
    const chosen = gate();
    const sweeping = gate();
    let chose = false;
    let sweepReached = false;
    // A chooses the active version (1.2.0) on the fast path and is held just before it leases it.
    const a = env.make({ faults: { beforeLease: () => { chose = true; return chosen.p; } } });
    const leasing = a.ensure("bun", { lease: true, channel: "installed" }).then((h) => ({ h }), (e: unknown) => ({ e }));
    await until(() => chose);
    // B updates: its collection reads the leases (none) and is paused right before it removes 1.2.0.
    const b = env.make({
      faults: {
        beforeRemove: async (dir) => {
          if (!dir.startsWith("1.2.0")) return;
          sweepReached = true;
          await sweeping.p;
        },
      },
    });
    const updating = install(b, ["1.3.0"], 200);
    await until(() => sweepReached);
    chosen.open(); // A now tries to lease 1.2.0
    await new Promise((r) => setTimeout(r, 50));
    sweeping.open();
    await updating;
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

  it("a lease taken first keeps the version through the update", async () => {
    await install(env.mgr, ["1.2.0"]);
    const h = await env.mgr.ensure("bun", { lease: true, channel: "installed" });
    await install(env.mgr, ["1.3.0"], 200);
    const report = await env.mgr.cleanup("bun");
    expect(existsSync(h.path)).toBe(true);
    expect(report.warnings.join()).toMatch(/1\.2\.0.*in use/);
    await h.lease!.release();
  });
});

describe("periodic sweeps", () => {
  it("update an installed latest asset on the timer and drop the superseded one once its lease is gone", async () => {
    await install(env.mgr, ["1.0.0"]);
    const leased = await env.mgr.ensure("bun", { lease: true, channel: "installed" });
    const m = env.make({ sweepMs: 15 });
    env.gh.add(rel("1.1.0", 2));
    env.gh.etag = 'W/"1.1.0"';
    env.clock.t += 2 * DAY;
    const versions = async (): Promise<string[]> => (await m.status("bun")).installedVersions.map((v) => v.version).sort();
    const wait = async (n: number, active: string): Promise<void> => { for (let i = 0; i < 400 && ((await versions()).length !== n || (await m.status("bun")).active?.version !== active); i++) await new Promise((r) => setTimeout(r, 10)); };
    await wait(2, "1.1.0");
    expect(await versions()).toEqual(["1.0.0", "1.1.0"]);
    expect(existsSync(leased.path)).toBe(true);
    await leased.lease!.release();
    await wait(1, "1.1.0");
    expect(await versions()).toEqual(["1.1.0"]);
    expect(existsSync(leased.path)).toBe(false);
    m.dispose();
  });

  it("never install what was never installed, and leave a turned-off or offline-by-choice asset alone", async () => {
    env.gh.add(rel("1.0.0", 1));
    await env.mgr.sweepAll();
    expect(env.gh.hits).toEqual([]);
    await env.mgr.ensure("bun");
    env.gh.add(rel("1.1.0", 2));
    env.gh.etag = 'W/"1.1.0"';
    env.clock.t += 2 * DAY;
    const hits = env.gh.hits.length;
    for (const off of [{ allowNetwork: () => false }, { autoUpdate: () => false }]) {
      const m = env.make(off);
      await m.sweepAll();
      m.dispose();
    }
    expect(env.gh.hits.length).toBe(hits);
    await env.mgr.sweepAll();
    expect((await env.mgr.status("bun")).active?.version).toBe("1.1.0");
  });

  it("a disposed manager sweeps no more", async () => {
    const m = env.make({ sweepMs: 5 });
    const sweeps = vi.spyOn(m, "sweepAll");
    await until(() => sweeps.mock.calls.length > 0);
    m.dispose();
    const seen = sweeps.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(sweeps.mock.calls.length).toBe(seen);
  });
});
