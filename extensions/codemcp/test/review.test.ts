// Reviews on real git repositories; reviewer tasks are browser chat tasks of the real engine, and the person who sends
// the prompt and hands the reply back is played through the engine's user-only editor method.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { loadNative, type AgentEngineHandle } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { mergeFindings, parseAdded, ReviewStore, type Finding } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);

let base: string;
let repo: string;
let roots: WorkspaceRoot[];
let engine: AgentEngineHandle | undefined;
let withEngine = true;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const reviews = new ReviewStore();
const proposals = new ProposalStore();
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-review-stage"), { componentVersion: (req(join(resolve(here, ".."), "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, agents: () => (withEngine ? engine : undefined), context: new ContextCache(), proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews, experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), home: undefined, edit: editOf(native) });
const env = (tool: string, who = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: who, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown> = {}, who?: string) => CATALOG[tool]!.run(args, ctx(), env(tool, who));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
type F = { severity: string; title: string; path: string; line: number; stale: boolean; source: string; fixProposalId?: string; fixStatus?: string };
const findings = (r: Awaited<ReturnType<typeof run>>): F[] => sc(r)["findings"] as F[];

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-review-"));
  repo = join(base, "repo");
  roots = [{ name: "r", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => {
  engine?.close();
  try { rmSync(base, { recursive: true, force: true }); } catch { /* the native module may still hold files */ }
});

beforeEach(() => {
  engine?.close();
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo);
  rmSync(join(base, "agents.sqlite"), { force: true });
  engine = new native!.AgentEngine(join(base, "agents.sqlite"), "ws1:AAA");
  withEngine = true;
  editor.diagnosticsList = [];
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  g("add", ".");
  g("commit", "-q", "-m", "seed");
});

/** The person sends the reviewer prompt in a private chat and hands the reply back. */
const handBack = async (started: Awaited<ReturnType<typeof run>>, text: string): Promise<void> => {
  const agentId = (sc(started)["reviewers"] as { agentId: string }[])[0]!.agentId;
  for (let i = 0; i < 200; i++) {
    const g = JSON.parse(engine!.call("get", JSON.stringify({ agentId }), "alice")) as { state: string };
    if (g.state === "needs_user_action") break;
    await new Promise((x) => setTimeout(x, 20));
  }
  engine!.call("monitor_deliver", JSON.stringify({ agentId, text, chatMode: "temporary-chat-unpersonalized" }), "editor-user");
};

const finishAgents = async (id: string): Promise<Awaited<ReturnType<typeof run>>> => {
  for (let i = 0; i < 100; i++) {
    const r = await run("review_status", { reviewId: id });
    if (sc(r)["verdict"] !== "pending") return r;
    await new Promise((x) => setTimeout(x, 100));
  }
  throw new Error("reviewers did not finish");
};

describe("diff parsing", () => {
  it("numbers added lines on the new side across hunks, files and renames-as-add", () => {
    const d = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,4 @@\n a\n+b\n c\n d\n@@ -10,2 +11,3 @@\n k\n+m\n+n\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\ndiff --git a/bin.png b/bin.png\nBinary files a/bin.png and b/bin.png differ\n";
    const r = parseAdded(d);
    expect([...r.added.get("x.ts")!]).toEqual([[2, "b"], [12, "m"], [13, "n"]]);
    expect([...r.added.get("new.txt")!]).toEqual([[1, "one"], [2, "two"]]);
    expect(r.files).toEqual([{ path: "x.ts", status: "modified", binary: false }, { path: "new.txt", status: "added", binary: false }, { path: "bin.png", status: "modified", binary: true }]);
  });

  it("merges duplicates and keeps the most severe of contradictory reports", () => {
    const f = (severity: Finding["severity"], confidence: number, title = "Null deref"): Finding => ({ id: "x", severity, title, path: "a.ts", line: 3, confidence, evidence: "e", source: "agent", lineText: "t" });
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
});

describe("reviewer agents", () => {
  const changed = (): void => writeFileSync(join(repo, "app.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");

  it("collects schema-validated agent findings, drops ones that do not point at an added line and offers verified fixes only as proposals", async () => {
    changed();
    const r = await run("review_diff", {});
    const id = sc(r)["reviewId"] as string;
    const answer = { findings: [
      { severity: "P1", title: "Subtracts instead of adding", path: "app.ts", line: 2, confidence: 0.9, evidence: "The function is named add but returns a - b.", fix: { oldText: "return a - b;", newText: "return a + b;" } },
      { severity: "P0", title: "Invented problem", path: "app.ts", line: 1, confidence: 0.99, evidence: "line 1 was not changed" },
      { severity: "P2", title: "Ambiguous fix", path: "app.ts", line: 2, confidence: 0.5, evidence: "x", fix: { oldText: "a", newText: "z" } },
    ] };
    const started = await run("review_assist", { reviewId: id, provider: "chatgpt-web" });
    expect(sc(started)["reviewers"]).toHaveLength(1);
    expect(sc(await run("review_status", { reviewId: id }))["verdict"]).toBe("pending");
    await handBack(started, JSON.stringify(answer));
    const done = await finishAgents(id);
    expect(sc(done)).toMatchObject({ mode: "model-assisted", verdict: "blocking" });
    const f = findings(done);
    expect(f.map((x) => x.title)).toEqual(["Subtracts instead of adding", "Ambiguous fix"]);
    expect(f[0]).toMatchObject({ source: "agent", severity: "P1", stale: false });
    expect(f[0]!.fixProposalId).toBeDefined();
    expect(f[1]!.fixStatus).toContain("ambiguous");
    expect((sc(done)["problems"] as string[]).join(" ")).toContain("app.ts:1");
    // the fix is a proposal; applying it is a separate, approved step
    expect(execFileSync("git", ["diff", "--stat"], { cwd: repo, encoding: "utf8" })).toContain("app.ts");
    const proposalDiff = await run("resource_read", { uri: `codemcp://proposals/${f[0]!.fixProposalId}` });
    expect(String(proposalDiff.content[0]!["text"])).toContain("+  return a + b;");
    await expect(run("review_assist", { reviewId: id, provider: "chatgpt-web" })).rejects.toMatchObject({ code: "Conflict" });
    await expect(run("review_assist", { reviewId: "x" })).rejects.toBeDefined();
  }, 60_000);

  it("never fabricates a review: no engine means an error, a reviewer that fails means incomplete", async () => {
    changed();
    const id = sc(await run("review_diff", {}))["reviewId"] as string;
    withEngine = false;
    await expect(run("review_assist", { reviewId: id, provider: "claude-chat" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(sc(await run("review_status", { reviewId: id }))["mode"]).toBe("static-only");
    withEngine = true;
    const started = await run("review_assist", { reviewId: id, provider: "claude-chat" });
    await handBack(started, "this is prose, not the findings document");
    const done = await finishAgents(id);
    expect(sc(done)["verdict"]).toBe("incomplete");
    expect((sc(done)["reviewers"] as { error?: string }[])[0]!.error).toContain("without a valid findings document");
  }, 60_000);
});
