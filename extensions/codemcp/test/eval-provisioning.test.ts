// A runtime that has to be downloaded first: the first cell gets as far as the download, and nobody who stops waiting cancels it. The
// asset manager is a labelled double with the real one's rule: an installation whose only caller aborts is cancelled.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AssetError } from "../src/workspace/assets/errors.js";
import type { AssetHandle, EnsureOptions } from "../src/workspace/assets/types.js";
import { bunResolverFromAssets, createBunBackend } from "../src/workspace/eval/bun/index.js";
import { EvalManager, type EvalOutput } from "../src/workspace/eval/manager.js";
import { createPythonBackend, InterpreterResolver, pythonResolverFromAssets, type PythonBackendDeps } from "../src/workspace/eval/python/index.js";
import { parseEvalArgs } from "../src/workspace/eval/sessions.js";
import type { EvalBackend, EvalRuntime } from "../src/workspace/eval/types.js";
import { BUN_PATH, WORKER_PATH } from "./support/bun-eval.js";
import { RUNNER } from "./support/eval-python.js";
import { envelope } from "./support/eval-real.js";

const T = 90_000;

class Assets {
  installed = false;
  cancelled = 0;
  leases = 0;
  finish: () => void = () => undefined;

  constructor(private readonly path: string) {}

  ensure(id: string, o: EnsureOptions = {}): Promise<AssetHandle> {
    if (o.channel === "installed" && !this.installed) return Promise.reject(new AssetError("not_installed", "not installed"));
    return new Promise((resolve, reject) => {
      const done = (): void => {
        this.installed = true;
        if (o.lease) this.leases++;
        resolve({ id, path: this.path, version: "3.12.0", ...(o.lease ? { lease: { release: () => Promise.resolve(void this.leases--) } } : {}) } as unknown as AssetHandle);
      };
      if (this.installed) return done();
      this.finish = done;
      o.signal?.addEventListener("abort", () => {
        this.cancelled++;
        reject(new AssetError("cancelled", "cancelled"));
      });
    });
  }

  status(): Promise<never> {
    return Promise.resolve({ state: this.installed ? "ready" : "missing", ...(this.installed ? { active: {} } : {}) } as never);
  }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function rig(backends: Partial<Record<EvalRuntime, EvalBackend>>): (language: "py" | "js", code: string) => Promise<EvalOutput> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-prov-")));
  const work = join(root, "work");
  mkdirSync(work);
  const m = new EvalManager({ backends, storageDir: join(root, "eval"), baseEnv: process.env });
  cleanups.push(async () => {
    await m.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return (language, code) => m.run({ env: envelope(), args: parseEvalArgs({ language, code }), cwd: work, rootUri: work, signal: new AbortController().signal, isCurrent: () => true, artifacts: undefined });
}

describe("the first cell of a runtime that is not installed yet", () => {
  it("downloads Python when the machine has none, and runs", async () => {
    const own = await new InterpreterResolver().resolve({ env: process.env, roots: [] });
    if (!own.ok) throw new Error(own.reason);
    const assets = new Assets(own.interpreter.executable);
    const managed = pythonResolverFromAssets(assets as never);
    const asked: boolean[] = [];
    const deps: PythonBackendDeps = {
      runnerPath: RUNNER,
      env: { PATH: "" },
      managed: (signal, download) => {
        asked.push(download);
        const r = managed(signal, download);
        if (download) setTimeout(() => assets.finish(), 50);
        return r;
      },
    };
    const run = rig({ python: createPythonBackend(deps) });
    const out = await run("py", "print('ran')");
    expect(out).toMatchObject({ state: "completed", stdout: "ran\n" });
    expect(asked).toEqual([false, true]);
  }, T);

  it.skipIf(!BUN_PATH)("runs on the Bun installation that an earlier start gave up waiting for", async () => {
    const assets = new Assets(BUN_PATH!);
    const resolveBun = bunResolverFromAssets(assets as never);
    const start = new AbortController();
    const first = resolveBun(start.signal, true);
    start.abort();
    expect(await first).toMatchObject({ ok: false, state: "provisioning", retryable: true, installable: true });
    expect(assets.cancelled, "the installation goes on").toBe(0);
    assets.finish();
    await new Promise((r) => setImmediate(r));
    expect(assets.leases, "nobody holds the lease of the abandoned start").toBe(0);
    const run = rig({ bun: createBunBackend({ resolveBun, workerPath: WORKER_PATH }) });
    expect(await run("js", "console.log('ran')")).toMatchObject({ state: "completed", stdout: "ran\n" });
  }, T);

  it("does not cancel the Python download of a start that ran out of time", async () => {
    const assets = new Assets("/x/python");
    const start = new AbortController();
    const waiting = pythonResolverFromAssets(assets as never)(start.signal, true);
    start.abort();
    expect(await waiting).toMatchObject({ ok: false, state: "provisioning", retryable: true });
    expect(assets.cancelled).toBe(0);
  });
});
