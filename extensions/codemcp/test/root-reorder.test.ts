// Folders are reordered or closed between the call that creates a host record and the call that uses it: the record must
// reach the folder it was made for, or be refused. Real Git repositories with identical content, the real commit engine,
// real processes and the real shell worker; only the editor and `vscode` are doubles.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";

const editorUi = vi.hoisted(() => ({ folders: [] as { uri: unknown }[], opened: [] as string[] }));
vi.mock("vscode", () => {
  const uri = (s: string) => ({ scheme: new URL(s).protocol.slice(0, -1), authority: new URL(s).host, toString: () => s });
  return {
    Uri: { parse: uri, joinPath: (base: { toString(): string }, ...segs: string[]) => uri(`${base.toString()}/${segs.join("/")}`) },
    workspace: { get workspaceFolders() { return editorUi.folders; } },
    extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => ({ toGitUri: (u: unknown) => u }) }) }) },
    commands: { executeCommand: async (_c: string, _left: unknown, right: { toString(): string }) => void editorUi.opened.push(right.toString()) },
    window: {},
  };
});

import { openChangeDiff } from "../src/ui/change-diff.js";
import { changeKey } from "../src/ui/presentation/wire-ids.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal, journalled } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore, vcsOf } from "../src/workspace/gitops.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ShellSessionStore } from "../src/workspace/shell-sessions.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-reorder-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;
const worker = join(here, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");

const base = mkdtempSync(join(tmpdir(), "cm-reorder-"));
let n = 0;
let dirA: string;
let dirB: string;
let a: WorkspaceRoot;
let b: WorkspaceRoot;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const ed = fakeEditor(open);
const journal = new ChangeJournal();
const drafts = new GitDraftStore();
const plans = new CommitPlanStore();
const processes = new ProcessSupervisor();
const reviews = new ReviewStore();
const shellSessions = new ShellSessionStore();

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });
const folder = (dir: string, index: number): WorkspaceRoot => ({ name: `r${index}`, uri: uriOf(dir), scheme: "file", authority: "", index });
/** The folder list as VS Code would now give it: indexes follow the order. */
const list = (...folders: WorkspaceRoot[]): void => {
  roots = folders.map((r, index) => ({ ...r, index }));
};

