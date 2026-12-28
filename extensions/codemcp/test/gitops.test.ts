// Commit planning and application on real git repositories with the real native module. Nothing is mocked: the index,
// HEAD, hooks and working tree are Git's own.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore, conflictRegions, planDetail, sourceRevisionOf, vcsOf } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

// Every test starts real Git processes (a commit apply starts dozens); on a slow runner process start-up dominates, so the
// per-test limit is generous. The cost itself was cut at the source: the seeded repository is copied, not rebuilt.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-git-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;

let base: string;
let repo: string;
let template: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const plans = new CommitPlanStore();
const proposals = new ProposalStore();
const processes = new ProcessSupervisor();
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: plans, reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug), vcs: vcsOf(native), edit: editOf(native) });
const env = (tool: string, caller = "alice", generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 120_000 });
const run = (tool: string, args: Record<string, unknown>, caller = "alice", generation = 1) => CATALOG[tool]!.run(args, ctx(), { ...env(tool, caller, generation), args });
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const write = (p: string, s: string): void => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
const hunksOf = async (path: string): Promise<{ id: string; header: string }[]> => {
  const r = sc(await run("git_hunks", {}));
  return ((r["files"] as { path: string; hunks: { id: string; header: string }[] }[]).find((f) => f.path === path))?.hunks ?? [];
};

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-gitops-"));
  repo = join(base, "repo");
  template = join(base, "template");
  mkdirSync(template);
  const tg = (...a: string[]): string => execFileSync("git", a, { cwd: template, encoding: "utf8" });
  tg("init", "-q", "-b", "main", "--template=");
  tg("config", "user.email", "t@example.com");
  tg("config", "user.name", "Tester");
  tg("config", "core.autocrlf", "false");
  for (const [p, s] of [["src/a.rs", lines(30)], ["src/b.rs", lines(5)], ["docs/guide.md", "# Guide\n"], ["tests/a.test.ts", "test\n"]] as const) { mkdirSync(dirname(join(template, p)), { recursive: true }); writeFileSync(join(template, p), s); }
  tg("add", ".");
  tg("commit", "-q", "-m", "chore: seed");
  mkdirSync(repo);
  roots = [{ name: "r0", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* the native module may still hold files */ } });

beforeEach(() => {
  // A seeded repository is built once and copied: Git process starts dominate on slow runners, and the copy is one fs call.
  rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  cpSync(template, repo, { recursive: true });
  plans.clear();
});

