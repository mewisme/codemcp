// The dev-control helper's rules (integration-tests/dev-control/core.cjs) against a real temp directory and a fake editor.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface Descriptor { windowId: string; folders: string[]; heartbeatAt: number; startedAt?: number }
interface Core {
  parseCommand(text: string, now: number): { ok: boolean; verb?: string; reason?: string };
  selectWindow(d: Descriptor[], sel: { windowId?: string; folder?: string }, now: number, platform?: string): { window?: Descriptor; error?: string };
  readWindows(fs: unknown, dir: string): Descriptor[];
  sendCommand(fs: unknown, dir: string, windowId: string, verb: string, now: number): string;
  takeResult(fs: unknown, dir: string, cmdId: string): { ok: boolean; detail: string } | undefined;
  createController(deps: Record<string, unknown>): { windowId: string; tick(): Promise<void>; dispose(): void };
  isId(s: unknown): boolean;
  installedGateways(processes: { pid: number; command: string }[], extensionPath: string, platform: string): number[];
  retainedKernels(fs: unknown, storageDir: string, isAlive: (pid: number) => boolean): number;
  activeWork(d: { connect(): Promise<(tool: string) => Promise<{ value?: unknown; error?: string }>>; kernels(): number }): Promise<string[]>;
  COMMAND_TTL_MS: number;
  STALE_MS: number;
}
const core = createRequire(import.meta.url)("../dev-control/core.cjs") as Core;

let dir: string;
let clock: number;
let executed: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cm-devctl-"));
  clock = 1_000_000;
  executed = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function controller(opts: { fail?: boolean } = {}) {
  return core.createController({
    dir, now: () => clock, pid: 1,
    execute: async (c: string) => { executed.push(c); if (opts.fail) throw new Error("boom at C:\\Users\\me\\secret"); },
    folders: () => ["C:\\proj\\a"],
    codemcp: () => ({ version: "0.3.0", active: true }),
  });
}
const enable = () => writeFileSync(join(dir, "enabled"), "");

describe("inert without the flag", () => {
  it("writes no descriptor and runs nothing, even for a queued command", async () => {
    const c = controller();
    mkdirSync(join(dir, "inbox", c.windowId), { recursive: true });
    const id = core.sendCommand(fs, dir, c.windowId, "activate", clock);
    await c.tick();
    expect(existsSync(join(dir, "windows"))).toBe(false);
    expect(executed).toEqual([]);
    expect(core.takeResult(fs, dir, id)).toBeUndefined();
    expect(readdirSync(join(dir, "inbox", c.windowId))).toHaveLength(1); // untouched, and it expires on its own
  });

  it("removes its descriptor when the flag disappears", async () => {
    enable();
    const c = controller();
    await c.tick();
    expect(core.readWindows(fs, dir)).toHaveLength(1);
    rmSync(join(dir, "enabled"));
    await c.tick();
    expect(core.readWindows(fs, dir)).toHaveLength(0);
  });
});

describe("commands", () => {
  it("consumes a reload before executing it, so a window coming back from it cannot replay it", async () => {
    enable();
    let windowId = "";
    let inboxAtExecute = -1;
    const c = core.createController({
      dir, now: () => clock, pid: 1, folders: () => [], codemcp: () => ({ version: null, active: false }),
      execute: async (command: string) => { executed.push(command); inboxAtExecute = readdirSync(join(dir, "inbox", windowId)).length; },
    });
    windowId = c.windowId;
    const id = core.sendCommand(fs, dir, windowId, "reload", clock);
    await c.tick();
    expect(executed).toEqual(["workbench.action.reloadWindow"]);
    expect(inboxAtExecute).toBe(0); // the command file was already gone when the editor command ran
    expect(core.takeResult(fs, dir, id)).toMatchObject({ ok: true, detail: "reloading" }); // written before the window goes away
    await c.tick(); // a second pass (the reloaded window's equivalent) finds nothing to run
    expect(executed).toHaveLength(1);
  });

  it("maps activate and reconcile to the CodeMCP commands and reports a failure without leaking paths", async () => {
    enable();
    const ok = controller();
    const a = core.sendCommand(fs, dir, ok.windowId, "activate", clock);
    const r = core.sendCommand(fs, dir, ok.windowId, "reconcile", clock);
    await ok.tick();
    expect(executed.sort()).toEqual(["codemcp.activateHere", "codemcp.reconcile"]);
    expect(core.takeResult(fs, dir, a)).toMatchObject({ ok: true });
    expect(core.takeResult(fs, dir, r)).toMatchObject({ ok: true });
    const bad = controller({ fail: true });
    const b = core.sendCommand(fs, dir, bad.windowId, "activate", clock);
    await bad.tick();
    const res = core.takeResult(fs, dir, b);
    expect(res?.ok).toBe(false);
    expect(res?.detail).not.toContain("secret");
    expect(res?.detail).not.toContain("Users");
  });

  it("rejects verbs outside the whitelist, expired and future commands, and runs none of them", async () => {
    enable();
    const c = controller();
    expect(() => core.sendCommand(fs, dir, c.windowId, "clearBlocked", clock)).toThrow();
    const inbox = join(dir, "inbox", c.windowId);
    mkdirSync(inbox, { recursive: true });
    const put = (name: string, body: unknown) => writeFileSync(join(inbox, `${name}.json`), JSON.stringify(body));
    put("aaaaaaaa-1", { verb: "run", createdAt: clock });
    put("aaaaaaaa-2", { verb: "reload", createdAt: clock - core.COMMAND_TTL_MS - 1 });
    put("aaaaaaaa-3", { verb: "reload", createdAt: clock + core.COMMAND_TTL_MS + 1 });
    writeFileSync(join(inbox, "aaaaaaaa-4.json"), "not json");
    writeFileSync(join(inbox, "..evil.json"), JSON.stringify({ verb: "reload", createdAt: clock }));
    await c.tick();
    expect(executed).toEqual([]);
    expect(core.takeResult(fs, dir, "aaaaaaaa-1")).toMatchObject({ ok: false, detail: "verb not allowed" });
    expect(core.takeResult(fs, dir, "aaaaaaaa-2")).toMatchObject({ ok: false, detail: "expired" });
    expect(core.takeResult(fs, dir, "aaaaaaaa-3")).toMatchObject({ ok: false });
    expect(readFileSync(join(inbox, "..evil.json"), "utf8")).toContain("reload"); // an id that is not an id is never read
  });

  it("refuses ids that could leave the control directory", () => {
    for (const bad of ["../x", "a/b", "a\\b", "short", "UPPERCASE-ID-123", ""]) expect(core.isId(bad), bad).toBe(false);
    expect(() => core.sendCommand(fs, dir, "../outside-the-dir", "status", clock)).toThrow();
    expect(() => core.takeResult(fs, dir, "..\\..\\x")).toThrow();
  });
});

