// Finds the CPython interpreter a kernel runs on. It never downloads or installs anything (the fallback of `managed.ts` does) and never goes through a shell:
// candidates are absolute executables, asked for their version with a bounded `-c` probe, and cached by file identity.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";

/** Supported CPython versions (inclusive). */
export const MIN_PYTHON: readonly [number, number] = [3, 9];
export const MAX_PYTHON: readonly [number, number] = [3, 14];

export type InterpreterSource = "configured" | "active-env" | "project" | "system" | "managed";

export interface ConfiguredInterpreter {
  path: string;
  /** Where the setting came from. A workspace-scoped path is only honoured when the workspace is trusted for it. */
  scope: "user" | "workspace";
}

export interface Interpreter {
  /** The real interpreter executable (`sys.executable`). */
  executable: string;
  version: string;
  source: InterpreterSource;
  /** True inside a virtual environment (venv, virtualenv or Conda env that is not the base installation). */
  venv: boolean;
}

export type Resolution = { ok: true; interpreter: Interpreter } | { ok: false; reason: string; retryable: boolean };

export interface ResolveOptions {
  configured?: ConfiguredInterpreter | undefined;
  /** The environment of the extension host (looked at for VIRTUAL_ENV / CONDA_PREFIX / PATH). */
  env: NodeJS.ProcessEnv;
  /** Workspace roots; `.venv` / `venv` are looked up in the root that contains `cwd`. */
  roots: readonly string[];
  cwd?: string | undefined;
  /** The workspace is trusted. Without it no interpreter that lies in a workspace folder is started, however it was found. */
  trustWorkspace?: boolean | undefined;
  platform?: NodeJS.Platform | undefined;
}

interface Candidate {
  exe: string;
  args: string[];
  source: InterpreterSource;
}

const PROBE = "import sys,json;print(json.dumps([list(sys.version_info[:3]),sys.executable,sys.prefix!=getattr(sys,'base_prefix',sys.prefix),sys.implementation.name]))";
const PROBE_TIMEOUT_MS = 8000;

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True when `path`, as named or where it really lies, is inside one of the workspace folders. */
function inWorkspace(roots: readonly string[], path: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return roots.some((r) => inside(r, path) || inside(real(r), real(path)));
}

/** First executable named `name` on `PATH` (Windows: `name.exe` only, never a `.cmd`/`.bat` shim that would need a shell). */
export function which(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const pathVar = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of pathVar.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const file = join(dir, platform === "win32" ? `${name}.exe` : name);
    try {
      if (!statSync(file).isFile()) continue;
      if (platform !== "win32") accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* next */
    }
  }
  return undefined;
}

const interpreterIn = (prefix: string, platform: NodeJS.Platform): string => (platform === "win32" ? join(prefix, "Scripts", "python.exe") : join(prefix, "bin", "python"));

function validateExecutable(path: string, platform: NodeJS.Platform): string | undefined {
  if (!isAbsolute(path)) return "the configured path is not absolute";
  let st;
  try {
    st = statSync(path);
  } catch {
    return "the configured file does not exist";
  }
  if (!st.isFile()) return "the configured path is not a file";
  if (platform !== "win32") {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return "the configured file is not executable";
    }
  }
  return undefined;
}

/** Candidates in order of preference. The first usable one wins. In an untrusted workspace none of them lies in a workspace folder. */
export function candidates(o: ResolveOptions): Candidate[] {
  const platform = o.platform ?? process.platform;
  const out: Candidate[] = [];
  const venv = o.env["VIRTUAL_ENV"];
  if (venv && isAbsolute(venv)) out.push({ exe: interpreterIn(venv, platform), args: [], source: "active-env" });
  const conda = o.env["CONDA_PREFIX"];
  if (conda && isAbsolute(conda)) out.push({ exe: platform === "win32" ? join(conda, "python.exe") : join(conda, "bin", "python"), args: [], source: "active-env" });
  const root = (o.cwd !== undefined ? o.roots.find((r) => inside(r, o.cwd as string)) : undefined) ?? o.roots[0];
  if (root !== undefined) {
    for (const d of [".venv", "venv"]) {
      if (existsSync(join(root, d, "pyvenv.cfg"))) out.push({ exe: interpreterIn(join(root, d), platform), args: [], source: "project" });
    }
  }
  for (const n of ["python3", "python"]) {
    const w = which(n, o.env, platform);
    // The Microsoft Store alias in WindowsApps is a stub that opens the Store; real interpreters are found by the launcher below.
    if (w !== undefined && !(platform === "win32" && /[\\/]microsoft[\\/]windowsapps[\\/]/i.test(w))) out.push({ exe: w, args: [], source: "system" });
  }
  if (platform === "win32") {
    const py = which("py", o.env, platform);
    if (py !== undefined) out.push({ exe: py, args: ["-3"], source: "system" });
  }
  return o.trustWorkspace === true ? out : out.filter((c) => !inWorkspace(o.roots, c.exe));
}

interface Probed {
  version: [number, number, number];
  executable: string;
  venv: boolean;
  implementation: string;
}

function probeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]) {
    const v = env[k];
    if (v !== undefined) keep[k] = v;
  }
  keep["PYTHONIOENCODING"] = "utf-8";
  return keep;
}

