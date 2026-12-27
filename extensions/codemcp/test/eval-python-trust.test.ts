// Workspace trust and Python: before it is granted, no program that lies in a workspace folder is started, by the resolver,
// by a kernel or by activation. Starting a program is replaced by a recorder that answers like CPython 3.12.
import type * as childProcess from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "vscode";
import { createWorkspaceRuntime } from "../src/workspace/activate.js";
import type * as assets from "../src/workspace/assets/index.js";
import { createPythonBackend } from "../src/workspace/eval/python/index.js";
import { InterpreterResolver } from "../src/workspace/eval/python/resolver.js";
import { Uri, state } from "./support/fake-vscode.js";

const seen = vi.hoisted(() => ({ started: [] as { exe: string; cwd: string | undefined }[], ensured: [] as string[] }));

// Hoisted factories cannot use a static import.
vi.mock("vscode", async () => (await import("./support/fake-vscode.js")).vscode);
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  execFile: (exe: string, _args: string[], opts: { cwd?: string }, done: (e: Error | null, out: string) => void) => {
    seen.started.push({ exe, cwd: opts.cwd });
    queueMicrotask(() => done(null, JSON.stringify([[3, 12, 1], exe, true, "cpython"])));
  },
}));
vi.mock("../src/workspace/assets/index.js", async (original) => ({
  ...(await original<typeof assets>()),
  createAssetManager: () =>
    ({ configure: () => undefined, cancel: () => undefined, dispose: () => undefined, ensure: (id: string) => { seen.ensured.push(id); return Promise.reject(new Error("offline")); } }) as unknown as assets.AssetManager,
}));

const win = process.platform === "win32";
let base: string;
let one: string;
let two: string;
let bin: string;

const program = (path: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  chmodSync(path, 0o755);
  return path;
};
const venv = (root: string, name: string): string => {
  const exe = program(join(root, name, win ? "Scripts" : "bin", win ? "python.exe" : "python"));
  writeFileSync(join(root, name, "pyvenv.cfg"), "home = x\n");
  return exe;
};
const started = (): string[] => seen.started.map((s) => s.exe);

beforeEach(() => {
  state.reset();
  seen.started = [];
  seen.ensured = [];
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-trust-")));
  [one, two, bin] = ["one", "two", "bin"].map((n) => join(base, n)) as [string, string, string];
  for (const d of [one, two, bin]) mkdirSync(d);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("the interpreter resolver in an untrusted workspace", () => {
  for (const name of [".venv", "venv"]) {
    it(`skips ${name} for the system interpreter, and prefers it once trusted`, async () => {
      const project = venv(one, name);
      const system = program(join(bin, win ? "python.exe" : "python"));
      const at = { env: { PATH: bin }, roots: [one], cwd: one };
      const resolver = new InterpreterResolver();
      for (const trustWorkspace of [false, undefined]) expect(await resolver.resolve({ ...at, trustWorkspace })).toMatchObject({ ok: true, interpreter: { source: "system", executable: system } });
      expect(started()).toEqual([system]);
      expect(await resolver.resolve({ ...at, trustWorkspace: true })).toMatchObject({ ok: true, interpreter: { source: "project", executable: project } });
    });
  }

  it("starts nothing from any folder of a multi-root workspace, whatever points at it", async () => {
    const mine = venv(two, ".venv");
    venv(two, "..env");
    symlinkSync(dirname(mine), join(base, "link"), "junction");
    const resolver = new InterpreterResolver();
    const cases: NodeJS.ProcessEnv[] = [{ PATH: "" }, { PATH: "", VIRTUAL_ENV: join(two, ".venv") }, { PATH: "", VIRTUAL_ENV: join(two, "..env") }, { PATH: dirname(mine) }, { PATH: join(base, "link") }];
    for (const env of cases) {
      for (const cwd of [undefined, one, two]) {
        const r = await resolver.resolve({ env, roots: [one, two], cwd, trustWorkspace: false });
        expect(r).toMatchObject({ ok: false, retryable: true });
        expect(!r.ok && r.reason).toMatch(/not trusted/);
      }
    }
    for (const path of [mine, join(base, "link", win ? "python.exe" : "python")]) {
      expect(await resolver.resolve({ env: {}, roots: [one, two], configured: { path, scope: "user" }, trustWorkspace: false })).toMatchObject({ ok: false });
    }
    expect(started()).toEqual([]);
    expect(await resolver.resolve({ env: { PATH: "" }, roots: [one, two], cwd: two, trustWorkspace: true })).toMatchObject({ ok: true, interpreter: { source: "project" } });
  });

  it("starts no kernel and no check on it either", async () => {
    venv(one, ".venv");
    const signal = new AbortController().signal;
    const backend = createPythonBackend({ runnerPath: join(base, "runner.py"), env: { PATH: "" }, workspaceRoots: () => [one], trustWorkspace: () => false });
    expect(await backend.probe(signal)).toMatchObject({ state: "unavailable" });
    await expect(backend.start({ runtime: "python", cwd: one, dir: one, env: {}, nonce: "n".repeat(32), maxFrameBytes: 65536 }, signal)).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(started()).toEqual([]);
  });

  it("asks an interpreter from its own folder, not from the one this host was started in", async () => {
    program(join(bin, win ? "python.exe" : "python"));
    await new InterpreterResolver().resolve({ env: { PATH: bin }, roots: [one] });
    expect(seen.started.map((s) => s.cwd)).toEqual([bin]);
  });
});

describe("activation", () => {
  const activate = (): { dispose(): void } => {
    const uri = Uri.parse(pathToFileURL(join(base, "private")).toString());
    const subscriptions: { dispose(): void }[] = [];
    createWorkspaceRuntime({ extensionUri: uri, globalStorageUri: uri, subscriptions } as unknown as ExtensionContext);
    return { dispose: () => { for (const s of subscriptions) s.dispose(); } };
  };

  it("looks for a Python outside an untrusted project, and at the project once trust is granted", async () => {
    for (const k of ["VIRTUAL_ENV", "CONDA_PREFIX"]) vi.stubEnv(k, undefined);
    vi.stubEnv("PATH", bin);
    const project = venv(one, ".venv");
    venv(two, "venv");
    state.isTrusted = false;
    state.folders = [one, two].map((p, index) => ({ name: `f${index}`, uri: Uri.parse(pathToFileURL(p).toString()), index }));
    const runtime = activate();
    try {
      await vi.waitFor(() => expect(seen.ensured).toEqual(["python"]));
      expect(started()).toEqual([]);
      state.grantTrust();
      await vi.waitFor(() => expect(started()).toEqual([expect.stringMatching(/python(\.exe)?$/)]));
      expect(started()[0]!.toLowerCase()).toBe(project.toLowerCase());
      // the project's own interpreter works, so nothing more is downloaded
      await setImmediate();
      expect(seen.ensured).toEqual(["python"]);
    } finally {
      runtime.dispose();
    }
  });
});
