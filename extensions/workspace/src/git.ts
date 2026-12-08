import { execFile } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import { splitRelative } from "./fsguard.js";
import { safeEnv } from "./redact.js";

/** Fixed option set for every Git invocation: no pager, no external diff/textconv programs, no prompts, no repo-config helpers. */
const BASE = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "core.hooksPath=", "-c", "diff.external=", "-c", "protocol.ext.allow=never"];

export type GitOp =
  | { op: "status" }
  | { op: "diff"; staged: boolean; paths: string[] }
  | { op: "log"; maxCount: number; path?: string | undefined };

/** Builds argv for a read-only Git operation. Paths are validated workspace-relative segments placed after `--`. */
export function gitArgs(o: GitOp): string[] {
  switch (o.op) {
    case "status":
      return [...BASE, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"];
    case "diff": {
      const paths = o.paths.map((p) => splitRelative(p).join("/"));
      return [...BASE, "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(o.staged ? ["--staged"] : []), "--", ...paths];
    }
    case "log": {
      if (!Number.isInteger(o.maxCount) || o.maxCount < 1 || o.maxCount > 100) throw new ProtocolError("InvalidRequest", "maxCount out of range");
      const path = o.path === undefined ? [] : ["--", splitRelative(o.path).join("/")];
      return [...BASE, "log", `-n${o.maxCount}`, "--no-color", "--no-textconv", "--date=iso-strict", "--pretty=format:%H%x1f%an%x1f%ad%x1f%s", ...path];
    }
  }
}

export interface GitResult {
  stdout: string;
  truncated: boolean;
}

export function runGit(args: string[], cwd: string, maxBytes: number, signal: AbortSignal): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { cwd, env: { ...safeEnv(process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 20_000, maxBuffer: maxBytes + 1, windowsHide: true, encoding: "buffer", signal }, (err, stdout, stderr) => {
      const out = Buffer.from(stdout);
      if (err) {
        const e = err as NodeJS.ErrnoException & { code?: string | number };
        if (e.code === "ENOENT") return reject(new ProtocolError("UnsupportedCapability", "git is not installed on the workspace host"));
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ stdout: out.subarray(0, maxBytes).toString("utf8"), truncated: true });
        if (signal.aborted) return reject(new ProtocolError("Cancelled", "git was cancelled"));
        const msg = Buffer.from(stderr).toString("utf8");
        if (/not a git repository/i.test(msg)) return reject(new ProtocolError("InvalidRequest", "the workspace root is not a Git repository"));
        return reject(new ProtocolError("Internal", "git failed"));
      }
      resolve({ stdout: out.length > maxBytes ? out.subarray(0, maxBytes).toString("utf8") : out.toString("utf8"), truncated: out.length > maxBytes });
    });
    child.stdin?.end();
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