const run = (tool: string, args: Record<string, unknown> = {}) => {
  const env: ExecutionEnvelope = { requestId: "r", operationId: `op-${++n}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 };
  const files = nodeFileAccess(open);
  const c: ToolCtx = { files, editor: journalled(ed, files, roots, journal, env, () => true), roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), agents: () => undefined, home: undefined, proposals: new ProposalStore(), changes: journal, drafts, commitPlans: plans, reviews, experiments: new ExperimentStore(), processes, debug: new DebugRegistry(ed.debug), vcs: vcsOf(native), edit: editOf(native), ...(existsSync(worker) ? { shellWorker: worker, shellSessions } : {}) };
  return CATALOG[tool]!.run(args, c, env);
};
const sc = async (tool: string, args: Record<string, unknown> = {}) => (await run(tool, args)).structuredContent;
const edit = () => run("edit_file", { path: "a.ts", edits: [{ oldText: "one", newText: "two" }], save: true });
const commits = (dir: string): string[] => git(dir, "log", "--format=%s").trim().split("\n");
const planA = async (): Promise<string> => {
  writeFileSync(join(dirA, "a.ts"), "changed\n");
  writeFileSync(join(dirB, "a.ts"), "changed\n");
  const plan = await sc("git_commit_plan", { root: 0, groups: [{ message: "fix: change", files: [{ path: "a.ts" }] }] });
  expect(plan["valid"], JSON.stringify(plan["problems"])).toBe(true);
  return plan["planId"] as string;
};

beforeEach(() => {
  const pair = join(base, String(++n));
  dirA = join(pair, "a");
  dirB = join(pair, "b");
  mkdirSync(dirA, { recursive: true });
  git(dirA, "init", "-q", "-b", "main", "--template=");
  git(dirA, "config", "user.email", "t@example.com");
  git(dirA, "config", "user.name", "Tester");
  git(dirA, "config", "core.autocrlf", "false");
  // No auto maintenance: it runs detached after a commit (not on Windows) and removes objects/maintenance.lock under cpSync.
  git(dirA, "config", "maintenance.auto", "false");
  writeFileSync(join(dirA, "a.ts"), "one\n");
  writeFileSync(join(dirA, ".gitignore"), "report.tap\n"); // a run's report must not change the revision it is evidence for
  git(dirA, "add", ".");
  git(dirA, "commit", "-q", "-m", "chore: seed");
  cpSync(dirA, dirB, { recursive: true }); // same HEAD, same index, same content
  a = folder(dirA, 0);
  b = folder(dirB, 1);
  list(a, b);
  open.clear();
  journal.clear();
  plans.clear();
  drafts.clear();
  editorUi.opened.length = 0;
});
afterAll(async () => {
  await shellSessions.closeAll();
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* a native handle may still hold a file */ }
});

describe("a record follows its folder, not its index", () => {
  it("applies a commit plan to the planned folder after the folders are reordered", async () => {
    const planId = await planA();
    list(b, a);
    await expect(run("git_commit_apply", { planId, root: 0 })).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("git_commit_apply", { planId });
    expect(commits(dirA)).toEqual(["fix: change", "chore: seed"]);
    expect(commits(dirB)).toEqual(["chore: seed"]);
  });

  it("refuses a plan whose folder is closed, or now holds another checkout with the same content", async () => {
    const closed = await planA();
    list(b);
    await expect(run("git_commit_apply", { planId: closed })).rejects.toMatchObject({ code: "WorkspaceChanged" });
    list(a, b);
    const moved = await planA();
    renameSync(join(dirA, ".git"), join(dirA, "..", "moved.git"));
    writeFileSync(join(dirA, ".git"), "gitdir: ../moved.git\n");
    await expect(run("git_commit_apply", { planId: moved })).rejects.toMatchObject({ code: "Conflict" });
    expect(commits(dirA)).toEqual(["chore: seed"]);
    expect(commits(dirB)).toEqual(["chore: seed"]);
  });

  it("plans a draft against the drafted folder after a reorder and refuses it once that folder is closed", async () => {
    await edit();
    writeFileSync(join(dirB, "a.ts"), "two\n");
    const { draftId } = await sc("git_draft", { root: 0 });
    list(b, a);
    await expect(run("git_commit_plan", { draftId, root: 0, message: "fix: x" })).rejects.toMatchObject({ code: "InvalidRequest" });
    const plan = await sc("git_commit_plan", { draftId, message: "fix: x" });
    expect(plan["valid"], JSON.stringify(plan["problems"])).toBe(true);
    await run("git_commit_apply", { planId: plan["planId"] });
    expect(commits(dirA)).toEqual(["fix: x", "chore: seed"]);
    expect(commits(dirB)).toEqual(["chore: seed"]);
    list(b);
    await expect(run("git_commit_plan", { draftId, message: "fix: y" })).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });

  it("reads a run's report from the folder it ran in and binds its evidence to that folder", async () => {
    writeFileSync(join(dirA, "report.js"), "require('fs').writeFileSync('report.tap', 'ok 1 - from the run\\n1..1\\n')");
    cpSync(join(dirA, "report.js"), join(dirB, "report.js"));
    const { runId } = await sc("test_run", { root: 0, command: "node report.js", shell: "native", report: { format: "tap", path: "report.tap" } });
    list(b, a);
    writeFileSync(join(dirB, "report.tap"), "not ok 1 - from the other folder\n1..1\n");
    expect(await sc("test_status", { runId })).toMatchObject({ state: "passed", counts: { passed: 1, failed: 0 } });
    const groups = [{ message: "chore: add the report script", files: [{ path: "report.js" }], evidence: [runId] }];
    expect((await sc("git_commit_plan", { root: 0, groups }))["problems"]).toContainEqual(expect.objectContaining({ code: "evidence-unbound" }));
    expect((await sc("git_commit_plan", { root: 1, groups }))["problems"] ?? []).toEqual([]);
  });

  it("refuses to read a report once the folder of the run is closed", async () => {
    const { runId } = await sc("test_run", { root: 0, command: "node -e 0", shell: "native", wait: false, report: { format: "tap", path: "report.tap" } });
    list(b);
    await vi.waitFor(async () => expect(run("test_status", { runId })).rejects.toMatchObject({ code: "WorkspaceChanged" }), { timeout: 30_000 });
  });

  it.skipIf(!existsSync(worker))("keeps a shell session with its folder", async () => {
    const cell = async (root: number, command: string): Promise<string> => (await run("run_command", { root, command, shell: "embedded", session: "s" })).content.map((x) => (x.type === "text" ? x.text : "")).join("");
    await cell(0, "marker=from-a");
    list(b, a);
    expect(await cell(0, 'echo "[${marker:-unset}]"')).toContain("[unset]");
    expect(await cell(1, 'echo "[${marker:-unset}]"')).toContain("[from-a]");
  });

  it("opens a recorded change's diff in the recorded folder, and refuses it once that folder is closed", async () => {
    await edit();
    expect(await sc("changes_list")).toMatchObject({ changes: [{ files: [{ root: 0 }] }] });
    const ref = changeKey({ rootUri: a.uri, path: "a.ts" });
    editorUi.folders = [b, a].map((r) => ({ uri: { toString: () => r.uri, scheme: r.scheme, authority: "" } }));
    await openChangeDiff(ref);
    expect(editorUi.opened).toEqual([`${a.uri}/a.ts`]);
    list(b, a);
    expect(await sc("changes_list")).toMatchObject({ changes: [{ files: [{ root: 1 }] }] });
    expect((await sc("changes_list", { root: 0, path: "a.ts" }))["count"]).toBe(0);
    editorUi.folders = editorUi.folders.slice(0, 1);
    await expect(openChangeDiff(ref)).rejects.toThrow();
    list(b);
    expect((await sc("changes_list", {}))["count"]).toBe(0);
    expect(editorUi.opened).toHaveLength(1);
    expect(readFileSync(join(dirB, "a.ts"), "utf8")).toBe("one\n");
  });

  it("checks a review against the reviewed folder after a reorder and refuses it once closed", async () => {
    writeFileSync(join(dirA, "a.ts"), "debugger;\n");
    const { reviewId } = await sc("review_diff", { root: 0 });
    list(b, a);
    expect(await sc("review_status", { reviewId })).toMatchObject({ findings: [{ path: "a.ts", stale: false }] });
    list(b);
    await expect(run("review_status", { reviewId })).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });
});