function runProbe(c: Candidate, env: NodeJS.ProcessEnv): Promise<Probed | string> {
  return new Promise((resolve) => {
    // `-c` imports from the working directory first: never the one this host was started in, which may be the project.
    execFile(c.exe, [...c.args, "-c", PROBE], { cwd: dirname(c.exe), env: probeEnv(env), timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return resolve((err as NodeJS.ErrnoException & { killed?: boolean }).killed ? "the interpreter did not answer in time" : "the interpreter could not be started");
      try {
        const [v, exe, venv, impl] = JSON.parse(stdout.trim()) as [number[], string, boolean, string];
        if (!Array.isArray(v) || v.length < 3 || typeof exe !== "string") throw new Error("shape");
        resolve({ version: [v[0] as number, v[1] as number, v[2] as number], executable: exe, venv: Boolean(venv), implementation: String(impl) });
      } catch {
        resolve("the interpreter gave an unexpected answer");
      }
    });
  });
}

export const versionSupported = (v: readonly number[]): boolean => {
  const [maj = 0, min = 0] = v;
  return (maj > MIN_PYTHON[0] || (maj === MIN_PYTHON[0] && min >= MIN_PYTHON[1])) && (maj < MAX_PYTHON[0] || (maj === MAX_PYTHON[0] && min <= MAX_PYTHON[1]));
};

export const SUPPORTED_RANGE = `${MIN_PYTHON.join(".")}-${MAX_PYTHON.join(".")}`;

/** Why an interpreter that answered cannot run kernels. */
function unsupported(p: Probed): string | undefined {
  if (p.implementation !== "cpython") return `only CPython is supported (this is ${p.implementation})`;
  if (!versionSupported(p.version)) return `Python ${p.version.join(".")} is outside the supported range ${SUPPORTED_RANGE}`;
  return undefined;
}

/** What tells one version of a file from another; undefined when the file is not there. */
function identity(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

interface CacheEntry {
  /** Identity of the candidate and of the executable it reported: a launcher or shim stays the same while the Python behind it changes. */
  candidate: string;
  reported: string | undefined;
  probed: Probed | string;
}

/** Resolves interpreters and remembers each candidate's probe for as long as the files it depends on stay the same. */
export class InterpreterResolver {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly ask: typeof runProbe = runProbe) {}

  /** Drops every remembered probe. */
  forget(): void {
    this.cache.clear();
  }

  /** Probes at most once per executable version. Failures that look transient (timeouts) are not cached. */
  private async probe(c: Candidate, env: NodeJS.ProcessEnv): Promise<Probed | string> {
    const candidate = identity(c.exe);
    if (candidate === undefined) return "the interpreter file does not exist";
    const key = `${c.exe}\0${c.args.join(" ")}`;
    const hit = this.cache.get(key);
    if (hit?.candidate === candidate && (typeof hit.probed === "string" || identity(hit.probed.executable) === hit.reported)) return hit.probed;
    const probed = await this.ask(c, env);
    // What a launcher cannot offer now it may offer once a Python is installed, which changes no file seen here.
    const lasting = c.args.length > 0 ? typeof probed !== "string" && unsupported(probed) === undefined : typeof probed !== "string" || !probed.includes("in time");
    if (lasting) this.cache.set(key, { candidate, reported: typeof probed === "string" ? undefined : identity(probed.executable), probed });
    else this.cache.delete(key);
    return probed;
  }

  async resolve(o: ResolveOptions): Promise<Resolution> {
    const platform = o.platform ?? process.platform;
    const accept = (c: Candidate, p: Probed): Resolution => ({ ok: true, interpreter: { executable: p.executable, version: p.version.join("."), source: c.source, venv: p.venv } });

    if (o.configured !== undefined) {
      const cfg = o.configured;
      if (cfg.scope === "workspace" && o.trustWorkspace !== true) return { ok: false, reason: "the interpreter path comes from workspace settings, which are not trusted for running programs", retryable: false };
      if (o.trustWorkspace !== true && inWorkspace(o.roots, cfg.path)) return { ok: false, reason: "the configured Python interpreter is not usable: it lies in the workspace, which is not trusted", retryable: false };
      const bad = validateExecutable(cfg.path, platform);
      if (bad !== undefined) return { ok: false, reason: `the configured Python interpreter is not usable: ${bad}`, retryable: false };
      const c: Candidate = { exe: realpathSync(cfg.path), args: [], source: "configured" };
      const p = await this.probe(c, o.env);
      if (typeof p === "string") return { ok: false, reason: `the configured Python interpreter is not usable: ${p}`, retryable: false };
      const why = unsupported(p);
      return why === undefined ? accept(c, p) : { ok: false, reason: `the configured Python interpreter is not usable: ${why}`, retryable: false };
    }

    const notes: string[] = [];
    for (const c of candidates(o)) {
      if (validateExecutable(c.exe, platform) !== undefined) continue;
      const p = await this.probe(c, o.env);
      if (typeof p === "string") {
        notes.push(p);
        continue;
      }
      const why = unsupported(p);
      if (why !== undefined) {
        notes.push(why);
        continue;
      }
      return accept(c, p);
    }
    const tried = notes.length > 0 ? ` (${[...new Set(notes)].join("; ")})` : "";
    const where = o.trustWorkspace === true ? "in the active environment, the project .venv, or on PATH" : "in the active environment or on PATH; the workspace is not trusted, so nothing in it was tried";
    return { ok: false, reason: `no usable Python ${SUPPORTED_RANGE} was found ${where}${tried}`, retryable: true };
  }
}
