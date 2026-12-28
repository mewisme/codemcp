import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { splitRelative } from "./fsguard.js";
import { terminateTree, trackRoot } from "./proctree.js";
import { safeEnv } from "./redact.js";

/** Settings of every Git invocation: no pager, no file-monitor program, no remote helper program. A hook of a commit inherits them. */
const HOOKED_BASE = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "protocol.ext.allow=never"];

/**
 * What every command that is not a commit adds: no hooks, no signature program, no external diff program (a diff that forgets
 * `--no-ext-diff` fails instead of running one), and output that does not depend on the
 * user's settings (names are quoted only when they hold a control character or a quote, empty context lines keep their space).
 */
const BASE = [...HOOKED_BASE, "-c", "core.hooksPath=", "-c", "diff.external=", "-c", "log.showSignature=false", "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false"];

/** No network: in a partial clone Git would start the program its remote names to fetch an object that is missing. */
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" };

/**
 * Options of every diff: no external programs, submodules as one line without looking inside them (that would run the filter
 * programs a submodule configures), and only the current folder, with names relative to it, when it is not the repository's top.
 */
export const DIFF_NAMES = ["--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty", "--relative"];

/** Options of every diff whose text is read or shown: its shape is fixed, whatever the user configured. */
export const DIFF_TEXT = [...DIFF_NAMES, "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-U3", "--inter-hunk-context=0"];

export type GitOp =
  | { op: "status" }
  /** `exclude` are names Git reported that must not be shown. */
  | { op: "diff"; staged: boolean; paths: string[]; exclude?: string[] | undefined }
  /** Names (NUL-separated) of the files a diff would show, both names of a rename, no content. */
  | { op: "diffNames"; staged: boolean; paths: string[] }
  | { op: "log"; maxCount: number; path?: string | undefined };

/** Validated pathspecs; literal, so Git reads no glob characters in a name and a name never matches other files. */
const pathspecs = (paths: string[]): string[] => paths.map((p) => `:(literal)${splitRelative(p).join("/")}`);

/** Pathspecs that leave out exactly these names, which Git reported itself. */
export const excluding = (names: string[]): string[] => names.map((n) => `:(exclude,literal)${n}`);

/** Builds argv for a read-only Git operation. Paths are validated workspace-relative segments placed after `--`. */
export function gitArgs(o: GitOp): string[] {
  switch (o.op) {
    case "status":
      return ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty", "--", "."];
    case "diff":
      return ["diff", ...DIFF_TEXT, ...(o.staged ? ["--staged"] : []), "--", ...pathspecs(o.paths), ...excluding(o.exclude ?? [])];
    case "diffNames":
      return ["diff", ...DIFF_NAMES, "--no-renames", "--name-only", "-z", ...(o.staged ? ["--staged"] : []), "--", ...pathspecs(o.paths)];
    case "log": {
      if (!Number.isInteger(o.maxCount) || o.maxCount < 1 || o.maxCount > 100) throw new ProtocolError("InvalidRequest", "maxCount out of range");
      const path = o.path === undefined ? [] : ["--", ...pathspecs([o.path])];
      return ["log", `-n${o.maxCount}`, "--no-color", "--no-textconv", "--no-show-signature", "--date=iso-strict", "--pretty=format:%H%x1f%an%x1f%ad%x1f%s", ...path];
    }
  }
}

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
  /** The command is a commit: the user's hooks run, with Git behaving in them as the user configured it. */
  hooks?: boolean | undefined;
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

function gitBinary(): string {
  resolvedGit ??= resolveGit();
  if (resolvedGit === undefined) throw new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host");
  return resolvedGit;
}

/** The same refusal for a caller that lets other code run Git in `cwd`. */
export async function refuseFilterDrivers(cwd: string, signal: AbortSignal): Promise<void> {
  await assertNoFilterDrivers(gitBinary(), cwd, signal);
}

/** The output of a Git command was longer than the limit given for it and was cut; it is never reported as a success. */
function outputTooLarge(max: number): ProtocolError {
  return new ProtocolError("PayloadTooLarge", `git wrote more than ${max} bytes; narrow the request`);
}

