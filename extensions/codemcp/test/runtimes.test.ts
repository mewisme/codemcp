// The runtime settings (what is read, what is ignored, what is applied live) and the workspace host's Runtimes view
// (facts shaped for the Center, and every action re-validated against live state).
import { describe, expect, it, vi, type Mock } from "vitest";
import type { KernelOverview } from "../src/workspace/eval/manager.js";
import type { AssetStatus } from "../src/workspace/assets/index.js";
import type { BackendStatus } from "../src/workspace/eval/types.js";
import { applyRuntimeSettings, normalizeBunTag, readRuntimeSettings, type RuntimeSettings } from "../src/workspace/runtime-settings.js";
import { Runtimes, type RuntimesDeps } from "../src/workspace/runtimes.js";
import { readTerminalSettings } from "../src/workspace/terminal-manager.js";

const reader = (values: Record<string, unknown>) => <T,>(key: string, fallback: T): T => (key in values ? (values[key] as T) : fallback);
const defaults = (): RuntimeSettings => readRuntimeSettings(reader({})).settings;

describe("reading the runtime settings", () => {
  it("defaults: Bun and Python on, latest channel, automatic downloads on", () => {
    const r = readRuntimeSettings(reader({}));
    expect(r.problems).toEqual([]);
    expect(r.settings).toEqual({ autoDownload: true, updateCheckIntervalHours: 24, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, interpreter: "" } });
  });

  it("accepts 1.2.3, v1.2.3 and bun-v1.2.3 as the same pinned tag and nothing else", () => {
    for (const v of ["1.2.3", "v1.2.3", "bun-v1.2.3", " 1.2.3 "]) expect(normalizeBunTag(v), v).toBe("bun-v1.2.3");
    for (const v of ["", "latest", "1.2", "1.2.3-canary", "bun-v1.2.3/../x", "oven-sh/bun"]) expect(normalizeBunTag(v), v).toBeUndefined();
    const r = readRuntimeSettings(reader({ "eval.bun.releaseChannel": "pinned", "eval.bun.version": "1.2.3" }));
    expect(r.settings.bun).toEqual({ enabled: true, channel: "pinned", tag: "bun-v1.2.3" });
  });

  it("never half-applies an invalid choice: it falls back, and says what was ignored", () => {
    const r = readRuntimeSettings(reader({ "eval.bun.releaseChannel": "pinned", "eval.bun.version": "", "assets.updateCheckIntervalHours": 1.5, "eval.python.interpreter": "py\u0000thon", "eval.bun.enabled": "yes" }));
    expect(r.settings.bun).toEqual({ enabled: false, channel: "latest", tag: "" });
    expect(r.settings.updateCheckIntervalHours).toBe(24);
    expect(r.settings.python.interpreter).toBe("");
    expect(r.problems.join("\n")).toMatch(/pinned channel needs/);
    expect(r.problems.join("\n")).toMatch(/updateCheckIntervalHours/);
    expect(r.problems.join("\n")).toMatch(/interpreter/);
    expect(r.problems.join("\n")).toMatch(/eval\.bun\.enabled/);
    expect(readRuntimeSettings(reader({ "eval.bun.releaseChannel": "nightly" })).settings.bun.channel).toBe("latest");
  });
});

it.each(["false", null, 1])("a switch stored as %j is off, as the settings page shows it, and is reported", (value) => {
  const r = readRuntimeSettings(reader({ "assets.autoDownload": value, "eval.python.enabled": value }));
  expect([r.settings.autoDownload, r.settings.python.enabled, r.settings.bun.enabled]).toEqual([false, false, true]);
  expect(r.problems).toHaveLength(2);
  const terminal = readTerminalSettings(reader({ "terminal.cleanup.enabled": value, "terminal.cleanup.onDeactivate": value }));
  expect([terminal.settings.cleanupEnabled, terminal.settings.cleanupOnDeactivate]).toEqual([false, false]);
  expect(terminal.problems).toHaveLength(2);
});

