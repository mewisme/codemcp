// Change journal, line attribution and agent-aware drafts on real Git repositories with the real native module and the
// real alternate-index commit engine. Only the editor is a labelled double (fake-editor).
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal, align, journalled } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore, addedLinesByHunk, classify } from "../src/workspace/drafts.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore, vcsOf } from "../src/workspace/gitops.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-changes-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;

let base: string;
let repo: string;
let template: string;
let roots: WorkspaceRoot[];
let generation = 1;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const ed = fakeEditor(open);
const journal = new ChangeJournal();
const drafts = new GitDraftStore();
const plans = new CommitPlanStore();
const proposals = new ProposalStore();
const processes = new ProcessSupervisor();

interface Who { caller: string; agent?: { id: string; attempt: number } }
const envFor = (tool: string, w: Who, args: Record<string, unknown>): ExecutionEnvelope => ({
  requestId: "r", operationId: `op-${Math.random().toString(36).slice(2)}`, callerId: w.caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation,
  tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 120_000,
  ...(w.agent ? { agentId: w.agent.id, attemptGeneration: w.agent.attempt } : {}),
});
const run = (tool: string, w: Who, args: Record<string, unknown> = {}, live: () => boolean = () => true) => {
  const env = envFor(tool, w, args);
  const files = nodeFileAccess(open);
  const c: ToolCtx = { files, editor: journalled(ed, files, roots, journal, env, live), roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals, changes: journal, drafts, commitPlans: plans, reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(ed.debug), vcs: vcsOf(native), edit: editOf(native) };
  return CATALOG[tool]!.run(args, c, env);
};
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const write = (p: string, s: string): void => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
const alice: Who = { caller: "alice" };
const bob: Who = { caller: "bob" };
const edit = (w: Who, path: string, oldText: string, newText: string, save = true) => run("edit_file", w, { path, edits: [{ oldText, newText }], save });
interface DraftOut { draftId: string; files: { path: string; selected: boolean; blocked?: string; hunks: { id: string; attribution: string; selected: boolean; reason?: string }[]; attribution: string }[]; stale: boolean; staleReason?: string }
const draft = async (w: Who = alice): Promise<DraftOut> => sc(await run("git_draft", w, {})) as unknown as DraftOut;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-changes-"));
  repo = join(base, "repo");
  template = join(base, "template");
  mkdirSync(template);
  const tg = (...a: string[]): string => execFileSync("git", a, { cwd: template, encoding: "utf8" });
  tg("init", "-q", "-b", "main", "--template=");
  tg("config", "user.email", "t@example.com");
  tg("config", "user.name", "Tester");
  tg("config", "core.autocrlf", "false");
  for (const [p, s] of [["src/a.rs", lines(40)], ["src/b.rs", lines(8)], ["docs/guide.md", "# Guide\n"]] as const) { mkdirSync(dirname(join(template, p)), { recursive: true }); writeFileSync(join(template, p), s); }
  tg("add", ".");
  tg("commit", "-q", "-m", "chore: seed");
  mkdirSync(repo);
  roots = [{ name: "r0", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* native may hold files */ } });
