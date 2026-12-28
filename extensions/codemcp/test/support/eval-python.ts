// Drives the real CPython backend for tests: no mocks, a real interpreter and the real runner.py.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPythonBackend, type PythonBackend, type PythonBackendDeps } from "../../src/workspace/eval/python/index.js";
import type { EvalCellResult, EvalDisplay, KernelHandle } from "../../src/workspace/eval/types.js";

export const RUNNER = fileURLToPath(new URL("../../src/workspace/eval/python/runner.py", import.meta.url));

export const hostEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "LANG"];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k] as string;
  return { ...env, ...extra };
};

export interface Sandbox {
  root: string;
  dir: string;
  backend: PythonBackend;
  kernels: KernelHandle[];
  start(over?: { env?: Record<string, string>; cwd?: string; maxFrameBytes?: number }): Promise<KernelHandle>;
  cleanup(): Promise<void>;
}

/** A temp workspace root and a backend rooted at it. */
export function sandbox(deps: Partial<PythonBackendDeps> = {}): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-py-")));
  const dir = join(root, ".kernel");
  mkdirSync(dir);
  const backend = createPythonBackend({ runnerPath: RUNNER, workspaceRoots: () => [root], interruptGraceMs: 1500, ...deps });
  const kernels: KernelHandle[] = [];
  return {
    root,
    dir,
    backend,
    kernels,
    async start(over = {}) {
      const k = await backend.start({ runtime: "python", cwd: over.cwd ?? root, dir, env: hostEnv(over.env), nonce: randomBytes(24).toString("hex"), maxFrameBytes: over.maxFrameBytes ?? 1024 * 1024 }, new AbortController().signal);
      kernels.push(k);
      return k;
    },
    async cleanup() {
      await Promise.all(kernels.map((k) => k.dispose().catch(() => undefined)));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export interface Run {
  result: EvalCellResult;
  stdout: string;
  stderr: string;
  displays: EvalDisplay[];
  statuses: Array<{ op: string; message?: string; data?: unknown }>;
}

let counter = 0;

/** Runs one cell and collects everything it reported. */
export async function run(k: KernelHandle, code: string, opts: { cwd: string; timeoutMs?: number; title?: string; signal?: AbortSignal }): Promise<Run> {
  const out: Run = { result: undefined as unknown as EvalCellResult, stdout: "", stderr: "", displays: [], statuses: [] };
  out.result = await k.execute(
    { cellId: `c${(counter += 1)}`, language: "py", code, cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 30000, ...(opts.title !== undefined ? { title: opts.title } : {}) },
    { stdout: (t) => (out.stdout += t), stderr: (t) => (out.stderr += t), display: (d) => out.displays.push(d), status: (s) => out.statuses.push(s) },
    opts.signal ?? new AbortController().signal,
  );
  return out;
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const until = async (cond: () => boolean, ms = 10000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
};

/** A minimal pure-Python wheel built by hand, so `%pip` can be tested against a local `--find-links` folder without any network. */
export function writeWheel(folder: string, name: string, version: string, body: string): string {
  const files: Array<[string, string]> = [
    [`${name}/__init__.py`, body],
    [`${name}-${version}.dist-info/METADATA`, `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`],
    [`${name}-${version}.dist-info/WHEEL`, "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n"],
  ];
  const record = [...files.map(([p]) => `${p},,`), `${name}-${version}.dist-info/RECORD,,`].join("\n") + "\n";
  files.push([`${name}-${version}.dist-info/RECORD`, record]);
  const file = join(folder, `${name}-${version}-py3-none-any.whl`);
  writeFileSync(file, zipStore(files));
  return file;
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function zipStore(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(n.length, 26);
    parts.push(h, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += h.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
