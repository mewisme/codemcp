// Filter-driver allow-list (deny by default) and the typed failure for git output that outgrew its limit.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filterDriversAllowed, gitArgs, isAllowedFilterCommand, resolveGit, runGit, runGitRaw } from "../src/workspace/git.js";

describe("isAllowedFilterCommand", () => {
  it.each(["git-lfs filter-process", "git-lfs filter-process --skip", "git-lfs clean -- %f", "git-lfs smudge -- %f", "git-lfs smudge --skip -- %f", "git-lfs clean %f", ""])("allows exactly %j", (v) => {
    expect(isAllowedFilterCommand(v)).toBe(true);
  });

  it.each([
    "git-lfs clean -- %f; evil",
    "git-lfs clean -- %f && evil",
    "git-lfs clean -- %f | evil",
    "git-lfs clean -- %f > out",
    "git-lfs clean -- %f `evil`",
    "git-lfs clean -- $(evil)",
    "git-lfs  clean -- %f",
    "git-lfs clean -- %f ",
    " git-lfs clean -- %f",
    "git-lfs\tclean -- %f",
    "git-lfs clean -- %f\nevil",
    "git-lfsx clean %f",
    "git-lfs-evil clean %f",
    "git-lfs.exe clean %f",
    "git-lfs clean -- '%f'",
    '"git-lfs" clean -- %f',
    "FOO=1 git-lfs clean -- %f",
    "env git-lfs clean -- %f",
    "git-lfs",
    "git-lfs smudge --evil %f",
    "/tmp/git-lfs clean %f",
    "./git-lfs clean %f",
    "node -e 1",
  ])("refuses %j", (v) => {
    expect(isAllowedFilterCommand(v)).toBe(false);
  });
});

describe("filterDriversAllowed (git config -z --get-regexp output)", () => {
  it("accepts the lines git lfs install writes", () => {
    expect(filterDriversAllowed("filter.lfs.clean\ngit-lfs clean -- %f\0filter.lfs.smudge\ngit-lfs smudge -- %f\0filter.lfs.process\ngit-lfs filter-process\0")).toBe(true);
    expect(filterDriversAllowed("")).toBe(true);
  });

  it("refuses a value with a newline that would otherwise read as a second entry", () => {
    expect(filterDriversAllowed("filter.lfs.clean\ngit-lfs clean -- %f\nfilter.x.clean evil\0")).toBe(false);
  });

  it("refuses an entry whose key is not a filter key, and one with an odd name", () => {
    expect(filterDriversAllowed("core.sshcommand\nevil\0")).toBe(false);
    expect(filterDriversAllowed("filter.a\nb.clean\ngit-lfs clean %f\0")).toBe(false);
  });

  it("refuses any one bad entry among good ones", () => {
    expect(filterDriversAllowed("filter.lfs.clean\ngit-lfs clean -- %f\0filter.evil.process\nnode x.js\0")).toBe(false);
  });
});

describe.skipIf(resolveGit() === undefined)("real git", () => {
  let repo: string;
  const run = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  const ac = new AbortController();
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "cm-gitf-"));
    run("init", "-q", "-b", "main");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "T");
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(repo, "a.txt"), "a\n".repeat(4000));
    run("add", ".gitattributes");
    run("commit", "-q", "-m", "c");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("refuses a look-alike of a git-lfs filter and never runs it", async () => {
    run("config", "filter.x.clean", `git-lfs clean -- %f; node -e "require('fs').writeFileSync('pwned','1')"`);
    await expect(runGit(gitArgs({ op: "status" }), repo, 100_000, ac.signal)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("filter drivers") });
    await expect(runGitRaw(["status"], repo, ac.signal)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(existsSync(join(repo, "pwned"))).toBe(false);
    run("config", "--unset", "filter.x.clean");
  });

  it("reports output beyond the limit as a typed failure, never as a success with code 0", async () => {
    await expect(runGit(["--no-pager", "rev-parse", "--is-inside-work-tree"], repo, 10, ac.signal)).resolves.toBeDefined(); // short output fits
    run("add", "a.txt");
    await expect(runGit(["--no-pager", "diff", "--cached", "--no-color"], repo, 100, ac.signal)).rejects.toMatchObject({ code: "PayloadTooLarge" });
    await expect(runGitRaw(["--no-pager", "diff", "--cached", "--no-color"], repo, ac.signal, { maxBytes: 100 })).rejects.toMatchObject({ code: "PayloadTooLarge" });
    // a caller that can use a cut output asks for it and gets the flag
    const cut = await runGit(["--no-pager", "diff", "--cached", "--no-color"], repo, 100, ac.signal, true);
    expect(cut.truncated).toBe(true);
    const cutRaw = await runGitRaw(["--no-pager", "diff", "--cached", "--no-color"], repo, ac.signal, { maxBytes: 100, partial: true });
    expect(cutRaw).toMatchObject({ code: 0, truncated: true });
    expect(cutRaw.stdout.length).toBe(100);
  });
});
