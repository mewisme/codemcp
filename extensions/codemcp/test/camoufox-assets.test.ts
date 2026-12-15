// The UI half's owner of the Camoufox program: what it tells the gateway, what it tells the Runtimes page, and how the page's buttons
// reach it. Real Asset Manager and scripted GitHub; the gateway and the flow's dialogs are test doubles.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CamoufoxAssets, CAMOUFOX_ASSET, type CamoufoxAssetsDeps } from "../src/ui/camoufox-assets.js";
import { runtimeAction, type RuntimesFlowDeps } from "../src/ui/runtimes-flow.js";
import { CAMOUFOX, CAMOUFOX_TAG } from "../src/workspace/assets/index.js";
import type { HostFacts } from "../src/workspace/assets/target.js";
import type { RuntimesFacts } from "../src/workspace/runtimes-facts.js";
import { fixtureSmoke, setupEnv, type Env } from "./support/assets-env.js";
import { GOOD_BINARY, buildZip, type FixtureRelease } from "./support/assets-fixture.js";

const WIN: HostFacts = { platform: "win32", arch: "x64" };
const zip = (extra: Buffer = Buffer.alloc(0)) => buildZip([{ name: "camoufox.exe", data: Buffer.concat([GOOD_BINARY, extra]), mode: 0o755 }, { name: "fonts/a.ttf", data: Buffer.alloc(3000, 4) }]);
const release = (tag = CAMOUFOX_TAG, extra?: Buffer): FixtureRelease => ({ id: 380139564, tag, repo: "daijro/camoucat", assets: [{ name: `camoufox-${tag.slice(1)}-win.x86_64.zip`, archive: zip(extra) }] });

let env: Env;
let link: string | undefined;
let told: (string | null)[];
let failTell = false;
let owner: CamoufoxAssets;
let mgr: CamoufoxAssetsDeps["manager"] & { configure(id: string, p: { channel?: "pinned"; releaseTag?: string }): void };

const build = (over: Partial<CamoufoxAssetsDeps> = {}, allowNetwork = () => true): CamoufoxAssets => {
  const manager = env.make({ definitions: [CAMOUFOX], host: () => WIN, allowNetwork, smokeTests: { camoufox: fixtureSmoke } });
  mgr = manager;
  const sink = told;
  return new CamoufoxAssets({
    manager,
    gatewayLink: () => link,
    configureGateway: async (exe) => { if (failTell) throw new Error("gateway said no"); sink.push(exe); },
    log: () => undefined,
    ...over,
  });
};
const until = async (f: () => boolean | Promise<boolean>, what = "the condition"): Promise<void> => { for (let i = 0; i < 600 && !(await f()); i++) await new Promise((r) => setTimeout(r, 5)); expect(await f(), `${what} (told: ${JSON.stringify(told.map((p) => p && p.slice(-90)))})`).toBe(true); };

beforeEach(() => { env = setupEnv(); link = "4242"; told = []; failTell = false; env.gh.add(release(), false); owner = build(); });
afterEach(() => { owner.dispose(); env.cleanup(); });