describe("reading", () => {
  it("lists hunks with stable ids, untracked files and what the user staged", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "TWENTY-EIGHT\n"));
    write("new.txt", "n\n");
    write("src/b.rs", lines(5) + "x\n");
    g("add", "src/b.rs");
    const r = sc(await run("git_hunks", {}));
    expect((r["files"] as { path: string; hunks: unknown[] }[]).find((f) => f.path === "src/a.rs")?.hunks).toHaveLength(2);
    expect(r["untracked"]).toEqual(["new.txt"]);
    expect(r["userStaged"]).toEqual(["src/b.rs"]);
    expect(sc(await run("git_hunks", { against: "staged" }))["files"]).toHaveLength(1);
    await expect(run("git_hunks", { paths: ["../x"] })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("shows a commit and refuses rev values that look like options", async () => {
    const s = sc(await run("git_show", { rev: "HEAD" }));
    expect(s).toMatchObject({ message: "chore: seed", author: "Tester" });
    await expect(run("git_show", { rev: "--output=x" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("git_show", { rev: "nonexistent-branch" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("parses conflict markers, with and without a base section", () => {
    const text = "a\n<<<<<<< HEAD\nours1\nours2\n||||||| base\nbase1\n=======\ntheirs1\n>>>>>>> feature\nz\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature\n";
    const r = conflictRegions(text);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ startLine: 2, endLine: 9, ours: ["ours1", "ours2"], base: ["base1"], theirs: ["theirs1"], oursLabel: "HEAD", theirsLabel: "feature" });
    expect(r[1]).toMatchObject({ base: null, ours: ["x"], theirs: ["y"] });
    expect(conflictRegions("<<<<<<< HEAD\nunterminated\n")).toEqual([]);
    expect(conflictRegions("<<<<<<< a\nx\n=======\n<<<<<<< b\nours\n=======\ntheirs\n>>>>>>> c\n")).toMatchObject([{ startLine: 4, endLine: 8, oursLabel: "b", ours: ["ours"], theirs: ["theirs"] }]);
  });

  it("reads tens of thousands of opening markers in one pass", () => {
    const started = Date.now();
    expect(conflictRegions("<<<<<<< HEAD\n".repeat(50_000))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("lists hunks and answers a plan before the first commit", async () => {
    rmSync(join(repo, ".git"), { recursive: true });
    g("init", "-q", "-b", "main", "--template=");
    g("add", "src/a.rs");
    const r = sc(await run("git_hunks", {}));
    expect(r["files"]).toMatchObject([{ path: "src/a.rs", status: "added", hunks: [{ added: 30, removed: 0 }] }]);
    expect(r["base"]).toMatchObject({ head: null, branch: "main" });
    const p = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): start", files: [{ path: "src/b.rs" }] }] }));
    expect(p).toMatchObject({ valid: false, problems: [{ code: "no-head" }] });
  });

  it("says when it does not name every untracked file", async () => {
    for (let i = 0; i < 501; i++) write(`many/${i}.txt`, "x\n");
    const r = await run("git_hunks", {});
    expect((sc(r)["untracked"] as string[]).length).toBe(500);
    expect(sc(r)["untrackedTotal"]).toBe(501);
    expect(JSON.stringify(r.content)).toContain("first 500 of 501 untracked files");
  });
});

describe("planning", () => {
  it("accepts a coherent plan and records nothing in the repository", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("tests/a.test.ts", "test\nmore\n");
    const before = g("status", "--porcelain");
    const r = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }, { message: "test(tests): cover the change", files: [{ path: "tests/a.test.ts" }], dependsOn: [1] }] }));
    expect(r).toMatchObject({ valid: true, order: [1, 2] });
    expect(g("status", "--porcelain")).toBe(before);
    expect(g("log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("reports every problem: bad messages, secret and generated files, cycles, unchanged paths, duplicates, pre-staged files", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("src/b.rs", lines(5) + "x\n");
    write(".env", "TOKEN=1\n");
    write("dist/out.js", "x\n");
    g("add", "src/b.rs");
    const r = sc(await run("git_commit_plan", { groups: [
      { message: "update stuff for phase 2", files: [{ path: "src/a.rs" }, { path: ".env" }, { path: "dist/out.js" }] },
      { message: "feat(src): touch b", files: [{ path: "src/b.rs" }, { path: "docs/guide.md" }, { path: "src/a.rs" }], dependsOn: [3] },
      { message: "fix(src): x", files: [{ path: "src/b.rs" }], dependsOn: [2] },
    ] }));
    expect(r["valid"]).toBe(false);
    const codes = (r["problems"] as { code: string }[]).map((p) => p.code);
    for (const want of ["header", "forbidden-path", "unchanged", "duplicate-file", "prestaged", "cycle"]) expect(codes, want).toContain(want);
    expect(r["planId"]).toBeUndefined();
  });

  it("rejects unknown and doubly claimed hunks, hunks of untracked files and a missing native module", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "TWENTY-EIGHT\n"));
    write("fresh.txt", "n\n");
    const h = await hunksOf("src/a.rs");
    const r = sc(await run("git_commit_plan", { groups: [
      { message: "feat(src): first", files: [{ path: "src/a.rs", hunks: [h[0]!.id, "nothere"] }] },
      { message: "feat(src): second", files: [{ path: "src/a.rs", hunks: [h[0]!.id] }, { path: "fresh.txt", hunks: ["x"] }] },
    ] }));
    const codes = (r["problems"] as { code: string }[]).map((p) => p.code);
    expect(codes).toEqual(expect.arrayContaining(["unknown-hunk", "duplicate-hunk", "new-file-hunks"]));
    await expect(run("git_commit_plan", { groups: [] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("git_commit_plan", { groups: [{ message: "x", files: [{ path: "../x" }] }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    const args = { groups: [{ message: "feat(src): first", files: [{ path: "src/a.rs" }] }] };
    await expect(CATALOG["git_commit_plan"]!.run(args, Object.assign(ctx(), { vcs: undefined }), { ...env("git_commit_plan"), args })).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });

  it("refuses to plan during a merge and on a detached HEAD", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    g("checkout", "-q", "--detach");
    const r = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): x", files: [{ path: "src/a.rs" }] }] }));
    expect((r["problems"] as { code: string }[]).map((p) => p.code)).toContain("detached-head");
  });
});

describe("the repository's object database", () => {
  it("gets nothing from drafts, plans and test runs, and what a commit needs from applying it", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "TWENTY-EIGHT\n"));
    write("fresh.txt", "new\n");
    write(".env", "TOKEN=1\n");
    const before = g("count-objects", "-v");
    const c = ctx();
    await CATALOG["git_draft"]!.run({}, c, env("git_draft"));
    const at = await sourceRevisionOf(c, repo);
    expect(at).toMatch(/^[0-9a-f]{40}$/);
    const h = await hunksOf("src/a.rs");
    const plan = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): change line three", files: [{ path: "src/a.rs", hunks: [h[0]!.id] }] }, { message: "chore: add a file", files: [{ path: "fresh.txt" }] }] }));
    expect(plan["valid"], JSON.stringify(plan)).toBe(true);
    expect(g("count-objects", "-v")).toBe(before);
    await run("git_commit_apply", { planId: plan["planId"] });
    expect(g("show", "HEAD:src/a.rs")).toBe(lines(30).replace("line 3\n", "THREE\n"));
    expect(g("show", "HEAD:fresh.txt")).toBe("new\n");
    expect(g("fsck", "--full")).toBe("");
  });
});

