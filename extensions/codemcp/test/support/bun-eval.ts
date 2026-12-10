// Shared rig of the Bun Eval tests: the machine's real Bun, an environment without node, temp kernel dirs and a recording event sink.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBunBackend, type BunBackendDeps } from "../../src/workspace/eval/bun/index.js";
import type { EvalCell, EvalCellResult, EvalDisplay, EvalLanguage, KernelEvents, KernelHandle, KernelSpec } from "../../src/workspace/eval/types.js";

function findBun(): string | undefined {
  const fromEnv = process.env["CODEMCP_TEST_BUN"];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const home = join(homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
  if (existsSync(home)) return home;
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", ["bun"], { encoding: "utf8" }).split(/\r?\n/)[0]?.trim();
    return out && existsSync(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

export const BUN_PATH = findBun();
// CI provisions Bun for these tests and sets this: a missing binary then fails loudly instead of skipping every real-kernel test.
if (process.env["CODEMCP_REQUIRE_RUNTIMES"] === "1" && BUN_PATH === undefined) throw new Error("CODEMCP_REQUIRE_RUNTIMES=1 but no Bun was found (set CODEMCP_TEST_BUN or put bun on PATH)");
export const WORKER_PATH = fileURLToPath(new URL("../../src/workspace/eval/bun/worker.ts", import.meta.url));

/** A PATH that has the system directories but no node (the Bun backend must not need it). */
export function pathWithoutNode(): string {
  const keep = process.platform === "win32" ? [join(process.env["SystemRoot"] ?? "C:\\Windows", "System32"), process.env["SystemRoot"] ?? "C:\\Windows"] : ["/usr/bin", "/bin"];
  return keep.join(delimiter);
}

export function hasNodeOn(pathValue: string): boolean {
  const names = process.platform === "win32" ? ["node.exe", "node.cmd", "node"] : ["node"];
  return pathValue.split(delimiter).some((d) => names.some((n) => existsSync(join(d, n))));
}

export function kernelEnv(): Record<string, string> {
  const e: Record<string, string> = { PATH: pathWithoutNode() };
  for (const k of ["SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "WINDIR"]) {
    const v = process.env[k];
    if (v !== undefined) e[k] = v;
  }
  return e;
}

export interface Captured {
  stdout: string;
  stderr: string;
  displays: EvalDisplay[];
  status: { op: string; message?: string; data?: unknown }[];
}

export interface Rig {
  root: string;
  workspace: string;
  dir: string;
  backendDeps: BunBackendDeps;
  start(overrides?: Partial<KernelSpec>): Promise<KernelHandle>;
  run(k: KernelHandle, code: string, language?: EvalLanguage, o?: { timeoutMs?: number; signal?: AbortSignal; cwd?: string }): Promise<{ result: EvalCellResult; out: Captured }>;
  cleanup(): Promise<void>;
}

let counter = 0;

export function makeRig(extra: Partial<BunBackendDeps> = {}): Rig {
  if (!BUN_PATH) throw new Error("no local Bun to test with");
  const root = mkdtempSync(join(tmpdir(), "cm-bun-"));
  const workspace = join(root, "workspace");
  const dir = join(root, "kernel");
  mkdirSync(workspace);
  mkdirSync(dir);
  const backendDeps: BunBackendDeps = { resolveBun: () => Promise.resolve({ ok: true, path: BUN_PATH, version: "test" }), workerPath: WORKER_PATH, graceMs: 800, ...extra };
  const kernels: KernelHandle[] = [];
  const rig: Rig = {
    root,
    workspace,
    dir,
    backendDeps,
    async start(overrides = {}) {
      const kdir = overrides.dir ?? join(dir, `k${++counter}`);
      mkdirSync(kdir, { recursive: true });
      const spec: KernelSpec = { runtime: "bun", cwd: workspace, dir: kdir, env: kernelEnv(), nonce: `nonce-${"x".repeat(20)}-${counter}-${Math.random().toString(36).slice(2)}`, maxFrameBytes: 1024 * 1024, ...overrides };
      const k = await createBunBackend(backendDeps).start(spec, new AbortController().signal);
      kernels.push(k);
      return k;
    },
    async run(k, code, language = "js", o = {}) {
      const out: Captured = { stdout: "", stderr: "", displays: [], status: [] };
      const events: KernelEvents = {
        stdout: (t) => void (out.stdout += t),
        stderr: (t) => void (out.stderr += t),
        display: (d) => void out.displays.push(d),
        status: (s) => void out.status.push(s),
      };
      const cell: EvalCell = { cellId: `cell-${++counter}`, language, code, cwd: o.cwd ?? workspace, timeoutMs: o.timeoutMs ?? 20000 };
      const result = await k.execute(cell, events, o.signal ?? new AbortController().signal);
      return { result, out };
    },
    async cleanup() {
      await Promise.all(kernels.map((k) => k.dispose()));
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* a killed process may still hold a file for a moment */
      }
    },
  };
  return rig;
}