describe("applying the runtime settings live", () => {
  const rig = () => {
    const calls: string[] = [];
    const assets = {
      configure: vi.fn((_id: string, p: object) => { calls.push(`configure ${JSON.stringify(p)}`); }),
      cancel: vi.fn((id: string) => { calls.push(`cancel ${id}`); return true; }),
      ensure: vi.fn((id: string) => { calls.push(`ensure ${id}`); return Promise.reject(new Error("offline")); }),
    };
    const ev = {
      stopRuntime: vi.fn((rt: string) => { calls.push(`stop ${rt}`); return Promise.resolve(2); }),
      forgetProbes: vi.fn(() => { calls.push("forget"); }),
    };
    const own = { python: true };
    return { calls, assets, ev, own, apply: (next: RuntimeSettings, before?: RuntimeSettings) => applyRuntimeSettings({ assets: assets as never, eval: ev as never, hasOwnPython: () => Promise.resolve(own.python) }, next, before) };
  };

  it("start-up sets the channel but starts no install by itself", async () => {
    const t = rig();
    const s = readRuntimeSettings(reader({ "eval.bun.releaseChannel": "pinned", "eval.bun.version": "1.2.3" })).settings;
    expect(await t.apply(s, undefined)).toEqual({ stopped: { python: 0, bun: 0 }, provisioning: false });
    expect(t.assets.configure).toHaveBeenCalledWith("bun", { channel: "pinned", releaseTag: "bun-v1.2.3", updateCheckIntervalMs: 24 * 3600_000 });
    expect(t.assets.ensure).not.toHaveBeenCalled();
  });

  it("turning a runtime off stops its kernels (and a Bun download) once, never the other runtime's", async () => {
    const t = rig();
    const on = defaults();
    const bunOff = { ...on, bun: { ...on.bun, enabled: false } };
    expect(await t.apply(bunOff, on)).toEqual({ stopped: { python: 0, bun: 2 }, provisioning: false });
    expect(t.calls).toContain("cancel bun");
    expect(t.ev.stopRuntime).toHaveBeenCalledTimes(1);
    expect(t.ev.stopRuntime).toHaveBeenCalledWith("bun", expect.stringContaining("turned off"));
    // already off before: nothing to stop
    expect(await t.apply(bunOff, bunOff)).toEqual({ stopped: { python: 0, bun: 0 }, provisioning: false });
    const pyOff = { ...on, python: { ...on.python, enabled: false } };
    expect(await t.apply(pyOff, on)).toMatchObject({ stopped: { python: 2, bun: 0 } });
  });

  it("a Bun that is newly on, or on another channel or tag, is provisioned in the background when downloads are allowed", async () => {
    const on = defaults();
    for (const [next, expected] of [
      [{ ...on, bun: { ...on.bun, channel: "pinned" as const, tag: "bun-v1.2.3" } }, true],
      [{ ...on, bun: { ...on.bun, channel: "installed" as const } }, false],
      [{ ...on, autoDownload: false, bun: { ...on.bun, channel: "pinned" as const, tag: "bun-v1.2.3" } }, false],
      [{ ...on, updateCheckIntervalHours: 48 }, false],
    ] as const) {
      const t = rig();
      expect((await t.apply(next, on)).provisioning).toBe(expected);
      expect(t.assets.ensure).toHaveBeenCalledTimes(expected ? 1 : 0);
    }
    const t = rig();
    const off = { ...on, bun: { ...on.bun, enabled: false } };
    expect((await t.apply(on, off)).provisioning).toBe(true);
  });

  it("Python is downloaded only for a machine without one, when a setting that decides it changed", async () => {
    const on = defaults();
    const off = { ...on, autoDownload: false };
    for (const [own, next, expected] of [[true, on, false], [false, on, true], [false, { ...on, python: { ...on.python, interpreter: "/x/python" } }, false]] as const) {
      const t = rig();
      t.own.python = own;
      await t.apply(next, off);
      await new Promise((r) => setTimeout(r, 1));
      expect(t.calls.includes("ensure python")).toBe(expected);
    }
  });
});

