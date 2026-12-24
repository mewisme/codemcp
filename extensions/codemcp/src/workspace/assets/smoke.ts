import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AssetError } from "./errors.js";
import type { SmokeTestId } from "./types.js";

export interface SmokeContext {
  /** Absolute path of the staged executable. */
  executable: string;
  /** Version the release claims (from its validated tag). */
  version: string;
  signal: AbortSignal;
}

/** A trusted, bundled health check. It either resolves or throws `smoke_failed`. */
export type SmokeTest = (c: SmokeContext) => Promise<void>;

const fail = (why: string, cause?: unknown): AssetError => new AssetError("smoke_failed", `the installed program failed its health check: ${why}`, cause === undefined ? {} : { cause });

/** A minimal environment: no PATH-found tools, no user config, a throwaway home. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, NO_COLOR: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", DO_NOT_TRACK: "1" };
  for (const k of ["SystemRoot", "SYSTEMROOT", "windir", "PATHEXT", "LANG", "LC_ALL"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/**
 * Ends the program and everything it started. On Windows `kill()` ends one process only, and a survivor whose files are then removed
 * stays behind with an error dialog. Synchronous, so it is done before the caller removes the files or the extension host exits.
 */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined && child.exitCode === null) {
    try {
      execFileSync(path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
      return;
    } catch {
      // It ended in between, or taskkill is unavailable: end what can be ended.
    }
  }
  child.kill();
}

function run(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AssetError("cancelled", "the operation was cancelled"));
    let late = false;
    const child = execFile(exe, args, { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) return reject(new AssetError("cancelled", "the operation was cancelled"));
      if (late) return reject(fail("it did not finish in time", err));
      if (err) return reject(fail("it exited with an error", err));
      resolve(stdout);
    });
    const onAbort = (): void => killTree(child);
    const timer = setTimeout(() => { late = true; killTree(child); }, 30_000);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** `bun --version` must equal the release version; a JavaScript and a TypeScript program must run. */
export const bunSmoke: SmokeTest = async ({ executable, version, signal }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codemcp-smoke-"));
  try {
    const env = cleanEnv(dir);
    const v = (await run(executable, ["--version"], dir, env, signal)).trim();
    if (v !== version) throw fail("it reports a different version than the release");
    const js = path.join(dir, "smoke.js");
    await writeFile(js, 'const r = await Promise.resolve(40 + 2);\nconsole.log("js:" + r);\n');
    if ((await run(executable, [js], dir, env, signal)).trim() !== "js:42") throw fail("it did not run a JavaScript program correctly");
    const ts = path.join(dir, "smoke.ts");
    await writeFile(ts, 'interface P { n: number }\nconst p: P = { n: 6 };\nconsole.log("ts:" + (p.n * 7));\n');
    if ((await run(executable, [ts], dir, env, signal)).trim() !== "ts:42") throw fail("it did not run a TypeScript program correctly");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** Whether a `--version` answer names exactly this release version as one of its words (`...beta.3` is not `...beta.30`). */
export const namesVersion = (output: string, version: string): boolean => output.trim().split(/\s+/).includes(version);

/**
 * `camoufox --version` must name the release version (it prints `Camoucat Camoucat 159.0-beta.48`). That proves the program starts,
 * loads its libraries and is the build the release claims; a full launch is the browser runtime's own job.
 *
 * On Windows the program is a Firefox launcher: without `--wait-for-browser` it can exit before the real process has answered, which
 * leaves no output and a process running from files that the failed install then removes ("Couldn't load XPCOM").
 */
export const camoufoxSmoke: SmokeTest = async ({ executable, version, signal }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codemcp-smoke-"));
  try {
    const args = process.platform === "win32" ? ["--version", "--wait-for-browser"] : ["--version"];
    if (!namesVersion(await run(executable, args, dir, cleanEnv(dir), signal), version)) throw fail("it reports a different version than the release");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** The interpreter must be exactly the release's version and load the native modules a kernel and pip rely on. */
export const pythonSmoke: SmokeTest = async ({ executable, version, signal }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codemcp-smoke-"));
  try {
    const probe = 'import sys,ssl,sqlite3,ctypes,zlib,venv;print("%d.%d.%d" % sys.version_info[:3])';
    if ((await run(executable, ["-I", "-B", "-c", probe], dir, cleanEnv(dir), signal)).trim() !== version) throw fail("it reports a different version than the release");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

export const SMOKE_TESTS: Readonly<Record<string, SmokeTest>> = { bun: bunSmoke, camoufox: camoufoxSmoke, python: pythonSmoke };

export function smokeTestFor(id: SmokeTestId, tests: Readonly<Record<string, SmokeTest>>): SmokeTest {
  const t = tests[id];
  if (!t) throw new AssetError("smoke_failed", "the asset names a health check that does not exist");
  return t;
}