beforeEach(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  for (let attempt = 0; ; attempt++) {
    try { cpSync(template, repo, { recursive: true }); break; } catch (e) {
      if (attempt >= 4 || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
  open.clear();
  plans.clear();
  drafts.clear();
  journal.clear();
  ed.diverge.clear();
  ed.refuseSave.clear();
  ed.formatOnSave = undefined;
  generation = 1;
});

describe("format on save", () => {
  it("a draft preselects the caller's lines and not those a formatter changed", async () => {
    write("src/f.rs", lines(40).replace("line 30\n", "line 30   \n"));
    g("add", ".");
    g("commit", "-qm", "chore: untidy");
    ed.formatOnSave = (t) => t.replace(/ +$/gm, "");
    try {
      const out = sc(await edit(alice, "src/f.rs", "line 3\n", "mine\n"));
      expect(out).toMatchObject({ verified: true, saved: true, changedOnSave: true });
      expect(out["revisionAfter"]).toBe(sc(await run("read_file", alice, { path: "src/f.rs" }))["revision"]);
    } finally {
      ed.formatOnSave = undefined;
    }
    const f = (await draft()).files.find((x) => x.path === "src/f.rs")!;
    expect(f.hunks.map((h) => [h.attribution, h.selected])).toEqual([["own", true], ["unattributed", false]]);
    const rec = (sc(await run("changes_list", alice, {}))["changes"] as { evidence: string; files: { added: number; removed: number }[] }[])[0]!;
    expect(rec).toMatchObject({ evidence: "verified", files: [{ added: 1, removed: 1 }] });
  });
});

describe("alignment and classification", () => {
  it("matches lines in order and leaves new and changed lines unmatched", () => {
    expect(Array.from(align(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]))).toEqual([0, -1, 2, 3, -1]);
    expect(Array.from(align([], ["a"]))).toEqual([-1]);
    expect(Array.from(align(["a", "a"], ["a", "a", "a"]))).toEqual([0, 1, -1]);
  });

  it("parses added line numbers per hunk from a unified diff", () => {
    const d = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,4 @@\n a\n+b\n c\n d\n@@ -10,2 +11,2 @@\n-q\n+r\n s\n";
    expect(addedLinesByHunk(d).get("x")).toEqual([[2], [11]]);
    const named = (n: string): string => `diff --git ${n}\n@@ -0,0 +1 @@\n+a\n`;
    expect([...addedLinesByHunk(named("a/my file b/my file") + named('"a/\\303\\240\\"" "b/\\303\\240\\""')).keys()]).toEqual(["my file", 'à"']);
  });

  it("is own only when every line is this exact caller and attempt", () => {
    const me = { caller: "a", agentId: "g", attempt: 1 };
    const table = [undefined, me, { caller: "b" }, { caller: "a", agentId: "g", attempt: 2 }];
    const who = (i: number) => table[i];
    expect(classify([1, 1], [1, 2], who, me).attribution).toBe("own");
    expect(classify([2, 2], [1, 2], who, me).attribution).toBe("other");
    expect(classify([0, 0], [1, 2], who, me).attribution).toBe("unattributed");
    expect(classify([1, 0], [1, 2], who, me).attribution).toBe("review");
    expect(classify([1, 2], [1, 2], who, me).attribution).toBe("review");
    expect(classify([3, 3], [1, 2], who, me)).toEqual({ attribution: "review", reason: "other-attempt" });
    expect(classify([], [], who, me).attribution).toBe("unattributed");
  });
});

describe("the journal", () => {
  it("records a verified edit with caller, operation, revisions and saved state, and no source text", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n", false);
    const r = sc(await run("changes_list", alice)) as { count: number; changes: { evidence: string; state: string; operationId: string; files: { path: string; added: number; removed: number; beforeRevision: string; afterRevision: string; saved: boolean }[] }[] };
    expect(r.count).toBe(1);
    const c = r.changes[0]!;
    expect(c).toMatchObject({ evidence: "verified", state: "applied" });
    expect(c.files[0]).toMatchObject({ path: "src/a.rs", added: 1, removed: 1, saved: false });
    expect(c.files[0]!.beforeRevision).not.toBe(c.files[0]!.afterRevision);
    expect(JSON.stringify(r)).not.toContain("THREE");
  });

  it("shows a caller nothing of another caller's edits", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    expect(sc(await run("changes_list", bob))["count"]).toBe(0);
    const id = ((sc(await run("changes_list", alice))["changes"]) as { id: string }[])[0]!.id;
    expect(sc(await run("changes_list", bob, { id }))["count"]).toBe(0);
  });

  it("does not credit lines when the editor's text differs from the intended result", async () => {
    ed.diverge.add(uriOf(join(repo, "src/a.rs")));
    open.set(uriOf(join(repo, "src/a.rs")), { text: lines(40), dirty: false, version: 1 });
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    const rec = ((sc(await run("changes_list", alice))["changes"]) as { evidence: string; state: string }[])[0]!;
    expect(rec).toMatchObject({ evidence: "observed", state: "unverified" });
    const d = await draft();
    expect(d.files.flatMap((f) => f.hunks).every((h) => h.attribution !== "own")).toBe(true);
  });

  it("drops a record that completes after the activation changed", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    const before = (sc(await run("changes_list", alice))["count"]) as number;
    const files = nodeFileAccess(open);
    const env = envFor("edit_file", alice, {});
    const stale = journalled(ed, files, roots, journal, env, () => false);
    await stale.applyTextEdits(uriOf(join(repo, "src/b.rs")), [{ start: 0, end: 1, newText: "L" }], { baseText: lines(8), save: true });
    expect(sc(await run("changes_list", alice))["count"]).toBe(before);
  });

  it("records nothing for an edit refused before it was sent, although opening the file changed its text", async () => {
    write("src/b.rs", "one\r\ntwo\r\nthree\n");
    await expect(edit(alice, "src/b.rs", "three", "THREE")).rejects.toMatchObject({ code: "Conflict" });
    expect(open.get(uriOf(join(repo, "src/b.rs")))?.text).toBe("one\r\ntwo\r\nthree\r\n");
    expect(sc(await run("changes_list", alice))["count"]).toBe(0);
    const wrapped = journalled(ed, nodeFileAccess(open), roots, journal, envFor("edit_apply", alice, {}), () => true);
    write("docs/guide.md", "a\r\nb\r\nc\n");
    await expect(wrapped.applyWorkspaceEdit([{ uri: uriOf(join(repo, "docs/guide.md")), edits: [{ start: 0, end: 1, newText: "A" }], baseText: "a\r\nb\r\nc\n" }], { save: false })).rejects.toMatchObject({ code: "Conflict" });
    expect(sc(await run("changes_list", alice))["count"]).toBe(0);
  });

  it("still records what changed when the editor refused an edit it was sent", async () => {
    const uris = ["src/a.rs", "src/b.rs"].map((f) => uriOf(join(repo, f)));
    const texts = [lines(40), lines(8)];
    uris.forEach((u, i) => open.set(u, { text: texts[i]!, dirty: false, version: 1 }));
    // the editor changed one document and then answered that the edit failed
    const half = (): Promise<never> => {
      open.get(uris[0]!)!.text = lines(40).replace("line 3\n", "THREE\n");
      return Promise.reject(new ProtocolError("Conflict", "the editor refused the edit"));
    };
    const wrapped = journalled({ ...ed, applyTextEdits: half, applyWorkspaceEdit: half }, nodeFileAccess(open), roots, journal, envFor("edit_apply", alice, {}), () => true);
    const edits = [{ start: 0, end: 1, newText: "L" }];
    await expect(wrapped.applyWorkspaceEdit(uris.map((uri, i) => ({ uri, edits, baseText: texts[i]! })), { save: false })).rejects.toMatchObject({ code: "Conflict" });
    expect(sc(await run("changes_list", alice))["count"]).toBe(1);
    open.get(uris[0]!)!.text = lines(40);
    await expect(wrapped.applyTextEdits(uris[0]!, edits, { baseText: lines(40), save: false })).rejects.toMatchObject({ code: "Conflict" });
    expect(sc(await run("changes_list", alice))["count"]).toBe(2);
  });

  it("keeps ownership across rename and forgets it on delete", async () => {
    await edit(alice, "src/b.rs", "line 2\n", "TWO\n");
    await run("rename_path", alice, { from: "src/b.rs", to: "src/c.rs" });
    g("add", "-N", "src/c.rs");
    const owners = journal.attribute(roots[0]!.uri, "src/c.rs", lines(8).replace("line 2\n", "TWO\n"));
    expect(owners.tracked).toBe(true);
    expect(owners.owners.filter((o) => o > 0)).toHaveLength(1);
    await run("delete_path", alice, { path: "src/c.rs" });
    expect(journal.attribute(roots[0]!.uri, "src/c.rs", "x\n").tracked).toBe(false);
  });

  it("lists the removal of a binary file and the move of a directory, which no revision describes", async () => {
    writeFileSync(join(repo, "logo.bin"), Buffer.from([1, 0, 2]));
    await edit(alice, "src/b.rs", "line 2\n", "TWO\n");
    await run("delete_path", alice, { path: "logo.bin" });
    await run("rename_path", alice, { from: "src", to: "lib" });
    const recs = (sc(await run("changes_list", alice)) as { changes: { files: unknown[] }[] }).changes;
    const unknown = { beforeRevision: null, afterRevision: null, tracked: false, added: 0, removed: 0 };
    expect(recs.slice(0, 2).map((r) => r.files)).toMatchObject([[{ kind: "rename", path: "lib", renamedFrom: "src", ...unknown }], [{ kind: "delete", path: "logo.bin", ...unknown }]]);
    // a file that takes over an old name inherits no author
    expect(journal.attribute(roots[0]!.uri, "src/b.rs", "TWO\n").tracked).toBe(false);
  });

  it("does not call a written file verified when it holds something else", async () => {
    await run("write_file", alice, { path: "n.txt", content: "a\r\nb\n" });
    const real = ed.writeFile;
    ed.writeFile = async (uri, content, o) => ({ ...(await real(uri, content, o)), editedText: "other\n" });
    try {
      await run("write_file", alice, { path: "docs/guide.md", content: "mine\n", overwrite: true });
    } finally {
      ed.writeFile = real;
    }
    expect((sc(await run("changes_list", alice)) as { changes: { evidence: string }[] }).changes.map((r) => r.evidence)).toEqual(["observed", "verified"]);
  });

  it("claims no file for a process", () => {
    const j = new ChangeJournal();
    j.observeProcess(envFor("run_command", alice, {}));
    expect(j.list("alice", { limit: 5 })[0]).toMatchObject({ evidence: "observed", state: "process", files: [] });
  });
});