// ---- the host's view ----------------------------------------------------------------------------------------------------

const status = (over: Partial<AssetStatus> = {}): AssetStatus => ({ id: "bun", state: "ready", channel: "latest", target: "windows-x64", installedVersions: [], ...over });
const active = { version: "1.4.5", tag: "bun-v1.4.5", releaseId: 1, target: "windows-x64", digest: "ab".repeat(32), installedAt: 1000, size: 99 * 1024 * 1024 };
const kernel = (over: Partial<KernelOverview> = {}): KernelOverview => ({ kernelId: "ek-0123456789abcdef", runtime: "bun", state: "ready", persistent: true, ageMs: 5000, idleMs: 100, cellRunning: false, queued: 0, ...over });

function rig(opts: { asset?: AssetStatus; settings?: Partial<RuntimeSettings>; backends?: BackendStatus[]; generation?: number | undefined; kernels?: KernelOverview[]; ops?: { id: string }[] } = {}) {
  const asset = opts.asset ?? status({ state: "ready", active, installedVersions: [active] });
  const calls: string[] = [];
  const settings = { ...defaults(), ...opts.settings };
  const deps: RuntimesDeps = {
    assets: {
      status: (id: string) => Promise.resolve(id === "python" ? status({ id: "python", state: "missing" }) : asset),
      operations: () => (opts.ops ?? []).map((o) => ({ kind: "asset" as const, id: `asset:${o.id}`, tool: "asset_install" as const, state: "running" as const, startedAt: 10, updatedAt: 11, summary: "Installing bun", cancellable: true as const, progress: { phase: "downloading" as const, receivedBytes: 5, totalBytes: 10, bytesPerSecond: 2 } })),
      ensure: vi.fn((id: string, o?: object) => { calls.push(`ensure ${id} ${JSON.stringify(o)}`); return Promise.reject(new Error("x")); }),
      reinstall: vi.fn((id: string) => { calls.push(`reinstall ${id}`); return Promise.reject(new Error("x")); }),
      cleanup: vi.fn((id: string) => { calls.push(`cleanup ${id}`); return Promise.resolve({ removed: ["1.0.0 x"], freedBytes: 50 * 1024 * 1024, keptBytes: 0, warnings: ["in use"] }); }),
      cancel: vi.fn((id: string) => { calls.push(`cancel ${id}`); return (opts.ops ?? []).some((o) => o.id === id); }),
    },
    eval: {
      runtimes: () => Promise.resolve(opts.backends ?? [{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }]),
      overview: () => opts.kernels ?? [kernel()],
      stopResource: vi.fn((_g: number, _k: string, id: string) => { calls.push(`stop ${id}`); return Promise.resolve({ state: "cancelled", cancel: "confirmed", confirmed: true }); }),
      resetAny: vi.fn((_g: number, id: string) => { calls.push(`reset ${id}`); return Promise.resolve({ found: true as const, stopped: false, outcome: "ended" as const }); }),
    },
    settings: () => ({ settings, problems: [] }),
    platform: "win32", arch: "x64", remoteName: null, isTrusted: () => true,
    generation: () => ("generation" in opts ? opts.generation : 1),
    grammars: () => ({ release: "r1", total: 40, linked: 10, installed: 3, notInstalled: 27, invalid: 0, downloadsAllowed: true }),
  };
  return { r: new Runtimes(deps), calls, deps };
}
const signal = new AbortController().signal;