describe("applying", () => {
  const plan = async (groups: unknown[], extra: Record<string, unknown> = {}): Promise<{ planId: string; planDigest: string }> => {
    const r = sc(await run("git_commit_plan", { groups, ...extra }));
    expect(r["valid"], JSON.stringify(r["problems"])).toBe(true);
    return { planId: r["planId"] as string, planDigest: r["planDigest"] as string };
  };

  it("refuses to plan or apply over unsaved editor text", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("fresh.txt", "new\n");
    const doc = (p: string): string => `${uriOf(repo)}/${p}`;
    const groups = [{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }];
    try {
      open.set(doc("src/a.rs"), { text: "newer\n", dirty: true, version: 2 });
      open.set(doc("fresh.txt"), { text: "newer\n", dirty: true, version: 2 });
      editor.active = { openDocuments: [{ uri: doc("src/b.rs"), dirty: true }, { uri: doc("docs/guide.md"), dirty: false }] };
      const hunks = await run("git_hunks", {});
      expect(sc(hunks)["unsaved"]).toEqual(["fresh.txt", "src/a.rs", "src/b.rs"]);
      expect(sc(await run("git_hunks", { paths: ["docs"] }))["unsaved"]).toEqual([]);
      expect(sc(await run("git_commit_plan", { groups }))).toMatchObject({ valid: false, problems: [{ group: 1, code: "unsaved", path: "src/a.rs" }] });

      open.clear();
      const p = await plan(groups);
      open.set(doc("src/a.rs"), { text: "newer\n", dirty: true, version: 3 });
      expect(await planDetail(ctx(), p.planId)).toMatchObject({ stale: true, text: expect.stringContaining("unsaved changes in the editor (src/a.rs)") });
      await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("src/a.rs") });
      expect(g("log", "--oneline").trim().split("\n")).toHaveLength(1);
      open.clear();
      expect(sc(await run("git_commit_apply", p))).toMatchObject({ applied: true });
    } finally {
      open.clear();
      editor.active = { openDocuments: [] };
    }
  });

  it("commits selected files and leaves the user's staged entry and unrelated changes byte-identical", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("src/b.rs", lines(5) + "user staged\n");
    g("add", "src/b.rs");
    write("docs/guide.md", "# Guide\nunrelated edit\n");
    write("fresh.txt", "untracked\n");
    const stagedBefore = g("ls-files", "-s", "src/b.rs");
    const indexBlob = g("show", ":src/b.rs");
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    const r = sc(await run("git_commit_apply", p));
    expect(r).toMatchObject({ applied: true, userStagedPreserved: true, branch: "main" });
    expect((r["commits"] as { verified: boolean; independentlyTested: boolean }[])[0]).toMatchObject({ verified: true, independentlyTested: false });
    expect(g("log", "-1", "--format=%s")).toBe("feat(src): change line three\n");
    expect(g("show", "--name-only", "--format=", "HEAD")).toBe("src/a.rs\n");
    expect(g("ls-files", "-s", "src/b.rs")).toBe(stagedBefore);
    expect(g("show", ":src/b.rs")).toBe(indexBlob);
    expect(g("status", "--porcelain")).toBe(" M docs/guide.md\nM  src/b.rs\n?? fresh.txt\n");
    expect(g("log", "--oneline").trim().split("\n")).toHaveLength(2);
  });

  it("commits selected hunks only and leaves the rest as unstaged changes", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "TWENTY-EIGHT\n"));
    const h = await hunksOf("src/a.rs");
    expect(h).toHaveLength(2);
    const p = await plan([{ message: "fix(src): correct line three", files: [{ path: "src/a.rs", hunks: [h[0]!.id] }] }]);
    await run("git_commit_apply", p);
    expect(g("show", "HEAD:src/a.rs")).toBe(lines(30).replace("line 3\n", "THREE\n"));
    expect(readFileSync(join(repo, "src/a.rs"), "utf8")).toBe(lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "TWENTY-EIGHT\n"));
    expect(g("status", "--porcelain")).toBe(" M src/a.rs\n");
    expect((await hunksOf("src/a.rs")).map((x) => x.id)).toEqual([h[1]!.id]);
  });

  it("creates several commits in dependency order, including a new file and a deletion", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("tests/a.test.ts", "test\nmore\n");
    write("src/new.rs", "pub fn f() {}\n");
    rmSync(join(repo, "src/b.rs"));
    const p = await plan([
      { message: "test(tests): cover the new function", files: [{ path: "tests/a.test.ts" }], dependsOn: [2] },
      { message: "feat(src): add the function and drop b", files: [{ path: "src/new.rs" }, { path: "src/b.rs" }, { path: "src/a.rs" }] },
    ]);
    const r = sc(await run("git_commit_apply", p));
    expect((r["commits"] as { group: number }[]).map((x) => x.group)).toEqual([2, 1]);
    expect(g("log", "--format=%s").trim().split("\n")).toEqual(["test(tests): cover the new function", "feat(src): add the function and drop b", "chore: seed"]);
    expect(g("status", "--porcelain")).toBe("");
    expect(g("ls-files").split("\n")).toContain("src/new.rs");
    expect(g("ls-files").split("\n")).not.toContain("src/b.rs");
  });

  it("refuses when the index, HEAD or the file changed after planning, and changes nothing", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    write("src/b.rs", lines(5) + "late\n");
    g("add", "src/b.rs");
    const head = g("rev-parse", "HEAD");
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("changed since the plan") });
    expect(g("rev-parse", "HEAD")).toBe(head);
    // the plan is gone: a retry cannot run it blind
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "InvalidRequest" });
    // a hunk that changed no longer applies
    g("reset", "-q");
    const h = await hunksOf("src/a.rs");
    const q = await plan([{ message: "fix(src): selected", files: [{ path: "src/a.rs", hunks: [h[0]!.id] }] }]);
    write("src/a.rs", lines(30).replace("line 3\n", "OTHER\n"));
    await expect(run("git_commit_apply", q)).rejects.toMatchObject({ code: "Conflict" });
    expect(g("rev-parse", "HEAD")).toBe(head);
  });

  it("binds plans to their caller and activation and checks the digest", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    await expect(run("git_commit_apply", p, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("git_commit_apply", p, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("git_commit_apply", { ...p, planDigest: "0".repeat(16) })).rejects.toMatchObject({ code: "Conflict" });
    expect(g("log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("runs the user's hooks: a failing pre-commit hook stops the commit and leaves everything as it was", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("src/b.rs", lines(5) + "user staged\n");
    g("add", "src/b.rs");
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\necho rejected by hook >&2\nexit 1\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    const head = g("rev-parse", "HEAD");
    const index = g("ls-files", "-s");
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("refused") });
    expect(g("rev-parse", "HEAD")).toBe(head);
    expect(g("ls-files", "-s")).toBe(index);
    expect(existsSync(join(repo, ".git/index.lock"))).toBe(false);
  });

  it("reports the commit that exists when the call is cancelled during a slow post-commit hook", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const flag = join(base, "hook-started");
    rmSync(flag, { force: true });
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/post-commit"), `#!/bin/sh\necho x > '${flag.replace(/\\/g, "/")}'\nsleep 30\n`);
    chmodSync(join(repo, ".git/hooks/post-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    const stop = new AbortController();
    const started = Date.now();
    const call = CATALOG["git_commit_apply"]!.run(p, { ...ctx(), signal: stop.signal }, env("git_commit_apply"));
    const watch = setInterval(() => { if (existsSync(flag)) stop.abort(); }, 20);
    const failed = await call.then(() => undefined, (e: Error) => e).finally(() => clearInterval(watch));
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(failed).toMatchObject({ code: "Conflict" });
    expect(failed!.message).toContain(g("rev-parse", "HEAD").slice(0, 10));
    expect(failed!.message).toContain("its commit was created");
    expect(g("log", "--format=%s").trim().split("\n")).toEqual(["feat(src): change line three", "chore: seed"]);
    expect(g("status", "--porcelain")).toBe("");
  });

  it("plans and commits hundreds of files with long names", async () => {
    g("config", "core.longpaths", "true");
    const names = Array.from({ length: 600 }, (_, i) => `many/${"d".repeat(120)}/${"e".repeat(120)}/${"f".repeat(100)}${i}.rs`);
    for (const n of names) write(n, "fn x() {}\n");
    const p = await plan([0, 1, 2].map((k) => ({ message: `feat(many): add files of set ${"abc"[k]!}`, files: names.slice(k * 200, k * 200 + 200).map((path) => ({ path })) })));
    expect(sc(await run("git_commit_apply", p))).toMatchObject({ applied: true, userIndexRefreshed: true });
    expect(g("status", "--porcelain")).toBe("");
  }, 180_000);

  it("lets a hook use git diff as the user would", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\ngit diff --cached | grep -q THREE\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    expect(sc(await run("git_commit_apply", p))["applied"]).toBe(true);
  });

  it("reports the commits that exist when a later group fails, and never retries or amends", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("tests/a.test.ts", "test\nmore\n");
    const p = await plan([
      { message: "feat(src): change line three", files: [{ path: "src/a.rs" }] },
      { message: "test(tests): cover it", files: [{ path: "tests/a.test.ts" }], dependsOn: [1] },
    ]);
    // the second group's file is reverted behind the plan's back, so group 2 stages nothing
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/pre-commit"), process.platform === "win32" ? "#!/bin/sh\ngit checkout -- tests/a.test.ts 2>/dev/null\nexit 0\n" : "#!/bin/sh\ngit checkout -- tests/a.test.ts 2>/dev/null\nexit 0\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const head = g("rev-parse", "HEAD");
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringMatching(/commit 2 of 2.*Commits created before the failure: [0-9a-f]{10} \(group 1\).*Nothing was amended, reset or retried/) });
    expect(g("log", "--oneline").trim().split("\n")).toHaveLength(2);
    expect(g("rev-parse", "HEAD~1")).toBe(head);
  });

  it("links test runs as evidence without calling the commit independently tested", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const t = sc(await CATALOG["test_run"]!.run({ shell: "native", command: `"${process.execPath}" -e "process.exit(0)"` }, ctx(), { ...env("test_run"), args: {} }));
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }], evidence: [t["runId"]] }]);
    const r = sc(await run("git_commit_apply", p));
    const c0 = (r["commits"] as { independentlyTested: boolean; evidence: { runId: string; state: string; exitCode: number }[] }[])[0]!;
    expect(c0.independentlyTested).toBe(false);
    expect(c0.evidence[0]).toMatchObject({ runId: t["runId"], state: "exited", exitCode: 0 });
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 5\n", "FIVE\n"));
    const bad = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): five", files: [{ path: "src/a.rs" }], evidence: ["proc-bogus"] }] }));
    expect((bad["problems"] as { code: string }[]).map((x) => x.code)).toContain("evidence");
  }, 30_000);

  it("refuses content that changed after the plan although HEAD and the index did not: whole files, new files and modes", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("fresh.txt", "approved\n");
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }, { path: "fresh.txt" }] }]);
    const head = g("rev-parse", "HEAD");
    write("fresh.txt", "swapped after approval\n");
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("files changed after the plan was approved: fresh.txt") });
    expect(g("rev-parse", "HEAD")).toBe(head);
    expect(g("diff", "--cached", "--name-only")).toBe("");
    // the same edit, undone, makes an equal plan applicable again
    write("fresh.txt", "approved\n");
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const again = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }, { path: "fresh.txt" }] }]);
    const done = sc(await run("git_commit_apply", again));
    expect(done["applied"]).toBe(true);
    expect(g("show", "HEAD:fresh.txt")).toBe("approved\n");
  });

  it.skipIf(process.platform === "win32")("refuses a mode change after the plan", async () => {
    write("src/b.rs", lines(5) + "more\n");
    const p = await plan([{ message: "feat(src): extend b", files: [{ path: "src/b.rs" }] }]);
    chmodSync(join(repo, "src/b.rs"), 0o755);
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("src/b.rs") });
  });

  it("detects a hook that changes what is committed", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\necho injected >> src/a.rs\ngit add src/a.rs\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("does not match the approved plan") });
  });

  it("never overwrites a change another Git client made to the index during the apply", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    write("src/b.rs", lines(5) + "concurrent\n");
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    // another Git client stages src/b.rs in the user's real index while the commit runs
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\nunset GIT_INDEX_FILE\ngit add src/b.rs\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    const r = sc(await run("git_commit_apply", p));
    expect(r["userIndexRefreshed"]).toBe(false);
    expect(String(r["userIndexNote"])).toContain("changed by someone else");
    expect(g("diff", "--cached", "--name-only").split("\n")).toContain("src/b.rs");
    expect(g("show", "HEAD:src/b.rs")).toBe(lines(5));
  });

  it("leaves the index alone while another process holds its lock and says so", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\ntouch .git/index.lock\n");
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }]);
    const r = sc(await run("git_commit_apply", p));
    expect(r["userIndexRefreshed"]).toBe(false);
    expect(String(r["userIndexNote"])).toContain("lock");
    expect(existsSync(join(repo, ".git/index.lock"))).toBe(true);
    rmSync(join(repo, ".git/index.lock"));
  });

  it("accepts only finished, passing test runs of the content being committed", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const node = (js: string): string => `"${process.execPath}" -e "${js}"`;
    const run1 = async (command: string, wait = true): Promise<string> => sc(await CATALOG["test_run"]!.run({ shell: "native", command, wait }, ctx(), { ...env("test_run"), args: {} }))["runId"] as string;
    const codes = async (evidence: string[]): Promise<string[]> => ((sc(await run("git_commit_plan", { groups: [{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }], evidence }] }))["problems"] as { code: string }[] | undefined) ?? []).map((x) => x.code);
    const failed = await run1(node("process.exit(1)"));
    expect(await codes([failed])).toEqual(["evidence-failed"]);
    const running = await run1(node("setTimeout(()=>{},30000)"), false);
    expect(await codes([running])).toEqual(["evidence-running"]);
    await CATALOG["test_cancel"]!.run({ runId: running }, ctx(), { ...env("test_cancel"), args: {} });
    const passing = await run1(node("process.exit(0)"));
    expect(await codes([passing])).toEqual([]);
    // the tree moved on after the run: the pass says nothing about what would now be committed
    write("tests/a.test.ts", "test\nedited after the run\n");
    expect(await codes([passing])).toEqual(["evidence-stale"]);
    // and a plan whose tree moves after approval is refused at apply
    const fresh = await run1(node("process.exit(0)"));
    const p = await plan([{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }], evidence: [fresh] }]);
    write("docs/guide.md", "# Guide\nedited after the plan\n");
    await expect(run("git_commit_apply", p)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("linked test runs no longer describe it") });
  }, 60_000);
});

