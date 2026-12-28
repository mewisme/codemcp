// The managed package environment of a Bun kernel: `<kernel dir>/pkg` with its own package.json, lockfile and node_modules. The
// workspace's own package.json, lockfile and node_modules are never read or written by an install.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { terminateTree, trackRoot } from "../../proctree.js";

export type InstallErrorCode = "invalid" | "denied" | "offline" | "timeout" | "cancelled" | "failed";

export class InstallError extends Error {
  constructor(
    readonly code: InstallErrorCode,
    message: string,
    /** Whether repeating the install later may work (offline, timeout). */
    readonly retryable = false,
  ) {
    super(message);
    this.name = "InstallError";
  }
}

export interface InstalledPackage {
  name: string;
  version: string;
}

export interface InstallOutcome {
  installed: InstalledPackage[];
  /** Packages that were already installed: a running worker may have loaded the old copy, so it cannot be trusted to see the new one. */
  updated: string[];
}

export interface InstallRun {
  bunPath: string;
  pkgDir: string;
  /** The kernel's private directory: cache and temp files stay inside it. */
  kernelDir: string;
  env: Record<string, string>;
  specs: string[];
  /** Allow dependency lifecycle scripts (`--trust`). Off by default and only with an explicit policy decision. */
  scripts: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  /** One line of the installer's output. */
  onLine(line: string): void;
}

const MAX_SPECS = 32;
const MAX_SPEC_LENGTH = 512;

/** Rejects anything that could be read as an option or that is not a plain one-line package specifier. */
export function validateSpecs(specs: readonly string[]): void {
  if (specs.length === 0 || specs.length > MAX_SPECS) throw new InstallError("invalid", `install between 1 and ${MAX_SPECS} packages at a time`);
  for (const s of specs) {
    if (typeof s !== "string" || s.length === 0 || s.length > MAX_SPEC_LENGTH) throw new InstallError("invalid", "a package specifier is empty or too long");
    // The installer is started without a shell, so only option injection and line breaks matter.
    // eslint-disable-next-line no-control-regex
    if (s.startsWith("-") || /[\u0000-\u001f\u007f]/.test(s)) throw new InstallError("invalid", "a package specifier starts with a dash or contains control characters");
  }
}

/** The package name in `name`, `name@range`, `@scope/name@range`; undefined for paths, tarballs and URLs whose name is only known after install. */
export function nameOfSpec(spec: string): string | undefined {
  const m = /^(@[a-z0-9][\w.~-]*\/[a-z0-9][\w.~-]*|[a-z0-9][\w.~-]*)(?:@.*)?$/i.exec(spec);
  if (!m || /^(file|link|git|github|http|https|npm|workspace):/i.test(spec)) return undefined;
  return m[1];
}

interface PackageJson {
  name?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  trustedDependencies?: string[];
  [key: string]: unknown;
}

async function readPackageJson(dir: string): Promise<PackageJson> {
  try {
    const v: unknown = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    return typeof v === "object" && v !== null ? (v as PackageJson) : {};
  } catch {
    return {};
  }
}

/** Creates the managed directory with a minimal manifest when it is not there yet. */
export async function ensureEnvironment(pkgDir: string): Promise<void> {
  await mkdir(pkgDir, { recursive: true, mode: 0o700 });
  try {
    await readFile(join(pkgDir, "package.json"), "utf8");
  } catch {
    await writeFile(join(pkgDir, "package.json"), `${JSON.stringify({ name: "codemcp-eval-environment", private: true }, null, 2)}\n`, { mode: 0o600 });
  }
}

/** name → version of every package the managed directory lists as a dependency and has on disk. */
async function installedVersions(pkgDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const deps = Object.keys((await readPackageJson(pkgDir)).dependencies ?? {});
  for (const name of deps) {
    try {
      const v: unknown = JSON.parse(await readFile(join(pkgDir, "node_modules", ...name.split("/"), "package.json"), "utf8"));
      if (typeof v === "object" && v !== null && typeof (v as { version?: unknown }).version === "string") out.set(name, (v as { version: string }).version);
    } catch {
      /* listed but not on disk */
    }
  }
  return out;
}

