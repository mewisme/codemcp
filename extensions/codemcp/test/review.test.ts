// Reviews on real git repositories.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { mergeFindings, parseAdded, ReviewStore, type Finding } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

let base: string;
let repo: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const reviews = new ReviewStore();
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews, experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), home: undefined });
const env = (tool: string, who = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: who, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown> = {}, who?: string) => CATALOG[tool]!.run(args, ctx(), env(tool, who));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
type F = { severity: string; title: string; path: string; line: number; stale: boolean; source: string };
const findings = (r: Awaited<ReturnType<typeof run>>): F[] => sc(r)["findings"] as F[];

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-review-"));
  repo = join(base, "repo");
  roots = [{ name: "r", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
});
// Not `rmSync`: on Windows it gives up at once while an ending Git still holds the folder, `rm` retries.
const remove = (path: string): Promise<void> => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
afterAll(() => remove(base));

beforeEach(async () => {
  await remove(repo);
  mkdirSync(repo);
  editor.diagnosticsList = [];
  open.clear();
  editor.active = { openDocuments: [] };
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  g("add", ".");
  g("commit", "-q", "-m", "seed");
});

describe("diff parsing", () => {
  it("numbers added lines on the new side across hunks, files and renames-as-add", () => {
    const d = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,4 @@\n a\n+b\n c\n d\n@@ -10,2 +11,3 @@\n k\n+m\n+n\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\ndiff --git a/bin.png b/bin.png\nBinary files a/bin.png and b/bin.png differ\n";
    const r = parseAdded(d);
    expect([...r.added.get("x.ts")!]).toEqual([[2, "b"], [12, "m"], [13, "n"]]);
    expect([...r.added.get("new.txt")!]).toEqual([[1, "one"], [2, "two"]]);
    expect(r.files).toEqual([{ path: "x.ts", status: "modified", binary: false }, { path: "new.txt", status: "added", binary: false }, { path: "bin.png", status: "modified", binary: true }]);
  });

  it("reads names with spaces, quotes and other alphabets, under any prefix", () => {
    const one = (header: string, name: string): string => `diff --git ${header}\n--- a/x\n+++ ${name}\n@@ -0,0 +1 @@\n+x\n`;
    const paths = (d: string): string[] => parseAdded(d).files.map((f) => f.path);
    expect(paths(one("a/my file.ts b/my file.ts", "b/my file.ts\t"))).toEqual(["my file.ts"]);
    expect(paths(one('"a/s\\303\\240i.ts" "b/s\\303\\240i.ts"', '"b/s\\303\\240i.ts"'))).toEqual(["sài.ts"]);
    expect(paths(one('"a/q\\"t\\\\.ts" "b/q\\"t\\\\.ts"', '"b/q\\"t\\\\.ts"'))).toEqual(['q"t\\.ts']);
    expect(paths(one("i/a b.ts w/a b.ts", "w/a b.ts\t"))).toEqual(["a b.ts"]);
    // no `+++` line to take the name from
    expect(paths('diff --git a/a b.png b/a b.png\nBinary files a/a b.png and b/a b.png differ\ndiff --git "a/\\303\\240.sh" "b/\\303\\240.sh"\nold mode 100644\nnew mode 100755\n')).toEqual(["a b.png", "à.sh"]);
  });

  it("keeps numbering past added lines that look like headers, blank context and CRLF", () => {
    const r = parseAdded("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,5 @@\n a\r\n+++ b\r\n\n--- gone\r\n+d\r\n+=======\r\n");
    expect([...r.added.get("x")!]).toEqual([[2, "++ b"], [4, "d"], [5, "======="]]);
  });

  it("merges duplicates and keeps the most severe of contradictory reports", () => {
    const f = (severity: Finding["severity"], confidence: number, title = "Null deref"): Finding => ({ id: "x", severity, title, path: "a.ts", line: 3, confidence, evidence: "e", source: "imported", lineText: "t" });
    const m = mergeFindings([f("P2", 0.5), f("P0", 0.9), f("P2", 0.7, "null  deref")]);
    expect(m.merged).toBe(2);
    expect(m.findings).toHaveLength(1);
    expect(m.findings[0]).toMatchObject({ severity: "P0", confidence: 0.9 });
  });
});

