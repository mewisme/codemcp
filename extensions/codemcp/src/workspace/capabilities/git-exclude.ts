// Keeping the project-local `.cm` directory out of Git through `info/exclude`: previewed first, written only on the
// owner's request. `.gitignore`, Git settings and the index are never touched.
import { promises as fsp } from "node:fs";
import { dirname, resolve } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { runGitRaw } from "../git.js";
import { atomicWrite } from "./atomic.js";
import { digestOf } from "./read.js";

export type GitExcludePreview =
  | { state: "notGit" }
  | {
      state: "ready";
      /** Absolute path of the exclude file Git reads for this root. */
      excludePath: string;
      /** The line that would be added, anchored at the top of the repository. */
      rule: string;
      ignored: boolean;
      /** Some of `.cm` is already committed or staged; excluding does not stop tracking it. */
      tracked: string[];
      /** Other worktrees of this repository read the same file. */
      shared: boolean;
      /** Revision of the exclude file, null when it does not exist. */
      revision: string | null;
    };

const MAX_EXCLUDE_BYTES = 1024 * 1024;
const MAX_TRACKED_SHOWN = 20;

async function git(args: string[], root: string, signal: AbortSignal): Promise<{ code: number; out: string; err: string }> {
  const r = await runGitRaw(args, root, signal, { maxBytes: MAX_EXCLUDE_BYTES, partial: true });
  return { code: r.code, out: r.stdout.toString("utf8"), err: r.stderr };
}

async function readExclude(path: string): Promise<{ text: string; revision: string | null; mode: number }> {
  let st;
  try {
    st = await fsp.stat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { text: "", revision: null, mode: 0o666 };
    throw e;
  }
  if (!st.isFile() || st.size > MAX_EXCLUDE_BYTES) throw new ProtocolError("InvalidRequest", "the exclude file is not a regular file of a sensible size");
  const bytes = await fsp.readFile(path);
  // latin1 maps every byte to one character, so foreign encodings survive the rewrite unchanged.
  return { text: bytes.toString("latin1"), revision: digestOf(bytes), mode: st.mode & 0o777 };
}

export async function previewGitExclude(root: string, signal: AbortSignal): Promise<GitExcludePreview> {
  const found = await git(["rev-parse", "--show-prefix", "--git-path", "info/exclude"], root, signal);
  if (found.code !== 0) {
    if (/not a git repository|must be run in a work tree/i.test(found.err)) return { state: "notGit" };
    throw new ProtocolError("Internal", "git could not inspect the repository");
  }
  const [prefix = "", path = ""] = found.out.split("\n");
  if (path === "") throw new ProtocolError("Internal", "git did not name an exclude file");
  const excludePath = resolve(root, path);
  const rule = `/${prefix.replace(/[\\*?[]/g, "\\$&")}.cm/`;
  const ignored = await git(["check-ignore", "-q", "--no-index", "--", ".cm/"], root, signal);
  const tracked = await git(["ls-files", "-z", "--", ".cm"], root, signal);
  const worktrees = await git(["worktree", "list", "--porcelain"], root, signal);
  if (ignored.code > 1 || tracked.code !== 0 || worktrees.code !== 0) throw new ProtocolError("Internal", "git could not inspect the repository");
  return {
    state: "ready",
    excludePath,
    rule,
    ignored: ignored.code === 0,
    tracked: tracked.out.split("\0").filter((p) => p !== "").slice(0, MAX_TRACKED_SHOWN),
    shared: worktrees.out.split("\n").filter((l) => l.startsWith("worktree ")).length > 1,
    revision: (await readExclude(excludePath)).revision,
  };
}

/** Adds the previewed rule. `changed` is false when `.cm` is already ignored. */
export async function applyGitExclude(root: string, preview: Extract<GitExcludePreview, { state: "ready" }>, signal: AbortSignal): Promise<{ changed: boolean }> {
  const now = await previewGitExclude(root, signal);
  const stale = (): ProtocolError => new ProtocolError("Conflict", "the exclude file changed since the preview; review it again");
  if (now.state !== "ready" || now.excludePath !== preview.excludePath || now.rule !== preview.rule) throw stale();
  if (now.ignored) return { changed: false };
  if (now.revision !== preview.revision) throw stale();
  await fsp.mkdir(dirname(now.excludePath), { recursive: true });
  // Some keep the exclude file as a link to a file of their own: write that file, not over the link.
  const target = preview.revision === null ? now.excludePath : await fsp.realpath(now.excludePath);
  const { text, mode } = await readExclude(target);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const separator = text === "" || text.endsWith("\n") ? "" : eol;
  const rule = Buffer.from(now.rule, "utf8").toString("latin1");
  await atomicWrite(target, `${text}${separator}${rule}${eol}`, {
    mode,
    encoding: "latin1",
    check: async () => {
      if ((await readExclude(target)).revision !== preview.revision) throw stale();
    },
  });
  return { changed: true };
}
