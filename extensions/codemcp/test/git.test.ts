// Real git repository in a temp directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitArgs, parseStatus, resolveGit, runGit } from "../src/workspace/git.js";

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

describe("git safety", () => {
  it("git is resolved from absolute PATH entries only, never from the workspace or a relative directory", () => {
    const planted = mkdtempSync(join(tmpdir(), "cm-planted-"));
    const exe = process.platform === "win32" ? "git.exe" : "git";
    writeFileSync(join(planted, exe), "not git");
    try {
      expect(resolveGit(".", process.platform)).toBeUndefined();
      expect(resolveGit(["", "bin", "..\\x"].join(delimiter), process.platform)).toBeUndefined();
      expect(resolveGit(planted, process.platform)).toBe(join(planted, exe));
      const real = resolveGit();
      expect(real && existsSync(real)).toBe(true);
    } finally { rmSync(planted, { recursive: true, force: true }); }
  });

  it("a repository that defines filter drivers (programs git would run) is refused; git-lfs style filters are allowed", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cm-gitfilter-"));
    const run = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
    try {
      run("init", "-q", "-b", "main");
      writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(repo, "x.txt"), "x\n");
      run("config", "filter.evil.clean", "node -e \"require('fs').writeFileSync('pwned','1')\"");
      await expect(runGit(gitArgs({ op: "status" }), repo, 100_000, ac.signal)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("filter drivers") });
      expect(existsSync(join(repo, "pwned")), "the filter never ran").toBe(false);
      run("config", "--unset", "filter.evil.clean");
      run("config", "filter.lfs.clean", "git-lfs clean -- %f");
      await expect(runGit(gitArgs({ op: "status" }), repo, 100_000, ac.signal)).resolves.toBeDefined();
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});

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
    const small = await runGit(gitArgs({ op: "diff", staged: false, paths: [] }), dir, 20, ac.signal, true);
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