/** Git, its full argument vector and environment for a command in `cwd`, after the filter driver check. */
async function prepare(args: string[], cwd: string, signal: AbortSignal, o: GitRunOptions): Promise<{ git: string; argv: string[]; env: NodeJS.ProcessEnv }> {
  const git = gitBinary();
  await assertNoFilterDrivers(git, cwd, signal);
  const env = { ...safeEnv(process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", ...(o.hooks === true ? {} : NO_FETCH), ...o.env };
  return { git, argv: [...(o.hooks === true ? HOOKED_BASE : BASE), ...args], env };
}

/**
 * Runs a read-only Git command. Output longer than `maxBytes` is a typed failure (`PayloadTooLarge`), except for a caller that
 * asks for `partial`: it gets the first `maxBytes` with `truncated: true` and must say so to its own caller.
 */
export async function runGit(args: string[], cwd: string, maxBytes: number, signal: AbortSignal, partial = false): Promise<GitResult> {
  const r = await runGitRaw(args, cwd, signal, { maxBytes, partial, timeoutMs: 20_000 });
  if (r.code !== 0) {
    if (/not a git repository/i.test(r.stderr)) throw new ProtocolError("InvalidRequest", "the workspace root is not a Git repository");
    if (/lazy fetching disabled/i.test(r.stderr)) throw new ProtocolError("InvalidRequest", NOT_FETCHED);
    throw new ProtocolError("Internal", "git failed");
  }
  return { stdout: r.stdout.toString("utf8"), truncated: r.truncated };
}

/** Shown when a partial clone lacks an object the command needs. */
export const NOT_FETCHED = "this partial clone does not have the content yet, and CodeMCP does not fetch it; fetch it yourself first";

/**
 * Runs git and returns its exit status instead of failing on a non-zero one, for callers that interpret it. The same
 * safeguards apply: absolute git, no filter drivers, fixed settings, sanitized environment, no prompts, no network.
 * A commit (`hooks`) that is cancelled or out of time is killed with everything it started before this settles, so that
 * the caller sees in the repository what it did, and nothing is committed afterwards.
 */
export async function runGitRaw(args: string[], cwd: string, signal: AbortSignal, o: GitRunOptions = {}): Promise<GitRun> {
  const { git, argv, env } = await prepare(args, cwd, signal, o);
  const max = o.maxBytes ?? 4_194_304;
  const timeout = o.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProtocolError("Cancelled", "git was cancelled"));
    let stopping = false;
    let settled = (): void => undefined;
    const spawnedAt = Date.now();
    const child = start((err, stdout, stderr) => {
      settled();
      if (stopping) return; // the end of the whole tree settles it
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
    child.stdin?.on("error", () => undefined); // git ended without reading all of it; its exit status says why
    if (o.stdin !== undefined) child.stdin?.end(o.stdin);
    else child.stdin?.end();
    if (o.hooks !== true) return;
    const root = trackRoot(child, spawnedAt);
    const stop = (why: ProtocolError): void => {
      if (stopping || root === undefined) return;
      stopping = true;
      settled();
      void terminateTree(root).catch(() => undefined).then(() => reject(why));
    };
    const onAbort = (): void => stop(new ProtocolError("Cancelled", "git was cancelled"));
    const timer = setTimeout(() => stop(new ProtocolError("DeadlineExceeded", "git took too long and was stopped")), timeout);
    signal.addEventListener("abort", onAbort, { once: true });
    settled = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
  });

  function start(done: (err: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void): ChildProcess {
    try {
      return execFile(git, argv, { cwd, env, maxBuffer: max + 1, windowsHide: true, encoding: "buffer", ...(o.hooks === true ? {} : { timeout, signal }) }, done);
    } catch (e) {
      // Windows refuses a command line over 32 767 characters before anything starts.
      if (e instanceof Error && "code" in e && (e.code === "ENAMETOOLONG" || e.code === "E2BIG")) throw new ProtocolError("InvalidRequest", "the paths are too many or too long for one Git command; name fewer files, or their folder");
      throw e;
    }
  }
}

/** SHA-256 of what a Git command prints, however long that is; nothing is held in memory. */
export async function digestGit(args: string[], cwd: string, signal: AbortSignal): Promise<string> {
  const { git, argv, env } = await prepare(args, cwd, signal, {});
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const child = spawn(git, argv, { cwd, env, timeout: 60_000, windowsHide: true, signal, stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", (chunk: Buffer) => hash.update(chunk));
    child.on("error", () => reject(signal.aborted ? new ProtocolError("Cancelled", "git was cancelled") : new ProtocolError("Internal", "git could not be run")));
    child.on("close", (code) => {
      if (code === 0) resolve(hash.digest("hex"));
      else reject(new ProtocolError("InvalidRequest", `git ${args[0]} failed`));
    });
  });
}

/** Branch and changed paths of the folder `cwd`, with paths relative to it (Git names them from the repository's top). */
export async function gitStatus(cwd: string, maxBytes: number, signal: AbortSignal): Promise<ReturnType<typeof parseStatus>> {
  const prefix = (await runGit(["rev-parse", "--show-prefix"], cwd, 65_536, signal)).stdout.replace(/\n$/, "");
  const status = parseStatus((await runGit(gitArgs({ op: "status" }), cwd, maxBytes, signal)).stdout);
  if (prefix === "") return status;
  const local = (p: string): string => p.slice(prefix.length) || "./";
  return { ...status, entries: status.entries.map((e) => ({ ...e, path: local(e.path), ...(e.origPath !== undefined ? { origPath: local(e.origPath) } : {}) })) };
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