describe("nested workspace folders", () => {
  const nested = (): void => {
    roots = [{ name: "r0", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }, { name: "src", uri: `${uriOf(repo)}/src`, scheme: "file", authority: "", index: 1 }];
  };
  afterEach(() => { roots = roots.slice(0, 1); });

  it("knows the author of a line in a draft of the outer folder, whichever folder the edit went through", async () => {
    nested();
    const via = (w: Who, root: number, path: string, oldText: string, newText: string) => run("edit_file", w, { root, path, edits: [{ oldText, newText }], save: true });
    await via(alice, 1, "a.rs", "line 3\n", "THREE\n");
    await via(alice, 0, "src/b.rs", "line 2\n", "TWO\n");
    await via(bob, 1, "a.rs", "line 38\n", "THIRTY-EIGHT\n");
    await run("write_file", alice, { root: 1, path: "new.rs", content: "new\n" });
    const of = (d: DraftOut, p: string): string[] => { const f = d.files.find((x) => x.path === p)!; return f.hunks.length > 0 ? f.hunks.map((h) => h.attribution) : [f.attribution]; };
    const d = await draft();
    expect([of(d, "src/a.rs"), of(d, "src/b.rs"), of(d, "src/new.rs")]).toEqual([["own", "other"], ["own"], ["own"]]);
    const taken = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, include: [{ path: "src/a.rs" }], acceptUnverified: true }));
    expect(taken["refused"]).toMatchObject([{ path: "src/a.rs", code: "foreign" }]);
  });

  it("lists a change relative to the folder asked about and follows a file moved between the folders", async () => {
    nested();
    await run("edit_file", alice, { root: 1, path: "a.rs", edits: [{ oldText: "line 3\n", newText: "THREE\n" }], save: true });
    const list = async (args: Record<string, unknown>) => (sc(await run("changes_list", alice, args))["changes"] as { files: unknown[] }[]).map((x) => x.files);
    expect(await list({ root: 0, path: "src/a.rs" })).toMatchObject([[{ root: 0, path: "src/a.rs" }]]);
    expect(await list({ root: 1, path: "a.rs" })).toMatchObject([[{ root: 1, path: "a.rs" }]]);
    expect(await list({ path: "src/a.rs" })).toMatchObject([[{ root: 1, path: "a.rs" }]]);
    expect(await list({ root: 0, path: "a.rs" })).toEqual([]);

    const env = envFor("rename_path", alice, {});
    const files = nodeFileAccess(open);
    await journalled(ed, files, roots, journal, env, () => true).renamePath(`${uriOf(repo)}/src/a.rs`, `${uriOf(repo)}/moved.rs`);
    expect(await list({ path: "moved.rs" })).toMatchObject([[{ root: 0, path: "moved.rs", kind: "rename", renamedFrom: "src/a.rs", tracked: true }]]);
    const { owners } = journal.attribute(roots[0]!.uri, "moved.rs", lines(40).replace("line 3\n", "THREE\n"));
    expect(owners.map((o) => journal.ownerAt(o)?.caller).filter(Boolean)).toEqual(["alice"]);
  });
});