describe("exact content", () => {
  type Row = Record<string, unknown>;
  const commit = async (groups: unknown[], extra: Record<string, unknown> = {}): Promise<Row> => {
    const p = sc(await run("git_commit_plan", { groups, ...extra }));
    expect(p["valid"], JSON.stringify(p["problems"])).toBe(true);
    return sc(await run("git_commit_apply", { planId: p["planId"] }));
  };
  const codes = async (groups: unknown[], extra: Record<string, unknown> = {}): Promise<string[]> => ((sc(await run("git_commit_plan", { groups, ...extra }))["problems"] as { code: string }[] | undefined) ?? []).map((x) => x.code);
  const blob = (rev: string): Buffer => execFileSync("git", ["cat-file", "blob", rev], { cwd: repo });
  const seed = (p: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), content);
    g("add", "--", p);
    g("commit", "-q", "-m", "chore: more seed");
  };
  const by = (path: string, ...hunks: string[]): unknown => ({ path, hunks });

  it("puts a hunk in repeated text at its own line when an earlier hunk is left out", async () => {
    const rows = Array.from({ length: 8 }, () => Array.from({ length: 10 }, (_, i) => `row ${i + 1}\n`)).flat();
    seed("src/table.rs", rows.join(""));
    const expected = rows.map((r, i) => (i === 24 ? "CHANGED\n" : r)).join("");
    write("src/table.rs", "added\n".repeat(10) + expected);
    const h = await hunksOf("src/table.rs");
    expect(h).toHaveLength(2);
    await commit([{ message: "fix(src): change one row", files: [by("src/table.rs", h[1]!.id)] }]);
    expect(blob("HEAD:src/table.rs").toString()).toBe(expected);
  });

  it.each([2, 3])("commits %i equal hunks in separate groups, each at its own place", async (n) => {
    seed("src/long.rs", lines(70));
    const at = [10, 30, 50].slice(0, n);
    const edited = (upTo: number): string => at.slice(0, upTo).reduce((t, l) => t.replace(`line ${l}\n`, `line ${l}\nequal\n`), lines(70));
    write("src/long.rs", edited(n));
    const h = await hunksOf("src/long.rs");
    expect(h).toHaveLength(n);
    await commit(h.map((x, i) => ({ message: `feat(src): insert number ${i + 1}`, files: [by("src/long.rs", x.id)], ...(i > 0 ? { dependsOn: [i] } : {}) })));
    for (let i = 1; i <= n; i++) expect(blob(`HEAD~${n - i}:src/long.rs`).toString()).toBe(edited(i));
    expect(g("status", "--porcelain")).toBe("");
  });

  it("commits hunks byte for byte: CRLF files, mixed line endings, a change of the line ending alone, bytes that are not UTF-8", async () => {
    const crlf = (t: string): string => t.replaceAll("\n", "\r\n");
    const cases: [string, Buffer, Buffer, Buffer][] = [
      ["crlf", ...[lines(30), lines(30).replace("line 3\n", "THREE\n"), lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "Z\n")].map((t) => Buffer.from(crlf(t)))] as [string, Buffer, Buffer, Buffer],
      ["mixed", Buffer.from(lines(30)), Buffer.from(lines(30).replace("line 3\n", "line 3\r\nnew\r\n")), Buffer.from(lines(30).replace("line 3\n", "line 3\r\nnew\r\n").replace("line 28\n", "Z\r\n"))],
      ["latin1", Buffer.from(lines(30)), Buffer.from(lines(30).replace("line 3\n", "caf\u00e9\n"), "latin1"), Buffer.from(lines(30).replace("line 3\n", "caf\u00e9\n").replace("line 28\n", "Z\n"), "latin1")],
    ];
    for (const [name, base, first, both] of cases) {
      const path = `src/${name}.rs`;
      seed(path, base);
      writeFileSync(join(repo, path), both);
      const h = await hunksOf(path);
      expect(h, name).toHaveLength(2);
      await commit([{ message: "fix(src): correct line three", files: [by(path, h[0]!.id)] }]);
      expect(blob(`HEAD:${path}`).equals(first), name).toBe(true);
      await commit([{ message: "fix(src): correct the end", files: [by(path, (await hunksOf(path))[0]!.id)] }]);
      expect(blob(`HEAD:${path}`).equals(both), name).toBe(true);
    }
  });

  it.each(["diff.noprefix=true", "diff.mnemonicPrefix=true", "diff.suppressBlankEmpty=true", "diff.context=0", "diff.interHunkContext=40", "diff.relative=true"])("commits by hunk whatever the user's diff settings are: %s", async (setting) => {
    const spaced = lines(30).replace("line 4\n", "\n");
    seed("src/a.rs", spaced);
    g("config", ...(setting.split("=") as [string, string]));
    write("src/a.rs", spaced.replace("line 3\n", "THREE\n").replace("line 28\n", "Z\n"));
    const h = await hunksOf("src/a.rs");
    expect(h).toHaveLength(2);
    await commit([{ message: "fix(src): correct line three", files: [by("src/a.rs", h[0]!.id)] }]);
    expect(blob("HEAD:src/a.rs").toString()).toBe(spaced.replace("line 3\n", "THREE\n"));
  });

  it("handles names with spaces and lists names the tools cannot address beside ordinary files", async () => {
    seed("src/my file.rs", lines(5));
    // such names cannot be created on every system, so they exist in the index and HEAD only and show as deleted
    g("config", "core.protectNTFS", "false");
    const odd = ["src/aux.rs", "src/a:b.rs", "src/what?.rs", "src/%41.rs"];
    for (const n of odd) g("update-index", "--add", "--cacheinfo", `100644,${g("rev-parse", "HEAD:src/b.rs").trim()},${n}`);
    g("commit", "-q", "-m", "chore: odd names");
    write("src/my file.rs", lines(5).replace("line 3\n", "THREE\n"));
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const files = sc(await run("git_hunks", {}))["files"] as { path: string; selectable: boolean; hunks: { id: string }[] }[];
    expect(files.filter((f) => f.selectable).map((f) => f.path).sort()).toEqual(["src/a.rs", "src/my file.rs"]);
    expect(files.filter((f) => !f.selectable).map((f) => f.path).sort()).toEqual([...odd].sort());
    const draft = sc(await run("git_draft", {}))["files"] as { path: string; blocked?: string }[];
    expect(draft.filter((f) => odd.includes(f.path)).map((f) => f.blocked ?? "")).toEqual(odd.map(() => expect.stringContaining("name")));
    expect(draft.find((f) => f.path === "src/my file.rs")?.blocked).toBeUndefined();
    await commit([{ message: "fix(src): correct line three", files: [by("src/my file.rs", files.find((f) => f.path === "src/my file.rs")!.hunks[0]!.id)] }]);
    expect(blob("HEAD:src/my file.rs").toString()).toBe(lines(5).replace("line 3\n", "THREE\n"));
  });

  it("works in a folder of a larger repository and shows nothing of the folders beside it", async () => {
    seed("pkg/src/a.rs", lines(30));
    seed("pkg/old.rs", "old\n");
    seed("other/private.rs", "sibling\n");
    write("other/private.rs", "sibling content\n");
    g("add", "other/private.rs");
    write("other/loose.rs", "x\n");
    write("pkg/src/a.rs", lines(30).replace("line 3\n", "THREE\n").replace("line 28\n", "<<<<<<< HEAD\n"));
    write("pkg/new.rs", "new\n");
    rmSync(join(repo, "pkg/old.rs"));
    const whole = roots;
    roots = [{ name: "pkg", uri: uriOf(join(repo, "pkg")), scheme: "file", authority: "", index: 0 }];
    try {
      const listed = sc(await run("git_hunks", {}));
      expect((listed["files"] as { path: string }[]).map((f) => f.path)).toEqual(["old.rs", "src/a.rs"]);
      expect(listed).toMatchObject({ untracked: ["new.rs"], userStaged: [] });
      const diff = await run("git_diff", {});
      expect(diff.content[0]).toMatchObject({ text: expect.stringContaining("+++ b/src/a.rs") });
      const status = sc(await run("git_status", {}));
      expect((status["entries"] as { path: string }[]).map((e) => e.path).sort()).toEqual(["new.rs", "old.rs", "src/a.rs"]);
      const review = sc(await run("review_diff", {}));
      expect(review["verdict"]).toBe("blocking");
      expect((review["findings"] as { path: string; stale: boolean }[])[0]).toMatchObject({ path: "src/a.rs", stale: false });
      const h = await hunksOf("src/a.rs");
      const done = await commit([{ message: "feat(pkg): change the package", files: [by("src/a.rs", h[0]!.id), { path: "new.rs" }, { path: "old.rs" }] }]);
      expect(done).toMatchObject({ userStagedPreserved: true, userIndexRefreshed: true });
      expect((done["commits"] as { paths: string[] }[])[0]!.paths.sort()).toEqual(["new.rs", "old.rs", "src/a.rs"]);
      expect(g("show", "--name-only", "--format=", "HEAD").trim().split("\n")).toEqual(["pkg/new.rs", "pkg/old.rs", "pkg/src/a.rs"]);
      expect(blob("HEAD:pkg/src/a.rs").toString()).toBe(lines(30).replace("line 3\n", "THREE\n"));
      expect(g("status", "--porcelain")).toBe("M  other/private.rs\n M pkg/src/a.rs\n?? other/loose.rs\n");
      const siblingCommit = g("log", "-1", "--format=%H", "--", "other/private.rs").trim();
      for (const r of [await run("git_show", { rev: siblingCommit }), diff]) expect(JSON.stringify(r)).not.toMatch(/sibling|private\.rs/);
    } finally {
      roots = whole;
    }
  });

  it("leaves credential files out of patches, names them, and masks secrets in the rest", async () => {
    const text = async (tool: string, args: Record<string, unknown> = {}): Promise<string> => JSON.stringify(await run(tool, args));
    const token = `ghp_${"a1B2".repeat(9)}`;
    seed("conf/.env", "NAME=committedvalue\n" + lines(20));
    const added = g("rev-parse", "HEAD").trim();
    write("conf/.env", "NAME=committedvalue\n" + lines(20).replace("line 6\n", "OTHER=editedvalue\n"));
    write("src/b.rs", `${lines(5)}${token}\n`);
    for (const shown of [await run("git_diff", {}), await run("git_diff", { paths: ["conf", "src"] })]) {
      expect(JSON.stringify(shown)).not.toMatch(/committedvalue|editedvalue/);
      expect(JSON.stringify(shown)).not.toContain(token);
      expect(JSON.stringify(shown.content)).toContain("+++ b/src/b.rs");
      expect(shown.structuredContent["withheld"]).toEqual(["conf/.env"]);
      expect(JSON.stringify(shown.content)).toContain("conf/.env");
    }
    expect(await text("git_hunks")).not.toMatch(/committedvalue|editedvalue/);
    expect(sc(await run("git_show", { rev: added }))["withheld"]).toEqual(["conf/.env"]);
    expect(await text("git_show", { rev: added })).not.toContain("committedvalue");
    // the content does not come back under another name of the object
    await expect(run("git_show", { rev: g("rev-parse", "HEAD:conf/.env").trim() })).rejects.toMatchObject({ code: "InvalidRequest" });
    // nor as the removed lines of a rename
    g("mv", "-f", "conf/.env", "conf/plain.txt");
    write("conf/plain.txt", lines(20));
    g("add", "-A", "conf");
    expect(await text("git_diff", { staged: true })).not.toMatch(/committedvalue|editedvalue/);
    g("commit", "-q", "-m", "chore: rename", "--", "conf");
    expect(await text("git_show")).not.toMatch(/committedvalue|editedvalue/);
  });

  it("works with an index whose listing is larger than the output limit of a command", async () => {
    const id = g("rev-parse", "HEAD:src/b.rs").trim();
    const names = Array.from({ length: 19_000 }, (_, i) => `many/${String(i).padStart(6, "0")}${"x".repeat(190)}`);
    const input = (rows: string[]): { cwd: string; input: string } => ({ cwd: repo, input: rows.map((r) => `${r}\0`).join("") });
    execFileSync("git", ["update-index", "-z", "--index-info"], input(names.map((n) => `100644 ${id}\t${n}`)));
    g("commit", "-q", "-m", "chore: many files");
    execFileSync("git", ["update-index", "-z", "--skip-worktree", "--stdin"], input(names));
    expect(execFileSync("git", ["ls-files", "-s", "-z"], { cwd: repo, maxBuffer: 64 << 20 }).length).toBeGreaterThan(4_194_304);
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const h = await hunksOf("src/a.rs");
    expect(sc(await run("git_draft", { paths: ["src"] }))["draftId"]).toBeDefined();
    expect(sc(await run("review_diff", {}))["reviewId"]).toBeDefined();
    await commit([{ message: "fix(src): correct line three", files: [by("src/a.rs", h[0]!.id)] }]);
    expect(blob("HEAD:src/a.rs").toString()).toBe(lines(30).replace("line 3\n", "THREE\n"));
  });

  it("leaves no staged version behind that would take the commit back", async () => {
    const one = lines(30).replace("line 3\n", "THREE\n");
    const both = one.replace("line 28\n", "Z\n");
    const stage = (staged: string, disk: string): void => { write("src/a.rs", staged); g("add", "src/a.rs"); write("src/a.rs", disk); };
    // the whole file, edited again after it was staged
    stage(one, both);
    const done = await commit([{ message: "feat(src): change two lines", files: [{ path: "src/a.rs" }] }], { includeStaged: true });
    expect(done).toMatchObject({ userIndexRefreshed: true });
    expect(g("diff", "--cached")).toBe("");
    expect(blob("HEAD:src/a.rs").toString()).toBe(both);
    // by hunks: the first hunk is staged, the second one is chosen
    g("reset", "-q", "--hard", "HEAD~1");
    stage(one, both);
    const h = await hunksOf("src/a.rs");
    expect(await codes([{ message: "feat(src): change the end", files: [by("src/a.rs", h[1]!.id)] }], { includeStaged: true })).toEqual(["prestaged-differs"]);
    // choosing exactly what is staged leaves nothing staged
    await commit([{ message: "feat(src): change line three", files: [by("src/a.rs", h[0]!.id)] }], { includeStaged: true });
    expect(g("diff", "--cached")).toBe("");
    expect(blob("HEAD:src/a.rs").toString()).toBe(one);
    // a fully staged file keeps the rest staged
    g("reset", "-q", "--hard", "HEAD~1");
    stage(both, both);
    const kept = await commit([{ message: "feat(src): change line three", files: [by("src/a.rs", h[0]!.id)] }], { includeStaged: true });
    expect(kept).toMatchObject({ userStagedPreserved: true });
    expect(blob(":src/a.rs").toString()).toBe(both);
    expect(blob("HEAD:src/a.rs").toString()).toBe(one);
  });

  it("follows a file that became a folder and a folder that became a file", async () => {
    seed("src/x", "file\n");
    seed("src/y/inner.rs", "inner\n");
    rmSync(join(repo, "src/x"));
    write("src/x/now.rs", "folder\n");
    rmSync(join(repo, "src/y"), { recursive: true });
    write("src/y", "file\n");
    await commit([{ message: "refactor(src): swap files and folders", files: [{ path: "src/x/now.rs" }, { path: "src/x" }, { path: "src/y" }, { path: "src/y/inner.rs" }] }]);
    expect(g("ls-tree", "-r", "--name-only", "HEAD", "src").trim().split("\n")).toEqual(["src/a.rs", "src/b.rs", "src/x/now.rs", "src/y"]);
    expect(g("status", "--porcelain")).toBe("");
  });
});

