// interpreter selection (configured, active env, project .venv, system), version window, honest status, and project-mode %pip.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPythonBackend } from "../src/workspace/eval/python/index.js";
import { InterpreterResolver, candidates, versionSupported } from "../src/workspace/eval/python/resolver.js";
import { RUNNER, run, sandbox, writeWheel } from "./support/eval-python.js";

const T = 120_000;
const win = process.platform === "win32";
const AB = new AbortController().signal;

describe("python interpreter resolver", () => {
  let root: string;
  let venvPython: string;
  let sysPython: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-pyres-")));
    sysPython = execFileSync(win ? "python" : "python3", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
    execFileSync(sysPython, ["-m", "venv", join(root, ".venv")], { stdio: "ignore" });
    venvPython = join(root, ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python");
  }, T);
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const sysEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: process.env["PATH"], Path: process.env["Path"], SystemRoot: process.env["SystemRoot"], ...extra });

  it("supports exactly CPython 3.9 - 3.14", () => {
    expect([[3, 8, 20], [3, 9, 0], [3, 12, 4], [3, 14, 7], [3, 15, 0], [4, 0, 0], [2, 7, 18]].map((v) => versionSupported(v))).toEqual([false, true, true, true, false, false, false]);
  });

  it("orders candidates: active venv, Conda, project .venv, then the system", () => {
    const env = sysEnv({ VIRTUAL_ENV: join(tmpdir(), "active-venv"), CONDA_PREFIX: join(tmpdir(), "conda") });
    const list = candidates({ env, roots: [root], cwd: root, trustWorkspace: true });
    expect(list.map((c) => c.source).slice(0, 3)).toEqual(["active-env", "active-env", "project"]);
    expect(list[0]?.exe).toContain("active-venv");
    expect(list[1]?.exe).toContain("conda");
    expect(list.at(-1)?.source).toBe("system");
  });

  it("prefers the project .venv over the system interpreter and starts kernels on it", async () => {
    const backend = createPythonBackend({ runnerPath: RUNNER, env: sysEnv(), workspaceRoots: () => [root], trustWorkspace: () => true });
    const r = await backend.resolve(root);
    expect(r.ok && r.interpreter.source).toBe("project");
    expect(r.ok && r.interpreter.venv).toBe(true);
    const status = await backend.probe(AB);
    expect(status).toMatchObject({ runtime: "python", state: "ready" });
    expect(status.version).toMatch(/^3\.\d+\.\d+$/);
    const sb = sandbox({ env: sysEnv(), workspaceRoots: () => [root], trustWorkspace: () => true });
    try {
      const k = await sb.start({ cwd: root });
      const info = await run(k, "import sys\nsys.prefix", { cwd: root });
      expect(String(info.displays[0]?.data)).toContain(".venv");
    } finally {
      await sb.cleanup();
    }
  }, T);

  it("uses the environment of the extension host when one is active", async () => {
    const empty = mkdtempSync(join(tmpdir(), "cm-pyempty-"));
    try {
      const backend = createPythonBackend({ runnerPath: RUNNER, env: sysEnv({ VIRTUAL_ENV: join(root, ".venv") }), workspaceRoots: () => [empty] });
      const r = await backend.resolve(empty);
      expect(r.ok && r.interpreter.source).toBe("active-env");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  }, T);

  it("honours an explicit interpreter and refuses an unusable one without falling back", async () => {
    const resolver = new InterpreterResolver();
    const base = { env: sysEnv(), roots: [root], cwd: root };
    const ok = await resolver.resolve({ ...base, configured: { path: sysPython, scope: "user" } });
    expect(ok.ok && ok.interpreter.source).toBe("configured");
    const bad = async (path: string, scope: "user" | "workspace" = "user", trust = false) => resolver.resolve({ ...base, configured: { path, scope }, trustWorkspace: trust });
    const cases = [await bad("python"), await bad(join(root, "nothing-here")), await bad(root), await bad(process.execPath)];
    for (const r of cases) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toMatch(/configured Python interpreter is not usable/);
        expect(r.reason).not.toContain(root);
        expect(r.retryable).toBe(false);
      }
    }
    const ws = await bad(sysPython, "workspace");
    expect(ws.ok).toBe(false);
    expect(!ws.ok && ws.reason).toMatch(/workspace settings/);
    expect((await bad(sysPython, "workspace", true)).ok).toBe(true);
  }, T);

  it("looks again behind the py launcher when the Python it named changed, is gone or could not be used", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-pylauncher-"));
    try {
      const [old, fresh] = [join(dir, "python312.exe"), join(dir, "python313.exe")];
      for (const f of [join(dir, "py.exe"), old]) writeFileSync(f, "1");
      const answer = (executable: string, version: [number, number, number]) => ({ version, executable, venv: false, implementation: "cpython" });
      let now: ReturnType<typeof answer> | string = "the interpreter could not be started";
      let asked = 0;
      const resolver = new InterpreterResolver(() => (asked++, Promise.resolve(now)));
      const version = async (): Promise<string | undefined> => {
        const r = await resolver.resolve({ env: { PATH: dir }, roots: [], platform: "win32" });
        return r.ok ? r.interpreter.version : undefined;
      };
      expect(await version()).toBeUndefined(); // no Python is installed yet
      now = answer(old, [3, 15, 0]);
      expect(await version()).toBeUndefined(); // one that is not supported
      now = answer(old, [3, 12, 1]);
      expect([await version(), await version(), asked]).toEqual(["3.12.1", "3.12.1", 3]); // a usable one is remembered
      writeFileSync(old, "upgraded");
      now = answer(old, [3, 12, 9]);
      expect(await version()).toBe("3.12.9");
      rmSync(old);
      writeFileSync(fresh, "1");
      now = answer(fresh, [3, 13, 0]);
      expect([await version(), await version(), asked]).toEqual(["3.13.0", "3.13.0", 5]);
      resolver.forget();
      expect([await version(), asked]).toEqual(["3.13.0", 6]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports unavailable without a path and retryable when nothing is found", async () => {
    const empty = mkdtempSync(join(tmpdir(), "cm-pyempty-"));
    try {
      const backend = createPythonBackend({ runnerPath: RUNNER, env: { PATH: "" }, workspaceRoots: () => [empty] });
      const status = await backend.probe(AB);
      expect(status).toMatchObject({ runtime: "python", state: "unavailable", retryable: true });
      expect(status.reason).toMatch(/no usable Python 3\.9-3\.14/);
      expect(status.reason).not.toContain(empty);
      await expect(backend.start({ runtime: "python", cwd: empty, dir: empty, env: {}, nonce: "n".repeat(32), maxFrameBytes: 65536 }, AB)).rejects.toMatchObject({ code: "UnsupportedCapability" });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("installs into the project environment only on an explicit --env project, offline", async () => {
    const wheels = join(root, "wheels");
    mkdirSync(wheels, { recursive: true });
    writeWheel(wheels, "cmprojpkg", "1.0.0", "VALUE = 'project'\n");
    const sb = sandbox({ env: sysEnv(), workspaceRoots: () => [root], trustWorkspace: () => true });
    try {
      const k = await sb.start({ cwd: root });
      const folder = wheels.replace(/\\/g, "/");
      const r = await run(k, `%pip --env project install --no-index --find-links "${folder}" cmprojpkg`, { cwd: root });
      expect(r.result.state).toBe("completed");
      expect(existsSync(join(root, ".venv", win ? "Lib" : "lib"))).toBe(true);
      expect(execFileSync(venvPython, ["-c", "import cmprojpkg;print(cmprojpkg.VALUE)"], { encoding: "utf8" }).trim()).toBe("project");
      expect(existsSync(join(sb.dir, "site", "cmprojpkg"))).toBe(false);
      const gone = await run(k, "%pip --env project uninstall -y cmprojpkg", { cwd: root });
      expect(gone.result.state).toBe("completed");
      expect(() => execFileSync(venvPython, ["-c", "import cmprojpkg"], { stdio: "ignore" })).toThrow();
      // With project installs disabled by policy the same request is refused.
      const locked = sandbox({ env: sysEnv(), workspaceRoots: () => [root], trustWorkspace: () => true, allowProjectPip: false });
      try {
        const k2 = await locked.start({ cwd: root });
        expect((await run(k2, "%pip --env project list", { cwd: root })).result.error?.message).toMatch(/not allowed by policy/);
      } finally {
        await locked.cleanup();
      }
    } finally {
      await sb.cleanup();
    }
  }, T);
});