describe("telling the gateway where the browser program is", () => {
  it("sends null while nothing is installed and the path once an install finishes", async () => {
    await owner.sync();
    expect(told).toEqual([null]);
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => told.length === 2);
    expect(told[1]).toMatch(/camoufox[\\/]152\.0\.4-beta\.30[\\/]win-x64[\\/][0-9a-f]{64}[\\/]camoufox\.exe$/);
    const st = await owner.facts();
    expect(st.assets[0]).toMatchObject({ id: "camoufox", state: "ready", channel: "pinned", target: "win-x64" });
  });

  it("does not repeat itself while nothing changed, and says it again when the gateway restarted", async () => {
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => told.length === 2);
    await owner.sync();
    await owner.sync();
    expect(told).toHaveLength(2);
    link = "5555";
    await owner.sync();
    expect(told).toHaveLength(3);
    expect(told[2]).toBe(told[1]);
  });

  it("says nothing while the gateway is not attached, and everything once it is", async () => {
    link = undefined;
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => owner.facts().then(() => env.gh.count("/download/") === 1));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    await owner.sync();
    expect(told).toEqual([]);
    link = "4242";
    await until(() => owner.facts().then((f) => f.assets[0]!.state === "ready"));
    await owner.sync();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/camoufox\.exe$/);
  });

  it("retries after the gateway refused the path", async () => {
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => told.length === 2);
    link = "9999";
    failTell = true;
    await owner.sync();
    expect(told).toHaveLength(2);
    failTell = false;
    await owner.sync();
    expect(told).toHaveLength(3);
  });

  it("follows an update and a rollback", async () => {
    const second = "v152.0.5-beta.1";
    env.gh.add(release(second, Buffer.from("second")), false);
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => told.length === 2);
    const first = told[1]!;
    mgr.configure(CAMOUFOX_ASSET, { channel: "pinned", releaseTag: second });
    // an install that is still finishing (cleanup, lock release) would be joined by the next ensure, which keeps its choice
    await until(() => mgr.operations().length === 0, "the first install to finish");
    expect((await mgr.ensure(CAMOUFOX_ASSET)).tag).toBe(second);
    await until(() => told.at(-1) !== first, "the update is announced");
    expect((await owner.act("rollback", CAMOUFOX_ASSET)).code).toBe("rolledBack");
    await until(() => told.at(-1) === first, "the rollback is announced");
  });

  it("goes back to null when the installed program disappears", async () => {
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => told.length === 2);
    const { rmSync } = await import("node:fs");
    rmSync(told[1]!);
    link = "7777";
    await owner.sync();
    await until(() => told.at(-1) === null);
  });
});

