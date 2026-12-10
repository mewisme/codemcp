// Managed package environment of the Bun backend: installs from local paths (no network), the project stays untouched, lifecycle
// scripts are off by default and gated, state loss is announced, and an unreachable registry fails fast instead of hanging.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nameOfSpec, validateSpecs } from "../src/workspace/eval/bun/index.js";
import { BUN_PATH, makeRig, type Rig } from "./support/bun-eval.js";

function makePackage(root: string, name: string, version: string, extra: Record<string, unknown> = {}): string {
  const dir = join(root, `${name}-${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js", ...extra }));
  writeFileSync(join(dir, "index.js"), `module.exports = { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)} };\n`);
  return dir;
}

const listing = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

describe("package specifiers", () => {
  it("accepts names, ranges, scoped names and paths, and rejects options and control characters", () => {
    expect(() => validateSpecs(["zod@3", "@scope/pkg@^1.2", "file:/some dir/pkg", "./local.tgz"])).not.toThrow();
    for (const bad of ["--registry=http://evil", "-g", "a\nb", "", "a".repeat(600)]) expect(() => validateSpecs([bad]), bad).toThrow();
    expect(() => validateSpecs([])).toThrow();
    expect(nameOfSpec("@scope/pkg@^1.2")).toBe("@scope/pkg");
    expect(nameOfSpec("zod@3")).toBe("zod");
    expect(nameOfSpec("file:/x/y")).toBeUndefined();
  });
});

describe.skipIf(!BUN_PATH)("Bun managed packages (real Bun, no network)", () => {
  const rigs: Rig[] = [];
  const servers: Server[] = [];
  const rig = (extra = {}): Rig => {
    const r = makeRig(extra);
    rigs.push(r);
    return r;
  };
  afterAll(async () => {
    await Promise.all(rigs.map((r) => r.cleanup()));
    for (const s of servers) s.close();
  }, 60000);

  it("installs a local package into the managed directory, imports it, and leaves the project untouched (BUN-03)", async () => {
    const r = rig();
    writeFileSync(join(r.workspace, "keep.txt"), "mine\n");
    const before = listing(r.workspace);
    const src = makePackage(r.root, "cm-local-pkg", "1.0.0", { scripts: { postinstall: "echo ran > postinstall-ran.txt" } });
    const k = await r.start();
    await r.run(k, "var keepMe = 41");
    const { result, out } = await r.run(k, `const res = await bun.install(${JSON.stringify(`file:${src}`)});\nconst m = await import('cm-local-pkg');\n[res.installed, res.restartRequired, m.default.version, keepMe + 1]`);
    expect(result).toMatchObject({ state: "completed", stateLost: false });
    expect(out.displays[0]).toMatchObject({ type: "json", data: [[{ name: "cm-local-pkg", version: "1.0.0" }], false, "1.0.0", 42] });
    expect(out.status.some((s) => s.op === "install")).toBe(true);
    // the package is importable by later cells too
    const next = await r.run(k, "require('cm-local-pkg').name");
    expect(next.out.displays[0]).toEqual({ type: "text", data: "cm-local-pkg" });
    // nothing in the workspace changed; the environment lives in the kernel's own directory
    expect(listing(r.workspace)).toEqual(before);
    expect(existsSync(join(r.workspace, "package.json"))).toBe(false);
    expect(existsSync(join(r.workspace, "node_modules"))).toBe(false);
    const kernelDir = readdirSync(r.dir).map((d) => join(r.dir, d)).find((d) => existsSync(join(d, "pkg", "node_modules", "cm-local-pkg")));
    expect(kernelDir).toBeDefined();
    // lifecycle scripts did not run
    expect(existsSync(join(kernelDir!, "pkg", "node_modules", "cm-local-pkg", "postinstall-ran.txt"))).toBe(false);
  }, 90000);

  it("installs a tarball and refuses lifecycle scripts unless the policy allows them", async () => {
    const calls: { specs: string[]; scripts: boolean }[] = [];
    const r = rig({
      installPolicy: (req: { specs: string[]; scripts: boolean }) => {
        calls.push(req);
        return Promise.resolve(req.scripts && req.specs.some((s) => s.includes("denied")) ? { allow: false as const, reason: "not for this one" } : { allow: true as const });
      },
    });
    const src = makePackage(r.root, "cm-script-pkg", "1.0.0", { scripts: { postinstall: "echo ran > postinstall-ran.txt" } });
    const packed = join(r.root, "packed");
    mkdirSync(packed);
    const k = await r.start();
    const tgz = await r.run(k, `const p = Bun.spawnSync([process.execPath, 'pm', 'pack', '--destination', ${JSON.stringify(packed)}], { cwd: ${JSON.stringify(src)}, stdout: 'pipe', stderr: 'pipe' }); p.exitCode`);
    expect(tgz.out.displays[0]).toEqual({ type: "text", data: "0" });
    const file = join(packed, readdirSync(packed)[0]!);
    const plain = await r.run(k, `await bun.install(${JSON.stringify(file)}); require('cm-script-pkg').version`);
    expect(plain.result.state).toBe("completed");
    expect(plain.out.displays[0]).toEqual({ type: "text", data: "1.0.0" });
    expect(calls[0]).toMatchObject({ scripts: false });
    const denied = await r.run(k, "await bun.install('denied-pkg', { scripts: true })");
    expect(denied.result.state).toBe("failed");
    expect(denied.result.error).toMatchObject({ name: "PackageInstallError", message: "not for this one" });
    expect(calls[1]).toMatchObject({ scripts: true });
  }, 90000);

  it("without a policy, a request for lifecycle scripts is refused", async () => {
    const r = rig();
    const k = await r.start();
    const { result } = await r.run(k, "await bun.install('anything', { scripts: true })");
    expect(result.state).toBe("failed");
    expect(result.error?.message).toMatch(/explicit approval/);
  });

  it("runs the scripts of a package only when the policy allows them", async () => {
    const r = rig({ installPolicy: () => Promise.resolve({ allow: true as const }) });
    const src = makePackage(r.root, "cm-trusted-pkg", "1.0.0", { scripts: { postinstall: "echo ran > postinstall-ran.txt" } });
    const k = await r.start();
    const { result, out } = await r.run(k, `await bun.install(${JSON.stringify(`file:${src}`)}, { scripts: true }); 'ok'`);
    expect(result.state).toBe("completed");
    expect(out.status.some((s) => /lifecycle scripts allowed/.test(s.message ?? ""))).toBe(true);
    const dir = readdirSync(r.dir).map((d) => join(r.dir, d, "pkg", "node_modules", "cm-trusted-pkg")).find((d) => existsSync(d));
    expect(dir && existsSync(join(dir, "postinstall-ran.txt"))).toBe(true);
  }, 90000);

  it("restarts the worker and says so when a package that may already be loaded changes (BUN-04)", async () => {
    const r = rig();
    const v1 = makePackage(r.root, "cm-upd-pkg", "1.0.0");
    const v2 = makePackage(r.root, "cm-upd-pkg", "2.0.0");
    const k = await r.start();
    await r.run(k, `await bun.install(${JSON.stringify(`file:${v1}`)}); var before = require('cm-upd-pkg').version; before`);
    const pid = k.pid;
    const up = await r.run(k, `const res = await bun.install(${JSON.stringify(`file:${v2}`)}); res.restartRequired`);
    expect(up.result.state).toBe("completed");
    expect(up.result.stateLost).toBe(true);
    expect(up.out.displays[0]).toEqual({ type: "text", data: "true" });
    expect(up.out.status.some((s) => s.op === "worker-restarted" && s.message === "Worker restarted; globals cleared")).toBe(true);
    expect(up.out.stderr).toContain("Worker restarted; globals cleared");
    const after = await r.run(k, "[typeof before, require('cm-upd-pkg').version]");
    expect(after.out.displays[0]).toMatchObject({ type: "json", data: ["undefined", "2.0.0"] });
    expect(after.result.stateLost).toBe(true);
    expect(k.pid).not.toBe(pid);
  }, 90000);

  it("does not auto-install a missing package at import time", async () => {
    const r = rig();
    const k = await r.start();
    const t0 = Date.now();
    const { result } = await r.run(k, "await import('cm-surely-not-installed-xyz')");
    expect(result.state).toBe("failed");
    expect(result.error?.message).toMatch(/cannot find|not found|resolve/i);
    expect(Date.now() - t0).toBeLessThan(15000);
    expect(readdirSync(r.dir).every((d) => !existsSync(join(r.dir, d, "pkg", "node_modules", "cm-surely-not-installed-xyz")))).toBe(true);
  }, 60000);

  it("reports an unreachable registry quickly and keeps the kernel", async () => {
    const r = rig();
    const k = await r.start({ env: { ...(await import("./support/bun-eval.js")).kernelEnv(), BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/", NPM_CONFIG_REGISTRY: "http://127.0.0.1:1/" } });
    const t0 = Date.now();
    const { result, out } = await r.run(k, "var alive = 1;\nawait bun.install('zod@3')", "js", { timeoutMs: 60000 });
    expect(Date.now() - t0).toBeLessThan(40000);
    expect(result.state).toBe("failed");
    expect(result.error).toMatchObject({ name: "PackageInstallError" });
    expect(result.error?.message).toMatch(/registry|network|reach|failed/i);
    expect(out.status.some((s) => s.op === "install" && /failed/i.test(s.message ?? ""))).toBe(true);
    expect((await r.run(k, "alive")).out.displays[0]).toEqual({ type: "text", data: "1" });
  }, 90000);

  it("times out an install whose registry never answers and kills the installer", async () => {
    const hang = createServer(() => undefined);
    servers.push(hang);
    await new Promise<void>((res) => hang.listen(0, "127.0.0.1", res));
    const port = (hang.address() as AddressInfo).port;
    const r = rig({ installTimeoutMs: 2000 });
    const k = await r.start({ env: { ...(await import("./support/bun-eval.js")).kernelEnv(), BUN_CONFIG_REGISTRY: `http://127.0.0.1:${port}/` } });
    const t0 = Date.now();
    const { result } = await r.run(k, "await bun.install('left-pad')", "js", { timeoutMs: 60000 });
    expect(result.state).toBe("failed");
    expect(result.error?.message).toMatch(/did not finish within 2 seconds/);
    expect(Date.now() - t0).toBeLessThan(20000);
  }, 60000);

  it("cancelling the cell cancels the install in flight", async () => {
    const hang = createServer(() => undefined);
    servers.push(hang);
    await new Promise<void>((res) => hang.listen(0, "127.0.0.1", res));
    const port = (hang.address() as AddressInfo).port;
    const r = rig();
    const k = await r.start({ env: { ...(await import("./support/bun-eval.js")).kernelEnv(), BUN_CONFIG_REGISTRY: `http://127.0.0.1:${port}/` } });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const t0 = Date.now();
    const { result } = await r.run(k, "await bun.install('left-pad')", "js", { signal: ac.signal, timeoutMs: 60000 });
    expect(result.state).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(15000);
    expect((await r.run(k, "2 + 2")).out.displays[0]).toEqual({ type: "text", data: "4" });
  }, 60000);

  it("rejects specifiers that would be read as installer options", async () => {
    const r = rig();
    const k = await r.start();
    const { result } = await r.run(k, "await bun.install('--registry=http://evil.example/')");
    expect(result.state).toBe("failed");
    expect(result.error?.message).toMatch(/dash|control/);
    expect(readFileSync(join(r.dir, readdirSync(r.dir)[0]!, "pkg", "package.json"), "utf8")).not.toContain("evil");
  });
});