describe("running work", () => {
  const answering = (r: { value?: unknown; error?: string }) => ({ connect: async () => async () => r, kernels: () => 0 });
  const idle = { value: { running: 0, queued: 0 } };

  it("counts the runs and kernels of every client", async () => {
    const kernel = (host: string, name: string) => mkdirSync(join(dir, "scratch", "eval", host, name), { recursive: true });
    expect(core.retainedKernels(fs, dir, () => true)).toBe(0); // nothing was ever run
    kernel("host-11-aa", "k-1");
    kernel("host-11-aa", "k-2");
    kernel("host-22-bb", "k-3");
    kernel("host-33-cc", "k-4"); // left behind by a host that crashed
    kernel("host-a0754528bbb15df9", "k-5"); // of an earlier release, which does not say whose it is
    const kernels = () => core.retainedKernels(fs, dir, (pid) => pid !== 33);
    expect(await core.activeWork({ ...answering(idle), kernels })).toEqual(["4 execute session(s)"]);
    expect(await core.activeWork(answering({ value: { running: 1, queued: 2 } }))).toEqual(["3 subagent run(s)"]);
    expect(await core.activeWork(answering(idle))).toEqual([]);
  });

  it("fails when it cannot tell, and knows that nothing runs without an active workspace", async () => {
    await expect(core.activeWork({ connect: async () => { throw new Error("the endpoint is off"); }, kernels: () => 0 })).rejects.toThrow("endpoint is off");
    await expect(core.activeWork(answering({ error: "Internal: storage error" }))).rejects.toThrow("storage error");
    await expect(core.activeWork(answering({ value: {} }))).rejects.toThrow();
    expect(await core.activeWork(answering({ error: "NotActive: no workspace is active" }))).toEqual([]);
  });

  it("names only the gateways of the installed extension", () => {
    const win = [
      { pid: 1, command: "c:\\Users\\me\\.vscode\\extensions\\mewisme.codemcp-0.5.0\\bin\\codemcp-gateway.exe" },
      { pid: 2, command: "I:\\repo\\target\\debug\\codemcp-gateway.exe" },
      { pid: 3, command: "C:\\Users\\me\\.vscode\\extensions\\mewisme.codemcp-0.5.0-old\\bin\\codemcp-gateway.exe" },
    ];
    expect(core.installedGateways(win, "C:\\Users\\me\\.vscode\\extensions\\mewisme.codemcp-0.5.0", "win32")).toEqual([1]);
    const posix = [{ pid: 4, command: "/h/.vscode/extensions/x/bin/codemcp-gateway --shell-worker" }, { pid: 5, command: "vim /h/.vscode/extensions/x/bin/codemcp-gateway" }];
    expect(core.installedGateways(posix, "/h/.vscode/extensions/x", "linux")).toEqual([4]);
  });
});

describe("window selection", () => {
  const w = (id: string, folders: string[], beat: number): Descriptor => ({ windowId: id, folders, heartbeatAt: beat });
  const now = 1_000_000;

  it("ignores windows whose heartbeat is stale", () => {
    const r = core.selectWindow([w("aaaaaaaa-old", ["C:\\p"], now - core.STALE_MS - 1)], { folder: "C:\\p" }, now, "win32");
    expect(r.error).toBeDefined();
  });

  it("picks the window whose folder equals or contains the target, case-insensitively on Windows, preferring the deepest", () => {
    const list = [w("aaaaaaaa-root", ["C:\\Proj"], now), w("aaaaaaaa-deep", ["C:\\Proj\\sub"], now - 1000)];
    expect(core.selectWindow(list, { folder: "c:\\proj\\sub\\x" }, now, "win32").window?.windowId).toBe("aaaaaaaa-deep");
    expect(core.selectWindow(list, { folder: "C:\\Projector" }, now, "win32").error).toBeDefined(); // a prefix of the name is not a parent
  });

  it("will not guess between two windows on the same folder with close heartbeats", () => {
    const list = [w("aaaaaaaa-one", ["/p"], now), w("aaaaaaaa-two", ["/p"], now - 100)];
    expect(core.selectWindow(list, { folder: "/p" }, now, "linux").error).toMatch(/window-id/);
    expect(core.selectWindow(list, { windowId: "aaaaaaaa-two" }, now, "linux").window?.windowId).toBe("aaaaaaaa-two");
  });
});