describe("what the page shows and what its buttons do", () => {
  it("lists the row with the manager's own facts and a running download", async () => {
    const before = await owner.facts();
    expect(before.assets[0]).toMatchObject({ id: "camoufox", state: "missing", can: { retry: null, reinstall: null, rollback: "noPrevious", cleanup: null } });
    expect(before.pending).toEqual([]);
    env.gh.behavior = { chunkSize: 200, beforeChunk: async (i) => { if (i === 1) await new Promise((r) => setTimeout(r, 30)); } };
    expect((await owner.act("retry", CAMOUFOX_ASSET)).code).toBe("started");
    await until(() => env.gh.count("/download/") > 0);
    const mid = await owner.facts();
    expect(mid.pending[0]).toMatchObject({ id: "camoufox", state: "running" });
    expect(mid.assets[0]!.can.retry).toBe("busy");
    await until(() => owner.facts().then((f) => f.assets[0]!.state === "ready"));
    const done = await owner.facts();
    expect(done.assets[0]).toMatchObject({ state: "ready", can: { retry: "alreadyReady", reinstall: null, rollback: "noPrevious", cleanup: null }, provenance: { source: "github.com/daijro/camoucat", signed: false } });
    expect(JSON.stringify(done)).not.toContain(env.dir.replace(/\\/g, "\\\\"));
  });

  it("cancel reaches the running download; an unsupported host is reported as such and offers nothing", async () => {
    const open = (() => { let o!: () => void; const p = new Promise<void>((r) => { o = r; }); return { p, o }; })();
    env.gh.behavior = { chunkSize: 100, beforeChunk: async (i) => { if (i === 1) await open.p; } };
    await owner.act("retry", CAMOUFOX_ASSET);
    await until(() => env.gh.count("/download/") > 0);
    expect(await owner.act("cancelInstall", CAMOUFOX_ASSET)).toMatchObject({ ok: true, code: "installCancelled" });
    open.o();
    await until(() => owner.facts().then((f) => f.assets[0]!.state === "cancelled"));
    expect(await owner.act("cancelInstall", CAMOUFOX_ASSET)).toMatchObject({ ok: false, code: "noInstall" });

    const e = setupEnv();
    const u = new CamoufoxAssets({ manager: e.make({ definitions: [CAMOUFOX], host: () => ({ platform: "linux", arch: "x64", glibc: false }) }), gatewayLink: () => undefined, configureGateway: async () => undefined, log: () => undefined });
    expect((await u.act("retry", CAMOUFOX_ASSET))).toMatchObject({ ok: false, code: "refused", reason: "unsupported" });
    expect((await u.facts()).assets[0]).toMatchObject({ state: "unsupported", can: { retry: "unsupported", reinstall: "unsupported", rollback: "unsupported", cleanup: "unsupported" } });
    expect(e.gh.hits).toEqual([]);
    u.dispose();
    e.cleanup();
  });

  it("refuses an id that is not a program it owns", async () => {
    await expect(owner.act("retry", "../x")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(owner.act("retry", "bun")).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(owner.owns("camoufox")).toBe(true);
    expect(owner.owns("bun")).toBe(false);
  });

  it("automatic downloads off: the row says so and Retry still installs on demand", async () => {
    owner.dispose();
    owner = build({}, () => false);
    owner.start(1);
    await new Promise((r) => setTimeout(r, 30));
    expect(env.gh.hits).toEqual([]);
    expect((await owner.facts()).assets[0]).toMatchObject({ state: "disabled" });
    expect((await owner.act("retry", CAMOUFOX_ASSET)).code).toBe("started");
    await until(() => owner.facts().then((f) => f.assets[0]!.state === "ready"));
  });

  it("background provisioning installs by itself when downloads are allowed", async () => {
    owner.start(1);
    await until(() => told.some((p) => p !== null));
    expect((await owner.facts()).assets[0]!.state).toBe("ready");
  });
});

describe("the page flow routes the program to its owner, never to the workspace host", () => {
  const facts = async (): Promise<RuntimesFacts> => {
    const f = await owner.facts();
    return { platform: "win32-x64", remote: null, trusted: true, activation: true, settings: { autoDownload: true, updateCheckIntervalHours: 24, maxCacheSizeMB: 600, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] }, assets: [...f.assets, { id: "bun", state: "missing", channel: "latest", installedCount: 0, can: { retry: null, reinstall: null, rollback: "noPrevious", cleanup: null } }], runtimes: [], kernels: [], pending: f.pending };
  };
  const rig = async () => {
    let current = await facts();
    const host = vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: true, code: "started" }));
    const ui = { confirm: vi.fn(async () => true), info: vi.fn(), warn: vi.fn() };
    const d: RuntimesFlowDeps = { host, local: owner, ui, facts: () => current, refresh: async () => { current = await facts(); } };
    return { host, ui, d };
  };

  it("Retry on Camoufox runs here and the host is not asked", async () => {
    const r = await rig();
    expect(await runtimeAction(r.d, "retry", "camoufox")).toBe("done");
    expect(r.host).not.toHaveBeenCalled();
    expect(r.ui.info).toHaveBeenCalledWith(expect.stringContaining("Camoufox"));
    await until(() => told.some((p) => p !== null));
  });

  it("a destructive button asks first and a refusal says why, still without the host", async () => {
    const r = await rig();
    r.ui.confirm.mockResolvedValueOnce(false);
    expect(await runtimeAction(r.d, "cleanup", "camoufox")).toBe("cancelled");
    expect(await runtimeAction(r.d, "rollback", "camoufox")).toBe("refused");
    expect(r.ui.warn).toHaveBeenCalledWith(expect.stringMatching(/Camoufox.*no earlier version/s));
    expect(r.host).not.toHaveBeenCalled();
  });

  it("Bun's buttons still go to the host", async () => {
    const r = await rig();
    expect(await runtimeAction(r.d, "retry", "bun")).toBe("done");
    expect(r.host).toHaveBeenCalledWith("runtimes.act", { action: "retry", target: "bun" });
  });
});