describe("agent-aware drafts", () => {
  it("recognises the caller's lines in a file whose name git quotes", async () => {
    write("src/tài-liệu.rs", lines(3));
    g("add", ".");
    g("commit", "-q", "-m", "docs: name");
    await edit(alice, "src/tài-liệu.rs", "line 2\n", "TWO\n");
    expect((await draft()).files).toMatchObject([{ path: "src/tài-liệu.rs", attribution: "own", selected: true }]);
  });

  it("preselects only the caller's own hunk and keeps another caller's and the user's changes out", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    await edit(bob, "src/a.rs", "line 38\n", "THIRTY-EIGHT\n");
    write("src/b.rs", lines(8).replace("line 5\n", "user five\n"));
    const d = await draft();
    const a = d.files.find((f) => f.path === "src/a.rs")!;
    expect(a.hunks.map((h) => h.attribution).sort()).toEqual(["other", "own"]);
    expect(a.hunks.filter((h) => h.selected)).toHaveLength(1);
    const b = d.files.find((f) => f.path === "src/b.rs")!;
    expect(b.hunks[0]).toMatchObject({ attribution: "unattributed", selected: false });
    expect(b.selected).toBe(false);
    const bobsView = await draft(bob);
    expect(bobsView.files.find((f) => f.path === "src/a.rs")!.hunks.filter((h) => h.selected)).toHaveLength(1);
  });

  it("commits exactly the selected hunk through the ordinary plan and apply, leaving the rest of the tree and index alone", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    await edit(bob, "src/a.rs", "line 38\n", "THIRTY-EIGHT\n");
    write("src/b.rs", lines(8).replace("line 5\n", "user five\n"));
    write("docs/guide.md", "# Guide\nstaged by the user\n");
    g("add", "docs/guide.md");
    const headBefore = g("rev-parse", "HEAD").trim();
    const stagedOther = (): string => g("ls-files", "-s").split("\n").filter((l) => !l.endsWith("src/a.rs")).join("\n");
    const stagedBefore = stagedOther();
    const d = await draft();
    const plan = sc(await run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): change line three" }));
    expect(plan["valid"], JSON.stringify(plan["problems"])).toBe(true);
    const done = sc(await run("git_commit_apply", alice, { planId: plan["planId"], planDigest: plan["planDigest"] }));
    expect(JSON.stringify(done)).toContain("committed");
    expect(g("rev-parse", "HEAD~1").trim()).toBe(headBefore);
    expect(g("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim().split("\n")).toEqual(["src/a.rs"]);
    const committed = g("show", "HEAD:src/a.rs");
    expect(committed).toContain("THREE");
    expect(committed).not.toContain("THIRTY-EIGHT");
    expect(stagedOther()).toBe(stagedBefore);
    expect(g("status", "--porcelain")).toContain("src/b.rs");
    expect(g("show", "HEAD:src/b.rs")).toBe(lines(8));
  });

  it("marks a hunk that mixes the caller's lines with a later outside edit as review and does not select it", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    write("src/a.rs", lines(40).replace("line 3\n", "THREE\n").replace("line 4\n", "user four\n"));
    const h = (await draft()).files.find((f) => f.path === "src/a.rs")!.hunks;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ attribution: "review", selected: false });
  });

  it("never re-baselines a draft: a file changed after the draft makes select refuse and the plan stale", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    await edit(alice, "src/b.rs", "line 2\n", "TWO\n");
    const d = await draft();
    expect(d.files.filter((f) => f.selected).map((f) => f.path).sort()).toEqual(["src/a.rs", "src/b.rs"]);
    write("src/b.rs", lines(8).replace("line 2\n", "TWO\n").replace("line 6\n", "someone else six\n"));
    const sel = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, exclude: [{ path: "src/a.rs" }] })) as unknown as DraftOut;
    expect(sel.stale).toBe(true);
    expect(sel.staleReason).toContain("src/b.rs");
    expect(sel.files.find((f) => f.path === "src/a.rs")!.selected).toBe(true); // the refused selection changed nothing
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("treats a change to a file that is part of the draft but not selected as stale too", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    write("src/b.rs", lines(8).replace("line 5\n", "user five\n"));
    const d = await draft();
    write("src/b.rs", lines(8).replace("line 5\n", "user five\n").replace("line 7\n", "user seven\n"));
    const sel = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, include: [{ path: "src/b.rs" }], acceptUnverified: true })) as unknown as DraftOut;
    expect(sel.stale).toBe(true);
    expect(sel.files.find((f) => f.path === "src/b.rs")!.selected).toBe(false);
  });

  it("binds a plan made from a draft to the draft's root", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    const d = await draft();
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, root: 1, message: "feat(src): x" })).rejects.toMatchObject({ code: "InvalidRequest" });
    const plan = sc(await run("git_commit_plan", alice, { draftId: d.draftId, root: 0, message: "feat(src): x" }));
    expect(plan["valid"], JSON.stringify(plan["problems"])).toBe(true);
  });

  it("does not take a hunk as own when it removes lines next to a deletion made by someone else", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    await edit(bob, "src/a.rs", "line 4\n", "");
    const h = (await draft()).files.find((f) => f.path === "src/a.rs")!.hunks;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ attribution: "review", reason: "dependent-edit", selected: false });
  });

  it("treats an untracked file the caller created as own and a user-created one as unattributed", async () => {
    await run("write_file", alice, { path: "notes/new.txt", content: "a\nb\n" });
    write("notes/user.txt", "u\n");
    const d = await draft();
    expect(d.files.find((f) => f.path === "notes/new.txt")).toMatchObject({ attribution: "own", selected: true });
    expect(d.files.find((f) => f.path === "notes/user.txt")).toMatchObject({ attribution: "unattributed", selected: false });
  });

  it("never selects an unsaved buffer, and refuses a plan once a selected file is dirty", async () => {
    const uri = uriOf(join(repo, "src/a.rs"));
    open.set(uri, { text: lines(40), dirty: false, version: 1 });
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n", false);
    const d = await draft();
    const f = d.files.find((x) => x.path === "src/a.rs");
    // the buffer is dirty and disk is unchanged, so Git sees no change at all and nothing can be committed from it
    expect(f).toBeUndefined();
    await edit(alice, "src/a.rs", "THREE\n", "THREE!\n", true);
    const d2 = await draft();
    expect(d2.files.find((x) => x.path === "src/a.rs")!.selected).toBe(true);
    open.get(uri)!.dirty = true;
    await expect(run("git_commit_plan", alice, { draftId: d2.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("answers the same way for another caller, another agent attempt and another activation", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    const d = await draft();
    for (const w of [bob, { caller: "alice", agent: { id: "ag", attempt: 1 } }]) {
      await expect(run("git_draft", w, { action: "show", draftId: d.draftId })).rejects.toMatchObject({ code: "InvalidRequest" });
      await expect(run("git_commit_plan", w, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    await expect(run("git_draft", alice, { action: "show", draftId: "draft-nope" })).rejects.toMatchObject({ code: "InvalidRequest" });
    generation = 2;
    await expect(run("git_draft", alice, { action: "show", draftId: d.draftId })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("separates attempts of one managed agent", async () => {
    const a1: Who = { caller: "child", agent: { id: "ag", attempt: 1 } };
    const a2: Who = { caller: "child", agent: { id: "ag", attempt: 2 } };
    await edit(a1, "src/a.rs", "line 3\n", "THREE\n");
    const view = await draft(a2);
    expect(view.files[0]!.hunks[0]).toMatchObject({ attribution: "review", reason: "other-attempt", selected: false });
    expect((await draft(a1)).files[0]!.hunks[0]).toMatchObject({ attribution: "own", selected: true });
    expect((await draft(alice)).files[0]!.hunks[0]).toMatchObject({ attribution: "other" });
  });

  it("is refused after HEAD, the index or a selected file changes", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    let d = await draft();
    write("docs/guide.md", "# Guide\nx\n");
    g("add", "docs/guide.md");
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "Conflict" });
    g("reset", "-q");
    d = await draft();
    write("src/a.rs", lines(40).replace("line 3\n", "THREE\n") + "tail\n");
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "Conflict" });
    d = await draft();
    g("commit", "-q", "-am", "chore: user commit");
    const shown = sc(await run("git_draft", alice, { action: "show", draftId: d.draftId })) as unknown as DraftOut;
    expect(shown.stale).toBe(true);
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("takes unverified hunks only on explicit request and never another caller's", async () => {
    await edit(bob, "src/a.rs", "line 3\n", "THREE\n");
    write("src/b.rs", lines(8).replace("line 5\n", "user five\n"));
    const d = await draft();
    const hb = d.files.find((f) => f.path === "src/b.rs")!.hunks[0]!.id;
    const ha = d.files.find((f) => f.path === "src/a.rs")!.hunks[0]!.id;
    const no = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, include: [{ path: "src/b.rs", hunks: [hb] }] }));
    expect(no["changed"]).toBe(false);
    expect(JSON.stringify(no["refused"])).toContain("unverified");
    const foreign = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, include: [{ path: "src/a.rs", hunks: [ha] }], acceptUnverified: true }));
    expect(JSON.stringify(foreign["refused"])).toContain("foreign");
    const yes = sc(await run("git_draft", alice, { action: "select", draftId: d.draftId, include: [{ path: "src/b.rs", hunks: [hb] }], acceptUnverified: true })) as unknown as DraftOut;
    expect(yes.files.find((f) => f.path === "src/b.rs")!.selected).toBe(true);
    const plan = sc(await run("git_commit_plan", alice, { draftId: d.draftId, message: "fix(src): user five" }));
    expect(plan["valid"], JSON.stringify(plan["problems"])).toBe(true);
  });

  it("never offers a credential file and refuses a draft with nothing selected", async () => {
    await run("write_file", alice, { path: "notes/ok.txt", content: "x\n" }).catch(() => undefined);
    write(".env", "TOKEN=1\n");
    const d = await draft();
    expect(d.files.find((f) => f.path === ".env")?.selected ?? false).toBe(false);
    await run("git_draft", alice, { action: "select", draftId: d.draftId, exclude: [{ path: "notes/ok.txt" }] });
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(notes): x" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("says how many changed files are not part of a draft", async () => {
    write("src/b.rs", lines(8) + "x\n");
    for (let i = 0; i < 302; i++) write(`many/${String(i).padStart(3, "0")}.rs`, "fn x() {}\n");
    const r = await run("git_draft", alice, {});
    expect((sc(r)["files"] as unknown[]).length).toBe(300);
    expect(sc(r)["filesOmitted"]).toBe(3);
    expect(JSON.stringify(r.content)).toContain("3 more changed file(s) are not part of this draft");
    const narrow = await run("git_draft", alice, { paths: ["many/300.rs"] });
    expect(sc(narrow)["filesOmitted"]).toBe(0);
    expect(JSON.stringify(narrow.content)).not.toContain("not part of this draft");
  });

  it("rejects draftId combined with groups and a discarded draft", async () => {
    await edit(alice, "src/a.rs", "line 3\n", "THREE\n");
    const d = await draft();
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, groups: [{ message: "feat: x", files: [{ path: "src/a.rs" }] }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("git_draft", alice, { action: "discard", draftId: d.draftId });
    await expect(run("git_commit_plan", alice, { draftId: d.draftId, message: "feat(src): x" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});