const OFFLINE = /ConnectionRefused|ConnectionClosed|FailedToOpenSocket|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|Unable to connect|getaddrinfo|offline|failed to resolve|SSL|certificate|HTTPError|GET .*(?:\b5\d\d\b)/i;

/**
 * Runs `bun add` in the managed directory. Lifecycle scripts stay off (`--ignore-scripts`) unless `scripts` is set, in which case the
 * requested packages are trusted for this install only (`--trust`). Bounded by a timeout and the abort signal; both kill the install
 * and everything it started.
 */
export async function installPackages(run: InstallRun): Promise<InstallOutcome> {
  validateSpecs(run.specs);
  if (run.signal.aborted) throw new InstallError("cancelled", "the install was cancelled before it started");
  await ensureEnvironment(run.pkgDir);
  const wanted = run.specs.map(nameOfSpec).filter((n): n is string => n !== undefined);
  // What is installed before: a worker may already have loaded any of these, so a change to one of them is an update.
  const versionsBefore = await installedVersions(run.pkgDir);
  const args = ["add", "--no-progress", "--no-env-file", "--cache-dir", join(run.kernelDir, "cache"), ...(run.scripts ? ["--trust"] : ["--ignore-scripts"]), ...run.specs];
  await mkdir(join(run.kernelDir, "tmp"), { recursive: true, mode: 0o700 });

  const spawnedAt = Date.now();
  const child = spawn(run.bunPath, args, {
    cwd: run.pkgDir,
    env: run.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const root = trackRoot(child, spawnedAt);
  let output = "";
  const pump = (stream: NodeJS.ReadableStream): void => {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    const flush = (final: boolean): void => {
      const lines = pending.split(/\r?\n/);
      pending = final ? "" : (lines.pop() ?? "");
      for (const l of lines) {
        if (l.trim().length === 0) continue;
        if (output.length < 16384) output += `${l}\n`;
        run.onLine(l.slice(0, 500));
      }
    };
    stream.on("data", (d: Buffer) => {
      pending += decoder.write(d);
      flush(false);
    });
    stream.on("end", () => {
      pending += decoder.end();
      flush(true);
    });
  };
  if (child.stdout) pump(child.stdout);
  if (child.stderr) pump(child.stderr);

  let ended: "timeout" | "cancelled" | undefined;
  const kill = (why: "timeout" | "cancelled"): void => {
    if (ended) return;
    ended = why;
    if (root !== undefined) void terminateTree(root);
  };
  const timer = setTimeout(() => kill("timeout"), run.timeoutMs);
  const onAbort = (): void => kill("cancelled");
  run.signal.addEventListener("abort", onAbort, { once: true });
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (c) => resolve(c));
  });
  clearTimeout(timer);
  run.signal.removeEventListener("abort", onAbort);

  if (ended === "timeout") throw new InstallError("timeout", `the install did not finish within ${Math.round(run.timeoutMs / 1000)} seconds (is the registry reachable?)`, true);
  if (ended === "cancelled") throw new InstallError("cancelled", "the install was cancelled");
  if (code !== 0) {
    const detail = output.split("\n").filter((l) => /error|fail|not found|404|refused|unable/i.test(l)).slice(0, 3).join(" | ");
    if (OFFLINE.test(output)) throw new InstallError("offline", `the package registry could not be reached${detail ? `: ${detail}` : ""}`, true);
    throw new InstallError("failed", `bun add failed (exit ${code ?? "none"})${detail ? `: ${detail}` : ""}`);
  }

  const versionsAfter = await installedVersions(run.pkgDir);
  const installed: InstalledPackage[] = [];
  const updated: string[] = [];
  for (const [name, version] of versionsAfter) {
    const was = versionsBefore.get(name);
    if (was !== undefined && was === version && !wanted.includes(name)) continue;
    installed.push({ name, version });
    if (was !== undefined) updated.push(name);
  }
  return { installed, updated };
}