describe("the host's Runtimes facts", () => {
  it("offers Retry after a failed update although the installed version is ready", async () => {
    const { r } = rig({ asset: status({ active, installedVersions: [active], error: { code: "smoke_failed", message: "the installed program failed its health check" } }) });
    expect((await r.facts(signal)).assets[0]).toMatchObject({ state: "ready", error: { code: "smoke_failed" }, can: { retry: null } });
  });

  it("reports Bun as the Asset Manager records it, Python without a path, kernels without code or owners", async () => {
    const { r } = rig({ asset: status({ active, installedVersions: [active], provenance: { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", releaseId: 1, tag: "bun-v1.4.5", assetName: "bun-windows-x64.zip", archiveSha256: "cd".repeat(32), stale: false }, lastCheckedAt: 5 }), ops: [{ id: "bun" }] });
    const f = await r.facts(signal);
    expect(f).toMatchObject({ platform: "win32-x64", remote: null, trusted: true, activation: true });
    expect(f.assets[0]).toMatchObject({ id: "bun", state: "ready", channel: "latest", active: { tag: "bun-v1.4.5", size: 99 * 1024 * 1024 }, provenance: { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", assetName: "bun-windows-x64.zip" }, can: { retry: "alreadyReady", reinstall: null, cleanup: null } });
    expect(f.runtimes).toEqual([{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }]);
    expect(f.kernels).toEqual([expect.objectContaining({ kernelId: "ek-0123456789abcdef", cellRunning: false })]);
    expect(f.pending).toEqual([{ id: "bun", summary: "Installing bun", state: "running", startedAt: 10, progress: { phase: "downloading", receivedBytes: 5, totalBytes: 10, bytesPerSecond: 2 } }]);
    expect(f.grammars).toMatchObject({ installed: 3, downloadsAllowed: true });
    expect(JSON.stringify(f)).not.toMatch(/[A-Za-z]:\\|\/home\/|https?:\/\//);
  });

  it("scrubs a path out of a reason the backend or the manager gave", async () => {
    const { r } = rig({ asset: status({ state: "failed", error: { code: "storage", message: "could not write C:\\Users\\mew\\AppData\\bun.zip" } }), backends: [{ runtime: "python", state: "unavailable", reason: "no interpreter in C:\\Python312\\python.exe", retryable: true }, { runtime: "bun", state: "ready" }] });
    const f = await r.facts(signal);
    expect(JSON.stringify(f)).not.toMatch(/mew|Python312/);
    expect(f.assets[0]!.error?.message).toContain("<path>");
  });

  it("lists no kernels when no workspace is active and says so", async () => {
    const { r } = rig({ generation: undefined });
    expect(await r.facts(signal)).toMatchObject({ activation: false, kernels: [] });
  });

  it("explains why an action is not available: turned off, installed channel, unsupported, busy, nothing earlier", async () => {
    const can = async (o: Parameters<typeof rig>[0]) => (await rig(o).r.facts(signal)).assets[0]!.can;
    const on = defaults();
    expect(await can({ settings: { bun: { ...on.bun, enabled: false } } })).toMatchObject({ retry: "turnedOff", reinstall: "turnedOff", cleanup: null });
    expect(await can({ asset: status({ channel: "installed", state: "missing" }) })).toMatchObject({ retry: "installedChannel", reinstall: "installedChannel" });
    expect(await can({ asset: status({ state: "unsupported", unsupportedReason: "no build" }) })).toEqual({ retry: "unsupported", reinstall: "unsupported", cleanup: "unsupported" });
    expect(await can({ asset: status({ state: "downloading", active }) })).toEqual({ retry: "busy", reinstall: "busy", cleanup: "busy" });
    expect(await can({ asset: status({ state: "failed", error: { code: "network", message: "x" } }) })).toMatchObject({ retry: null });
  });
});

describe("runtimes.act", () => {
  it("refuses malformed requests: unknown action, missing or forged target", async () => {
    const { r, calls } = rig();
    for (const p of [{}, { action: "format" }, { action: "retry" }, { action: "retry", target: 5 }, { action: "retry", target: "../bun" }, { action: "retry", target: "BUN" }, { action: "stopKernel", target: "bun" }, { action: "resetKernel", target: "ek-zz" }, { action: "stopKernel", target: "ek-0123456789abcdef/../x" }]) {
      await expect(r.act(p as Record<string, unknown>), JSON.stringify(p)).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(calls).toEqual([]);
  });

  it("refuses what the facts say is not allowed, without touching the manager", async () => {
    const on = defaults();
    const { r, calls } = rig({ settings: { bun: { ...on.bun, enabled: false } } });
    expect(await r.act({ action: "retry", target: "bun" })).toEqual({ ok: false, code: "refused", reason: "turnedOff" });
    expect(await r.act({ action: "reinstall", target: "bun" })).toEqual({ ok: false, code: "refused", reason: "turnedOff" });
    expect(calls).toEqual([]);
  });

  it("runs the allowed ones as user-initiated and reports what happened", async () => {
    const failed = rig({ asset: status({ state: "failed", error: { code: "network", message: "x" } }) });
    expect(await failed.r.act({ action: "retry", target: "bun" })).toEqual({ ok: true, code: "started" });
    expect(failed.calls[0]).toBe('ensure bun {"userInitiated":true,"force":true}');
    const ready = rig();
    expect(await ready.r.act({ action: "reinstall", target: "bun" })).toEqual({ ok: true, code: "reinstallStarted" });
    expect(ready.calls).toEqual(["reinstall bun"]);
    const tidy = rig();
    expect(await tidy.r.act({ action: "cleanup", target: "bun" })).toEqual({ ok: true, code: "cleaned", removed: 1, freedMB: 50, kept: 1 });
  });

  it("cancels a running download only when one is running", async () => {
    expect(await rig({ ops: [{ id: "bun" }] }).r.act({ action: "cancelInstall", target: "bun" })).toEqual({ ok: true, code: "installCancelled" });
    expect(await rig().r.act({ action: "cancelInstall", target: "bun" })).toEqual({ ok: false, code: "noInstall" });
  });

  it("stops or resets only a kernel this host lists for the active workspace", async () => {
    const t = rig();
    expect(await t.r.act({ action: "stopKernel", target: "ek-0123456789abcdef" })).toEqual({ ok: true, code: "kernelStopped" });
    expect(await t.r.act({ action: "resetKernel", target: "ek-0123456789abcdef" })).toEqual({ ok: true, code: "kernelReset" });
    expect(await t.r.act({ action: "stopKernel", target: "ek-ffffffffffffffff" })).toEqual({ ok: false, code: "kernelGone" });
    expect(t.calls).toEqual(["stop ek-0123456789abcdef", "reset ek-0123456789abcdef"]);
    const none = rig({ generation: undefined });
    expect(await none.r.act({ action: "stopKernel", target: "ek-0123456789abcdef" })).toEqual({ ok: false, code: "noActivation" });
    expect(none.calls).toEqual([]);
  });

  it("does not claim a kernel stopped when its end was not confirmed", async () => {
    const t = rig();
    (t.deps.eval.stopResource as unknown as Mock).mockResolvedValueOnce({ state: "unknown", cancel: "unknown", confirmed: false });
    expect(await t.r.act({ action: "stopKernel", target: "ek-0123456789abcdef" })).toEqual({ ok: false, code: "kernelUnconfirmed" });
  });
});

describe("the runtime switches of the eval host", () => {
  it("a runtime that is turned off says so in its probe and refuses to start, without running anything", async () => {
    const { createEvalHost } = await import("../src/workspace/eval/index.js");
    const host = createEvalHost({ storageDir: undefined, extensionDir: "I:/nowhere", enabled: (rt) => rt === "bun" });
    const s = await host.runtimes(signal);
    expect(s.find((x) => x.runtime === "python")).toMatchObject({ state: "disabled", retryable: false });
    expect(s.find((x) => x.runtime === "python")!.reason).toContain("codemcp.eval.python.enabled");
    expect(s.find((x) => x.runtime === "bun")!.state).not.toBe("disabled");
    await host.dispose();
  });
});
