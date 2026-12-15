import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { splitRelative } from "./fsguard.js";
import { safeEnv } from "./redact.js";

/** Fixed option set for every Git invocation: no pager, no external diff/textconv programs, no prompts, no repo-config helpers. */
const BASE = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "core.hooksPath=", "-c", "diff.external=", "-c", "protocol.ext.allow=never"];

export type GitOp =
  | { op: "status" }
  | { op: "diff"; staged: boolean; paths: string[]; literal?: boolean }
  /** Names (NUL-separated) of the files a diff would show, no content. */
  | { op: "diffNames"; staged: boolean; paths: string[]; literal?: boolean }
  | { op: "log"; maxCount: number; path?: string | undefined };

/** Validated pathspecs; `literal` stops Git reading glob characters in a name, so a name never matches other files. */
function pathspecs(paths: string[], literal: boolean): string[] {
  return paths.map((p) => (literal ? ":(literal)" : "") + splitRelative(p).join("/"));
}

/** Builds argv for a read-only Git operation. Paths are validated workspace-relative segments placed after `--`. */
export function gitArgs(o: GitOp): string[] {
  switch (o.op) {
    case "status":
      return [...BASE, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"];
    case "diff": {
      return [...BASE, "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(o.staged ? ["--staged"] : []), "--", ...pathspecs(o.paths, o.literal === true)];
    }
    case "diffNames":
      return [...BASE, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", ...(o.staged ? ["--staged"] : []), "--", ...pathspecs(o.paths, o.literal === true)];
    case "log": {
      if (!Number.isInteger(o.maxCount) || o.maxCount < 1 || o.maxCount > 100) throw new ProtocolError("InvalidRequest", "maxCount out of range");
      const path = o.path === undefined ? [] : ["--", splitRelative(o.path).join("/")];
      return [...BASE, "log", `-n${o.maxCount}`, "--no-color", "--no-textconv", "--date=iso-strict", "--pretty=format:%H%x1f%an%x1f%ad%x1f%s", ...path];
    }
  }
}

/** Argument prefix for commands that may run the user's hooks: everything of BASE except the hooks override. */
export const HOOKED_BASE = BASE.filter((_, i) => !(BASE[i] === "-c" && BASE[i + 1]?.startsWith("core.hooksPath=")) && !(BASE[i]?.startsWith("core.hooksPath=") ?? false));

export interface GitRun {
  code: number;
  stdout: Buffer;
  /** First part of stderr, for messages. */
  stderr: string;
  /** Only ever true when the caller asked for `partial` output. */
  truncated: boolean;
}

export interface GitRunOptions {
  /** Added to the sanitized environment (for example GIT_INDEX_FILE). */
  env?: Record<string, string> | undefined;
  stdin?: string | Buffer | undefined;
  maxBytes?: number | undefined;
  timeoutMs?: number | undefined;
  /** The caller can use a cut output and reports it: output past `maxBytes` then yields `truncated: true`, otherwise it is a `PayloadTooLarge` failure. */
  partial?: boolean | undefined;
}

export interface GitResult {
  stdout: string;
  truncated: boolean;
}

let resolvedGit: string | undefined;

/**
 * Absolute path of git, found on the PATH entries that are absolute directories. Passing a bare name would let Windows
 * resolve it against the workspace (the child's cwd) first, so a git.exe planted in a project would run instead.
 */
export function resolveGit(pathVar: string | undefined = process.env["PATH"] ?? process.env["Path"], platform: string = process.platform): string | undefined {
  const names = platform === "win32" ? ["git.exe"] : ["git"];
  for (const dir of (pathVar ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    for (const n of names) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}

/**
 * The only filter driver commands that are run for `status` and `diff`: the exact command lines `git lfs install` writes.
 * Anything else, however similar (extra arguments, other whitespace, quoting, shell operators, an environment prefix, a
 * path, another program that merely starts with `git-lfs`), is a program the repository chose and is refused.
 */
const LFS_FILTER_COMMANDS: ReadonlySet<string> = new Set([
  "git-lfs filter-process",
  "git-lfs filter-process --skip",
  "git-lfs clean -- %f",
  "git-lfs clean %f",
  "git-lfs smudge -- %f",
  "git-lfs smudge %f",
  "git-lfs smudge --skip -- %f",
  "git-lfs smudge --skip %f",
]);

/** True when `value` (a filter driver command as configured) is exactly one of the known git-lfs command lines, or empty (nothing runs). */
export function isAllowedFilterCommand(value: string): boolean {
  return value === "" || LFS_FILTER_COMMANDS.has(value);
}

const FILTER_KEY = /^filter\.[^\0\n]+\.(clean|smudge|process)$/;

/**
 * Checks the output of `git config -z --get-regexp` (entries `key\nvalue\0`, a value is kept byte for byte, so a newline or
 * odd spacing inside it cannot pass as a second entry or be normalised into an allowed one). Returns true when every
 * filter driver is allowed; anything not parsed exactly is refused.
 */
export function filterDriversAllowed(zOutput: string): boolean {
  for (const entry of zOutput.split("\0")) {
    if (entry === "") continue;
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    if (!FILTER_KEY.test(key) || !isAllowedFilterCommand(value)) return false;
  }
  return true;
}

const FILTER_REFUSED = "this repository defines Git filter drivers (programs Git would run for status and diff); CodeMCP does not run git there. Inspect the repository yourself.";

/**
 * Git runs clean/smudge/process filter drivers named by the repository's own config for `status` and `diff`. A repository
 * that defines such a program (other than the exact git-lfs command lines) could make a read-only tool run it, so git is not
 * run there. Fail closed: when the configuration cannot be read, git is not run either.
 */
async function assertNoFilterDrivers(git: string, cwd: string, signal: AbortSignal): Promise<void> {
  const out = await new Promise<string>((resolve, reject) => {
    execFile(git, ["--no-pager", "config", "--includes", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { cwd, env: { ...safeEnv(process.env), GIT_CONFIG_NOSYSTEM: "1" }, timeout: 5000, windowsHide: true, encoding: "utf8", signal }, (err, stdout) => {
      if (err === null) return resolve(stdout);
      const e = err as { code?: unknown };
      if (signal.aborted) return reject(new ProtocolError("Cancelled", "git was cancelled"));
      if (e.code === "ENOENT") return reject(new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host"));
      if (e.code === 1) return resolve(""); // exit status 1: no key matches
      reject(new ProtocolError("Internal", "git could not check the repository's filter settings, so it was not run"));
    });
  });
  if (!filterDriversAllowed(out)) throw new ProtocolError("InvalidRequest", FILTER_REFUSED);
}

/** The output of a Git command was longer than the limit given for it and was cut; it is never reported as a success. */
function outputTooLarge(max: number): ProtocolError {
  return new ProtocolError("PayloadTooLarge", `git wrote more than ${max} bytes; narrow the request`);
}

/**
 * Runs a read-only Git command. Output longer than `maxBytes` is a typed failure (`PayloadTooLarge`), except for a caller that
 * asks for `partial`: it gets the first `maxBytes` with `truncated: true` and must say so to its own caller.
 */
export async function runGit(args: string[], cwd: string, maxBytes: number, signal: AbortSignal, partial = false): Promise<GitResult> {
  resolvedGit ??= resolveGit();
  const git = resolvedGit;
  if (git === undefined) throw new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host");
  await assertNoFilterDrivers(git, cwd, signal);
  return new Promise((resolve, reject) => {
    const child = execFile(git, args, { cwd, env: { ...safeEnv(process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 20_000, maxBuffer: maxBytes + 1, windowsHide: true, encoding: "buffer", signal }, (err, stdout, stderr) => {
      const out = Buffer.from(stdout);
      if (err) {
        const e = err as NodeJS.ErrnoException & { code?: string | number };
        if (e.code === "ENOENT") return reject(new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host"));
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return partial ? resolve({ stdout: out.subarray(0, maxBytes).toString("utf8"), truncated: true }) : reject(outputTooLarge(maxBytes));
        if (signal.aborted) return reject(new ProtocolError("Cancelled", "git was cancelled"));
        const msg = Buffer.from(stderr).toString("utf8");
        if (/not a git repository/i.test(msg)) return reject(new ProtocolError("InvalidRequest", "the workspace root is not a Git repository"));
        return reject(new ProtocolError("Internal", "git failed"));
      }
      if (out.length > maxBytes && !partial) return reject(outputTooLarge(maxBytes));
      resolve({ stdout: out.length > maxBytes ? out.subarray(0, maxBytes).toString("utf8") : out.toString("utf8"), truncated: out.length > maxBytes });
    });
    child.stdin?.end();
  });
}

/**
 * Runs git and returns its exit status instead of failing on a non-zero one, for callers that interpret it. The same
 * safeguards apply: absolute git, no filter drivers, sanitized environment, no prompts.
 */
export async function runGitRaw(args: string[], cwd: string, signal: AbortSignal, o: GitRunOptions = {}): Promise<GitRun> {
  resolvedGit ??= resolveGit();
  const git = resolvedGit;
  if (git === undefined) throw new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host");
  await assertNoFilterDrivers(git, cwd, signal);
  const max = o.maxBytes ?? 4_194_304;
  return new Promise((resolve, reject) => {
    const child = execFile(git, args, { cwd, env: { ...safeEnv(process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", ...o.env }, timeout: o.timeoutMs ?? 60_000, maxBuffer: max + 1, windowsHide: true, encoding: "buffer", signal }, (err, stdout, stderr) => {
      const out = Buffer.from(stdout);
      const errText = Buffer.from(stderr).toString("utf8").slice(0, 600);
      if (signal.aborted) return reject(new ProtocolError("Cancelled", "git was cancelled"));
      if (err) {
        const e = err as NodeJS.ErrnoException & { code?: string | number };
        if (e.code === "ENOENT") return reject(new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host"));
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return o.partial === true ? resolve({ code: 0, stdout: out.subarray(0, max), stderr: errText, truncated: true }) : reject(outputTooLarge(max));
        if (typeof e.code === "number") return resolve({ code: e.code, stdout: out, stderr: errText, truncated: false });
        return reject(new ProtocolError("Internal", "git could not be run"));
      }
      if (out.length > max && o.partial !== true) return reject(outputTooLarge(max));
      resolve({ code: 0, stdout: out.length > max ? out.subarray(0, max) : out, stderr: errText, truncated: out.length > max });
    });
    if (o.stdin !== undefined) child.stdin?.end(o.stdin);
    else child.stdin?.end();
  });
}

/** Parses `git status --porcelain=v2 --branch -z` into a compact structure. */
export function parseStatus(raw: string): { branch: string | null; upstream: string | null; ahead: number; behind: number; entries: { xy: string; path: string; origPath?: string }[] } {
  const parts = raw.split("\0");
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const entries: { xy: string; path: string; origPath?: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.startsWith("# branch.head ")) branch = p.slice(14);
    else if (p.startsWith("# branch.upstream ")) upstream = p.slice(18);
    else if (p.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(p);
      if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
    } else if (p.startsWith("1 ")) {
      const f = p.split(" ");
      entries.push({ xy: f[1]!, path: f.slice(8).join(" ") });
    } else if (p.startsWith("2 ")) {
      const f = p.split(" ");
      entries.push({ xy: f[1]!, path: f.slice(9).join(" "), origPath: parts[++i] ?? "" });
    } else if (p.startsWith("u ")) {
      const f = p.split(" ");
      entries.push({ xy: f[1]!, path: f.slice(10).join(" ") });
    } else if (p.startsWith("? ")) entries.push({ xy: "??", path: p.slice(2) });
  }
  return { branch, upstream, ahead, behind, entries };
}
