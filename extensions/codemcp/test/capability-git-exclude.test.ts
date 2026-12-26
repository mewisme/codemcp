// The guided `.cm` exclusion against real repositories.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyGitExclude, previewGitExclude, type GitExcludePreview } from "../src/workspace/capabilities/git-exclude.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let base: string;
const signal = new AbortController().signal;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
function repo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}
const ready = async (root: string): Promise<Extract<GitExcludePreview, { state: "ready" }>> => {
  const p = await previewGitExclude(root, signal);
  if (p.state !== "ready") throw new Error(p.state);
  return p;
};
const ignored = (root: string, path: string): boolean => {
  try {
    git(root, "check-ignore", "-q", "--no-index", path);
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-exclude-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("git exclude", () => {
  it("previews without writing, appends one anchored rule keeping CRLF, and is then already ignored", async () => {
    const root = repo("plain");
    const exclude = join(root, ".git", "info", "exclude");
    writeFileSync(exclude, "# mine\r\n*.log");
    const preview = await ready(root);
    expect(preview).toMatchObject({ rule: "/.cm/", ignored: false, tracked: [], shared: false });
    expect(readFileSync(exclude, "utf8")).toBe("# mine\r\n*.log");
    expect(await applyGitExclude(root, preview, signal)).toEqual({ changed: true });
    expect(readFileSync(exclude, "utf8")).toBe("# mine\r\n*.log\r\n/.cm/\r\n");
    expect(ignored(root, ".cm/mcp.json")).toBe(true);
    expect(ignored(root, "sub/.cm/mcp.json")).toBe(false);
    expect((await ready(root)).ignored).toBe(true);
    expect(await applyGitExclude(root, preview, signal)).toEqual({ changed: false });
  });

  it("anchors the rule below the repository top for a subfolder root", async () => {
    const top = repo("mono");
    const root = join(top, "pkg [a]");
    mkdirSync(root);
    const preview = await ready(root);
    await applyGitExclude(root, preview, signal);
    expect(ignored(top, "pkg [a]/.cm/mcp.json")).toBe(true);
    expect(ignored(top, ".cm/mcp.json")).toBe(false);
  });

  it("warns about tracked files and conflicts when the file changed after the preview", async () => {
    const root = repo("tracked");
    mkdirSync(join(root, ".cm"));
    writeFileSync(join(root, ".cm", "mcp.json"), "{}");
    git(root, "add", ".cm/mcp.json");
    const preview = await ready(root);
    expect(preview.tracked).toEqual([".cm/mcp.json"]);
    writeFileSync(preview.excludePath, "other\n");
    await expect(applyGitExclude(root, preview, signal)).rejects.toMatchObject({ code: "Conflict" });
    expect(readFileSync(preview.excludePath, "utf8")).toBe("other\n");
  });

  it("uses the common exclude file of a linked worktree and says it is shared", async () => {
    const main = repo("main");
    const linked = join(base, "linked");
    git(main, "worktree", "add", "-q", linked, "-b", "side");
    const preview = await ready(linked);
    expect(preview.shared).toBe(true);
    expect(realpathSync.native(join(preview.excludePath, ".."))).toBe(realpathSync.native(join(main, ".git", "info")));
    await applyGitExclude(linked, preview, signal);
    expect(ignored(main, ".cm/x")).toBe(true);
    expect((await ready(main)).shared).toBe(true);
  });

  it("says so outside a repository", async () => {
    const dir = join(base, "no-git");
    mkdirSync(dir);
    // The temp directory could itself sit inside a repository.
    process.env["GIT_CEILING_DIRECTORIES"] = base;
    try {
      expect(await previewGitExclude(dir, signal)).toEqual({ state: "notGit" });
    } finally {
      delete process.env["GIT_CEILING_DIRECTORIES"];
    }
  });
});
