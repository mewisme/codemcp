// Real git repository in a temp directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitArgs, parseStatus, runGit } from "../src/git.js";

let dir: string;
const g = (...a: string[]): string => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
const ac = new AbortController();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cm-git-"));
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "Tester");
  writeFileSync(join(dir, "a.txt"), "one\n");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "b.txt"), "bee\n");
  g("add", ".");
  g("commit", "-q", "-m", "first commit");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  writeFileSync(join(dir, "new.txt"), "n\n");
  g("add", "new.txt");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("git adapter", () => {
  it("status reports branch, modified, staged and untracked paths", async () => {
    const r = await runGit(gitArgs({ op: "status" }), dir, 1_000_000, ac.signal);
    const s = parseStatus(r.stdout);
    expect(s.branch).toBe("main");
    expect(s.entries.find((e) => e.path === "a.txt")?.xy).toBe(".M");
    expect(s.entries.find((e) => e.path === "new.txt")?.xy).toBe("A.");
  });

  it("diff shows unstaged and staged changes and truncates at maxBytes", async () => {
    const un = await runGit(gitArgs({ op: "diff", staged: false, paths: [] }), dir, 1_000_000, ac.signal);
    expect(un.stdout).toContain("+two");
    const st = await runGit(gitArgs({ op: "diff", staged: true, paths: ["new.txt"] }), dir, 1_000_000, ac.signal);
    expect(st.stdout).toContain("new.txt");
    const small = await runGit(gitArgs({ op: "diff", staged: false, paths: [] }), dir, 20, ac.signal);
    expect(small.truncated).toBe(true);
    expect(small.stdout.length).toBeLessThanOrEqual(20);
  });

  it("log lists commits", async () => {
    const r = await runGit(gitArgs({ op: "log", maxCount: 5 }), dir, 100_000, ac.signal);
    const [hash, author, , subject] = r.stdout.split("\x1f");
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect([author, subject?.trim()]).toEqual(["Tester", "first commit"]);
  });

  it("cannot be steered by hostile paths: options, pathspec magic, traversal, absolute paths", async () => {
    const evil = join(dir, "evil-output");
    // looks like an option; placed after `--` it is just a (non-matching) pathspec and writes nothing
    await runGit(gitArgs({ op: "diff", staged: false, paths: ["--output=evil-output"] }), dir, 1000, ac.signal);
    expect(existsSync(evil)).toBe(false);
    for (const bad of [":(top)../x", "../x", "/etc/passwd", "a/../../b", "*.txt", "a b\u0000"]) {
      expect(() => gitArgs({ op: "diff", staged: false, paths: [bad] }), bad).toThrow();
    }
    expect(() => gitArgs({ op: "log", maxCount: 0 })).toThrow();
    expect(() => gitArgs({ op: "log", maxCount: 5, path: "../x" })).toThrow();
    const args = gitArgs({ op: "diff", staged: false, paths: ["a.txt"] });
    expect(args).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv", "--no-pager"]));
  });

  it("reports a non-repository as a clear error", async () => {
    const plain = mkdtempSync(join(tmpdir(), "cm-nogit-"));
    try {
      await expect(runGit(gitArgs({ op: "status" }), plain, 1000, ac.signal)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("not a Git repository") });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