describe("static review", () => {
  it("finds the real problems in a diff, ranks them and says nothing was reviewed by a model", async () => {
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  debugger;\n  return a + b;\n}\n<<<<<<< HEAD\nconst k = 1;\n=======\nconst k = 2;\n>>>>>>> other\nconst apiKey = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD';\n");
    writeFileSync(join(repo, ".env"), "TOKEN=1\n");
    g("add", "-N", ".env");
    const r = await run("review_diff", {});
    expect(sc(r)).toMatchObject({ mode: "static-only", verdict: "blocking" });
    expect(String(sc(r)["note"])).toContain("No model reviewed");
    const f = findings(r);
    expect(f.map((x) => x.severity)).toEqual([...f.map((x) => x.severity)].sort());
    expect(f.filter((x) => x.severity === "P0").map((x) => x.title)).toEqual(expect.arrayContaining(["Unresolved merge conflict marker", "Text that looks like a credential is added"]));
    expect(f.find((x) => x.title.includes("debugger"))).toMatchObject({ severity: "P2", path: "app.ts", line: 2, source: "static" });
    expect(f.find((x) => x.title.includes("credential or local-state file"))).toMatchObject({ severity: "P1", path: ".env" });
    expect(JSON.stringify(sc(r))).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD");
    expect(g("status", "--porcelain")).toContain("M app.ts");
  });

  it("reports a clean static review honestly, turns diagnostics on added lines into findings and refuses an empty diff", async () => {
    await expect(run("review_diff", {})).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("nothing to review") });
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
    const clean = await run("review_diff", {});
    expect(sc(clean)).toMatchObject({ verdict: "clean", mode: "static-only" });
    editor.diagnosticsList = [
      { uri: `${uriOf(repo)}/app.ts`, line: 2, column: 3, severity: "error", message: "Type 'string' is not assignable", source: "ts", code: "2322" },
      { uri: `${uriOf(repo)}/app.ts`, line: 1, column: 1, severity: "warning", message: "on a line this change did not add" },
    ];
    const r = await run("review_diff", {});
    expect(findings(r)).toHaveLength(1);
    expect(findings(r)[0]).toMatchObject({ severity: "P1", path: "app.ts", line: 2 });
    expect(sc(r)["verdict"]).toBe("blocking");
  });

  it("marks a finding stale once its line was edited and stops counting it", async () => {
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  debugger;\n  return a + b;\n}\n");
    const r = await run("review_diff", {});
    const id = sc(r)["reviewId"] as string;
    expect(sc(r)["verdict"]).toBe("attention");
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
    const again = await run("review_status", { reviewId: id });
    expect(findings(again)[0]).toMatchObject({ stale: true });
    expect(sc(again)["verdict"]).toBe("clean");
    await expect(run("review_status", { reviewId: id }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("counts findings in files with CRLF line endings", async () => {
    writeFileSync(join(repo, "app.ts"), "export const a = 1;\r\n<<<<<<< HEAD\r\n=======\r\n>>>>>>> other\r\n");
    const r = await run("review_diff", {});
    expect(sc(r)["verdict"]).toBe("blocking");
    expect(findings(r).map((f) => [f.line, f.stale])).toEqual([[2, false], [3, false], [4, false]]);
  });

  it.each([["noprefix"], ["mnemonicPrefix"]])("reviews files with spaces and other alphabets in their names when the user set diff.%s", async (setting) => {
    g("config", `diff.${setting}`, "true");
    g("config", "commit.gpgsign", "false");
    const names = ["my file.ts", "thư mục/tài liệu.ts"];
    mkdirSync(join(repo, "thư mục"));
    for (const n of names) writeFileSync(join(repo, n), "<<<<<<< HEAD\n");
    g("add", ".");
    const seen = (r: Awaited<ReturnType<typeof run>>): string[] => findings(r).map((f) => f.path).sort();
    const staged = await run("review_diff", { against: "staged" });
    expect(sc(staged)["verdict"]).toBe("blocking");
    expect(seen(staged)).toEqual(names);
    g("commit", "-q", "-m", "feat: names");
    expect(seen(await run("review_commit", {}))).toEqual(names);
    expect(seen(await run("review_branch", { base: "HEAD~1" }))).toEqual(names);
  });

  it("reviews a committed file whose name needs quoting", async () => {
    g("config", "core.protectNTFS", "false");
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, encoding: "utf8", input: "<<<<<<< HEAD\n" }).trim();
    execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: repo, input: `100644 ${oid}\tsay "hi".ts\0` });
    g("commit", "-q", "-m", "feat: quote");
    const r = await run("review_commit", {});
    expect(sc(r)["verdict"]).toBe("blocking");
    expect(findings(r)[0]!.path).toBe('say "hi".ts');
  });

  it("reviews new files that were never added, and names the ones it could not read", async () => {
    writeFileSync(join(repo, "new.ts"), "const a = 1;\n<<<<<<< HEAD\n");
    const r = await run("review_diff", {});
    expect(sc(r)["verdict"]).toBe("blocking");
    expect(findings(r)[0]).toMatchObject({ path: "new.ts", line: 2, stale: false });
    expect((sc(r)["snapshot"] as { files: unknown[] }).files).toEqual([{ path: "new.ts", status: "added", binary: false }]);
    await expect(run("review_diff", { paths: ["app.ts"] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("review_diff", { against: "staged" })).rejects.toMatchObject({ code: "InvalidRequest" });

    writeFileSync(join(repo, "new.ts"), "const a = 1;\n");
    writeFileSync(join(repo, "big.txt"), "x".repeat(2_000_001));
    const partial = await run("review_diff", {});
    expect(sc(partial)).toMatchObject({ verdict: "incomplete", unreviewed: ["big.txt"], problems: [expect.stringContaining("big.txt")] });
    expect(JSON.stringify(partial.content)).toContain("big.txt");
  });

  it("names a new credential file without reading it", async () => {
    writeFileSync(join(repo, ".env"), "TOKEN=1\n");
    const r = await run("review_diff", {});
    expect(sc(r)["verdict"]).toBe("blocking");
    expect(findings(r)).toMatchObject([{ path: ".env", stale: false, title: expect.stringContaining("credential or local-state file") }]);
  });

  it("refuses a diff over the limit instead of reviewing a part of it", async () => {
    writeFileSync(join(repo, "app.ts"), "// line\n".repeat(300_000));
    await expect(run("review_diff", {})).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("larger than 2 MB") });
    g("commit", "-qam", "feat: big");
    await expect(run("review_commit", {})).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("nothing was reviewed") });
    await expect(run("review_branch", { base: "HEAD~1" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("nothing was reviewed") });
  });

  it("says so when there are more findings than it lists", async () => {
    writeFileSync(join(repo, "app.ts"), "debugger;\n".repeat(230));
    const r = await run("review_diff", {});
    expect(sc(r)["verdict"]).toBe("incomplete");
    expect(sc(r)["problems"]).toEqual(["30 finding(s) beyond the first 200 are not listed"]);
  });

  it("judges a commit, a branch and the index by themselves, not by the file being worked on", async () => {
    g("checkout", "-q", "-b", "feature");
    const bad = "debugger;\nconst apiKey = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD';\n";
    writeFileSync(join(repo, "app.ts"), bad);
    g("add", ".");
    writeFileSync(join(repo, "app.ts"), `// a new first line\n${bad}`);
    const staged = await run("review_diff", { against: "staged" });
    expect(sc(staged)["verdict"]).toBe("blocking");
    expect(findings(staged).map((f) => [f.severity, f.stale])).toEqual([["P0", false], ["P2", false]]);
    g("commit", "-q", "-m", "feat: bad");
    for (const r of [await run("review_commit", {}), await run("review_branch", { base: "main" })]) {
      expect(sc(r)["verdict"]).toBe("blocking");
      expect(findings(r).every((f) => !f.stale)).toBe(true);
    }
  });

  it("reads the file on disk, not unsaved editor text, and never calls a stale blocking finding clean", async () => {
    writeFileSync(join(repo, "app.ts"), "<<<<<<< HEAD\n");
    open.set(`${uriOf(repo)}/app.ts`, { text: "fixed\n", dirty: true, version: 2 });
    const r = await run("review_diff", {});
    expect(sc(r)).toMatchObject({ verdict: "blocking", unsaved: ["app.ts"] });
    open.clear();
    writeFileSync(join(repo, "app.ts"), "// moved down\n<<<<<<< HEAD\n");
    const again = await run("review_status", { reviewId: sc(r)["reviewId"] });
    expect(findings(again)[0]).toMatchObject({ stale: true });
    expect(sc(again)).toMatchObject({ verdict: "outdated", problems: [expect.stringContaining("Start a new review")] });
  });

  it("takes a diagnostic only where the editor still shows the reviewed line", async () => {
    writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
    g("commit", "-qam", "feat: x");
    writeFileSync(join(repo, "app.ts"), "// other text\nexport const x = 1;\n");
    editor.diagnosticsList = [{ uri: `${uriOf(repo)}/app.ts`, line: 1, column: 1, severity: "error", message: "about the comment" }];
    expect(sc(await run("review_commit", {}))["verdict"]).toBe("clean");
  });

  it("reviews a commit and a branch against a base", async () => {
    g("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "feat.ts"), "export const x = 1;\ndebugger;\n");
    g("add", ".");
    g("commit", "-q", "-m", "feat: add x");
    const c = await run("review_commit", { rev: "HEAD" });
    expect(findings(c)[0]).toMatchObject({ path: "feat.ts", line: 2, severity: "P2" });
    expect((sc(c)["snapshot"] as { description: string }).description).toBe("commit HEAD");
    const b = await run("review_branch", { base: "main" });
    expect(findings(b)).toHaveLength(1);
    await expect(run("review_branch", { base: "--output=x" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("review_commit", { rev: "nonexistent" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("reviews what a merge commit changed itself", async () => {
    writeFileSync(join(repo, "app.ts"), "one\n");
    g("commit", "-qam", "feat: one");
    g("checkout", "-q", "-b", "side", "HEAD~1");
    writeFileSync(join(repo, "app.ts"), "two\n");
    g("commit", "-qam", "feat: two");
    try { g("merge", "-q", "main"); } catch { /* conflicts */ }
    g("commit", "-qam", "merge with the markers left in");
    const r = await run("review_commit", {});
    expect(sc(r)["verdict"]).toBe("blocking");
    expect(findings(r).map((f) => [f.path, f.line])).toEqual([["app.ts", 1], ["app.ts", 3], ["app.ts", 5]]);
  });

  it("imports SARIF findings, dropping locations outside the workspace", async () => {
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
    const r = await run("review_diff", {});
    const id = sc(r)["reviewId"] as string;
    const sarif = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "scanner" } }, results: [
      { ruleId: "R1", level: "error", message: { text: "bad" }, locations: [{ physicalLocation: { artifactLocation: { uri: "app.ts" }, region: { startLine: 2 } } }] },
      { ruleId: "R2", level: "warning", message: { text: "elsewhere" }, locations: [{ physicalLocation: { artifactLocation: { uri: "C:/Users/someone/secret.ts" }, region: { startLine: 1 } } }] },
      { ruleId: "R3", level: "note", message: { text: "traversal" }, locations: [{ physicalLocation: { artifactLocation: { uri: "../../etc/passwd" }, region: { startLine: 1 } } }] },
    ] }] });
    const out = await run("review_import", { reviewId: id, sarif });
    expect(sc(out)).toMatchObject({ imported: 1, droppedLocations: 2 });
    expect(findings(out)).toHaveLength(1);
    expect(findings(out)[0]).toMatchObject({ source: "imported", severity: "P1", path: "app.ts", line: 2 });
    expect(JSON.stringify(sc(out))).not.toContain("someone");
    await expect(run("review_import", { reviewId: id, sarif: "{" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("maps absolute file URIs of a SARIF report into the reviewed folder and drops those outside", async () => {
    writeFileSync(join(repo, "my file.ts"), "const a = 1;\n");
    const id = sc(await run("review_diff", {}))["reviewId"] as string;
    const at = (uri: string): unknown => ({ level: "error", message: { text: `at ${uri.length}` }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }] });
    const inside = pathToFileURL(join(repo, "my file.ts")).href;
    const outside = ["file:///home/ci/work/app.ts", pathToFileURL(join(base, "elsewhere", "app.ts")).href, `${uriOf(repo)}/../app.ts`, "file:///%zz", "%2e%2e/app.ts"];
    const out = await run("review_import", { reviewId: id, sarif: JSON.stringify({ runs: [{ results: [at(inside), at("my%20file.ts"), ...outside.map(at)] }] }) });
    expect(sc(out)).toMatchObject({ imported: 2, droppedLocations: outside.length });
    expect(findings(out).map((f) => [f.path, f.line, f.stale])).toEqual([["my file.ts", 1, false], ["my file.ts", 1, false]]);
    // the lines are those of the reviewed file, so a change is noticed
    writeFileSync(join(repo, "my file.ts"), "const b = 1;\n");
    expect(findings(await run("review_status", { reviewId: id })).every((f) => f.stale)).toBe(true);
  });

  it("refuses a SARIF report of another shape whole, without the findings before the fault", async () => {
    writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
    const id = sc(await run("review_diff", {}))["reviewId"] as string;
    const at = (uri: unknown): unknown => ({ level: "error", message: { text: "bad" }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 2 } } }] });
    const good = { tool: { driver: { name: "scanner" } }, results: [at("app.ts")] };
    for (const [bad, why] of [[null, "run 2"], [{ results: { 0: at("app.ts") } }, "run 2"], [{ results: [at("app.ts"), null] }, "result 2 of run 2"]] as const) {
      await expect(run("review_import", { reviewId: id, sarif: JSON.stringify({ runs: [good, bad] }) })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining(why) });
      expect(findings(await run("review_status", { reviewId: id }))).toEqual([]);
    }
    const odd = { tool: null, results: [at(7), { message: null, locations: [null] }, { locations: {} }] };
    expect(sc(await run("review_import", { reviewId: id, sarif: JSON.stringify({ runs: [good, { results: null }, odd] }) }))).toMatchObject({ imported: 1, droppedLocations: 3 });
  });
});