describe("conflict resolution", () => {
  const conflict = (): void => {
    write("src/c.txt", "start\ncommon\nend\n");
    g("add", "."); g("commit", "-q", "-m", "chore: add c");
    g("checkout", "-q", "-b", "feature");
    write("src/c.txt", "start\nfeature side\nend\n");
    g("commit", "-q", "-am", "feat(c): feature change");
    g("checkout", "-q", "main");
    write("src/c.txt", "start\nmain side\nend\n");
    g("commit", "-q", "-am", "feat(c): main change");
    try { g("merge", "feature"); } catch { /* the conflict is the point */ }
  };

  it("lists the conflict and resolves one region through a previewed proposal, leaving the other side unapproved", async () => {
    conflict();
    const r = sc(await run("git_conflicts", {}));
    expect(r).toMatchObject({ count: 1, files: [{ path: "src/c.txt", kind: "both modified", stages: { base: true, ours: true, theirs: true }, regionCount: 1 }] });
    const before = readFileSync(join(repo, "src/c.txt"), "utf8");
    const pv = sc(await run("git_resolve_preview", { path: "src/c.txt", region: 1, choice: "theirs" }));
    expect(pv["kind"]).toBe("conflict");
    expect(readFileSync(join(repo, "src/c.txt"), "utf8")).toBe(before);
    await run("edit_apply", { proposalId: pv["proposalId"] });
    expect(readFileSync(join(repo, "src/c.txt"), "utf8")).toBe("start\nfeature side\nend\n");
    await expect(run("git_resolve_preview", { path: "src/c.txt", region: 1, choice: "ours" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("git_resolve_preview", { path: "src/c.txt", region: 2, choice: "ours" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("names what each side did when both renamed the same file", async () => {
    g("checkout", "-q", "-b", "feature");
    g("mv", "src/a.rs", "src/theirs.rs"); g("commit", "-q", "-m", "refactor(src): rename one way");
    g("checkout", "-q", "main");
    g("mv", "src/a.rs", "src/ours.rs"); g("commit", "-q", "-m", "refactor(src): rename the other way");
    try { g("merge", "feature"); } catch { /* the conflict is the point */ }
    const files = sc(await run("git_conflicts", {}))["files"] as { path: string; kind: string }[];
    expect(Object.fromEntries(files.map((f) => [f.path, f.kind]))).toEqual({ "src/a.rs": "both deleted", "src/ours.rs": "added by us", "src/theirs.rs": "added by them" });
  });

  it("keeps both sides on request, refuses base text that is not there and credential files, and blocks planning mid-merge", async () => {
    conflict();
    const pv = sc(await run("git_resolve_preview", { path: "src/c.txt", region: 1, choice: "both" }));
    await run("edit_apply", { proposalId: pv["proposalId"] });
    expect(readFileSync(join(repo, "src/c.txt"), "utf8")).toBe("start\nmain side\nfeature side\nend\n");
    conflict2();
    await expect(run("git_resolve_preview", { path: "src/c.txt", region: 1, choice: "base" })).rejects.toMatchObject({ message: expect.stringContaining("no base text") });
    await expect(run("git_resolve_preview", { path: ".env", region: 1, choice: "ours" })).rejects.toThrow();
    function conflict2(): void { writeFileSync(join(repo, "src/c.txt"), "<<<<<<< HEAD\nmain\n=======\nother\n>>>>>>> x\n"); }
    const plan2 = sc(await run("git_commit_plan", { groups: [{ message: "fix(src): resolve", files: [{ path: "src/c.txt" }] }] }));
    expect((plan2["problems"] as { code: string }[]).map((x) => x.code)).toContain("in-progress");
  });
});

describe("approval details", () => {
  it("describes a stored plan for the user and notices when the repository moved", async () => {
    write("src/a.rs", lines(30).replace("line 3\n", "THREE\n"));
    const r = sc(await run("git_commit_plan", { groups: [{ message: "feat(src): change line three", files: [{ path: "src/a.rs" }] }] }));
    const fresh = await planDetail(ctx(), r["planId"] as string);
    expect(fresh.stale).toBe(false);
    expect(fresh.text).toContain("1. feat(src): change line three");
    expect(fresh.text).toContain("Hooks run. Nothing is pushed.");
    g("add", "src/b.rs"); // any index change makes the plan stale
    write("src/b.rs", lines(5) + "x\n");
    g("add", "src/b.rs");
    const moved = await planDetail(ctx(), r["planId"] as string);
    expect(moved.stale).toBe(true);
    expect(moved.text).toContain("STALE");
    expect((await planDetail(ctx(), "plan-gone")).stale).toBe(true);
  });
});
