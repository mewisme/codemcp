// Filter-driver allow-list (deny by default) and the typed failure for git output that outgrew its limit.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { filterDriversAllowed, gitArgs, isAllowedFilterCommand, resolveGit, runGit, runGitRaw } from "../src/workspace/git.js";
import { CommitPlanStore, vcsOf, worktreeRevision } from "../src/workspace/gitops.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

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
    await expect(runGit(["rev-parse", "--is-inside-work-tree"], repo, 10, ac.signal)).resolves.toBeDefined(); // short output fits
    run("add", "a.txt");
    await expect(runGit(["diff", "--cached", "--no-color", "--no-ext-diff"], repo, 100, ac.signal)).rejects.toMatchObject({ code: "PayloadTooLarge" });
    await expect(runGitRaw(["diff", "--cached", "--no-color", "--no-ext-diff"], repo, ac.signal, { maxBytes: 100 })).rejects.toMatchObject({ code: "PayloadTooLarge" });
    // a caller that can use a cut output asks for it and gets the flag
    const cut = await runGit(["diff", "--cached", "--no-color", "--no-ext-diff"], repo, 100, ac.signal, true);
    expect(cut.truncated).toBe(true);
    const cutRaw = await runGitRaw(["diff", "--cached", "--no-color", "--no-ext-diff"], repo, ac.signal, { maxBytes: 100, partial: true });
    expect(cutRaw).toMatchObject({ code: 0, truncated: true });
    expect(cutRaw.stdout.length).toBe(100);
  });
});

describe.skipIf(resolveGit() === undefined)("programs a prepared repository names", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-git-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;
  let base: string;
  let repo: string;
  let marker: string;
  const slash = (p: string): string => p.replaceAll("\\", "/");
  const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const init = (dir: string): void => {
    git(base, "init", "-q", "-b", "main", dir);
    for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"]] as const) git(dir, "config", k, v);
  };

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "cm-gitp-"));
    repo = join(base, "repo");
    marker = join(base, "ran");
  });
  afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* the native module may still hold files */ } });

  const fresh = (): void => {
    rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    init(repo);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "first");
    writeFileSync(join(repo, "a.txt"), "two\n");
  };

  /** The repository does run the program for plain Git, and no read tool makes it run. */
  const runsNothing = async (plain: string[], paths: string[], again: () => void = () => undefined): Promise<void> => {
    rmSync(marker, { force: true });
    again();
    try { git(repo, ...plain); } catch { /* the program is no real one, so Git may fail after it */ }
    expect(existsSync(marker), "plain git runs the program").toBe(true);
    rmSync(marker);
    const editor = fakeEditor(new Map());
    const c: ToolCtx = { files: nodeFileAccess(new Map()), editor, roots: [{ name: "r", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }], signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), vcs: vcsOf(native), edit: editOf(native) };
    const calls: [string, Record<string, unknown>][] = [
      ["git_status", {}], ["git_diff", {}], ["git_diff", { staged: true }], ["git_log", {}], ["git_log", { path: "a.txt" }], ["git_hunks", {}], ["git_show", {}], ["git_conflicts", {}], ["git_draft", {}],
      ["git_commit_plan", { groups: [{ message: "chore: change", files: paths.map((path) => ({ path })) }] }],
      ["review_diff", {}], ["review_commit", {}], ["review_branch", { base: "HEAD" }], ["project_context", {}],
    ];
    for (const [tool, args] of calls) {
      again();
      const env: ExecutionEnvelope = { requestId: "r", operationId: "o", callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 120_000 };
      await CATALOG[tool]!.run(args, c, env).catch(() => undefined); // an object that is not fetched is an error
      expect(existsSync(marker), `${tool} ${JSON.stringify(args)}`).toBe(false);
    }
    again();
    await worktreeRevision(c, repo, "HEAD").catch(() => undefined);
    expect(existsSync(marker), "revision of a test run").toBe(false);
  };

  it("never runs a filter that a submodule configures", async () => {
    fresh();
    const source = join(base, "source");
    init(source);
    writeFileSync(join(source, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(source, "s.txt"), "0\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "first");
    // The clone does not have the repository's `core.autocrlf`: a CRLF checkout changes the size of `s.txt`, and Git then
    // calls it changed without reading it through the filter.
    git(repo, "-c", "core.autocrlf=false", "submodule", "--quiet", "add", slash(source), "sub");
    git(repo, "commit", "-q", "-m", "submodule", "--", ".gitmodules", "sub");
    git(join(repo, "sub"), "config", "filter.x.clean", `touch '${slash(marker)}'; cat`);
    let n = 0;
    // same size and another time: only the content, read through the filter, tells whether the file changed
    const touch = (): void => { n++; writeFileSync(join(repo, "sub", "s.txt"), `${n % 10}\n`); utimesSync(join(repo, "sub", "s.txt"), 1000 + n, 1000 + n); };
    await runsNothing(["status"], ["a.txt", "sub"], touch);
  }, 120_000);

  it("never runs the signature program for a signed commit", async () => {
    fresh();
    const program = join(base, "verify");
    writeFileSync(program, `#!/bin/sh\ntouch '${slash(marker)}'\nexit 1\n`);
    chmodSync(program, 0o755);
    git(repo, "config", "gpg.program", slash(program));
    git(repo, "config", "log.showSignature", "true");
    const raw = git(repo, "cat-file", "commit", "HEAD").replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n\n");
    const id = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, input: raw, encoding: "utf8" }).trim();
    git(repo, "update-ref", "HEAD", id);
    await runsNothing(["log", "-1"], ["a.txt"]);
  }, 120_000);

  it("never starts a transport to fetch what a partial clone lacks, and says so", async () => {
    fresh();
    const blob = git(repo, "rev-parse", "HEAD:a.txt").trim();
    rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    for (const [k, v] of [["core.repositoryFormatVersion", "1"], ["extensions.partialClone", "origin"], ["remote.origin.url", slash(join(base, "nowhere"))], ["remote.origin.promisor", "true"], ["remote.origin.uploadpack", `touch '${slash(marker)}'; git-upload-pack`]] as const) git(repo, "config", k, v);
    git(base, "init", "-q", "--bare", "nowhere");
    await runsNothing(["diff"], ["a.txt"]);
    await expect(runGit(gitArgs({ op: "diff", staged: false, paths: [] }), repo, 100_000, new AbortController().signal)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("partial clone") });
  }, 120_000);
});
