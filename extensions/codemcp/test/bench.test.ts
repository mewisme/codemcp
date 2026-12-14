// Opt-in micro-benchmark of the read/search/edit tools on a generated fixture (CODEMCP_BENCH=1). Prints one JSON line per
// measurement; it asserts nothing about speed because timings depend on the host. The fake editor stands in for VS Code, so
// numbers cover the tool logic and filesystem access only, not editor providers.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { astOf } from "../src/workspace/ast.js";
import { isolationOf } from "../src/workspace/experiment.js";
import { loadNative } from "../src/workspace/native.js";
import { vcsOf } from "../src/workspace/gitops.js";
import { PROTOCOL_VERSION } from "@codemcp/protocol";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor, uriOf, type OpenDocs } from "./support/fake-editor.js";

const enabled = process.env.CODEMCP_BENCH === "1";
const here = dirname(fileURLToPath(import.meta.url));
const native = enabled ? loadNative(resolve(here, ".."), join(tmpdir(), "cm-bench-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api : undefined;
const FILES = Number(process.env.CODEMCP_BENCH_FILES ?? 400);
const LINES = 200;
let base: string;
let roots: WorkspaceRoot[];
const open: OpenDocs = new Map();
const ac = new AbortController();
const proposals = new ProposalStore();
const plans = new CommitPlanStore();
const editor = fakeEditor(open);
const processes = new ProcessSupervisor();
const debug = new DebugRegistry(editor.debug);
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: ac.signal, memory: () => undefined, context: new ContextCache(), proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: plans, reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug, agents: () => undefined, home: undefined, regex: undefined, edit: editOf(native), ast: astOf(native), vcs: vcsOf(native), isolation: isolationOf(native), scratch: join(base, "scratch") });
const env = (tool: string, args: Record<string, unknown>): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000 });

async function measure(name: string, runs: number, fn: () => Promise<unknown>): Promise<void> {
  await fn();
  const t: number[] = [];
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    await fn();
    t.push(performance.now() - s);
  }
  t.sort((x, y) => x - y);
  const q = (p: number) => t[Math.min(t.length - 1, Math.floor(p * t.length))]!;
  process.stdout.write(JSON.stringify({ bench: name, runs, p50_ms: +q(0.5).toFixed(2), p95_ms: +q(0.95).toFixed(2) }) + "\n");
}

describe.skipIf(!enabled)("baseline benchmark", () => {
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "cm-bench-"));
    mkdirSync(join(base, "src"), { recursive: true });
    for (let f = 0; f < FILES; f++) {
      const body = Array.from({ length: LINES }, (_, l) => `export const v${f}_${l} = ${l}; // line ${l} needle${l % 50 === 0 ? "-hit" : ""}`).join("\n");
      writeFileSync(join(base, "src", `f${f}.ts`), body + "\n");
    }
    roots = [{ name: "r0", uri: uriOf(base), scheme: "file", authority: "", index: 0 }];
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("measures read, search and edit", async () => {
    const run = (tool: string, args: Record<string, unknown>) => CATALOG[tool]!.run(args, ctx(), env(tool, args));
    process.stdout.write(JSON.stringify({ fixture: { files: FILES, linesPerFile: LINES }, node: process.version, platform: process.platform }) + "\n");
    await measure("read_file", 50, () => run("read_file", { path: "src/f10.ts" }));
    await measure("search_text.literal", 10, () => run("search_text", { query: "needle0-hit", maxResults: 100 }));
    await measure("list_files", 10, () => run("list_files", { glob: "src/*.ts" }));
    let n = 0;
    await measure("read_file.anchors", 50, () => run("read_file", { path: "src/f10.ts", anchors: true }));
    await measure("read_file.outline", 20, () => run("read_file", { path: "src/f10.ts", outline: true }));
    await measure("ast_search", 20, () => run("ast_search", { pattern: "export const $A = $B;", path: "src/f10.ts", maxResults: 50 }));
    let m = 0;
    await measure("edit_lines.read+edit", 20, async () => {
      const r = await run("read_file", { path: "src/f30.ts", startLine: 5, endLine: 5, anchors: true });
      const anchor = /^(\d+#[0-9a-f]{4})\|/.exec(String(r.content[0]?.["text"]))![1]!;
      await run("edit_lines", { path: "src/f30.ts", edits: [{ op: "replace", start: anchor, lines: [`export const v30_4 = ${m++}; // changed`] }] });
    });
    await measure("edit_file", 20, () => run("edit_file", { path: "src/f20.ts", edits: [{ oldText: n++ % 2 ? "= 3; //" : "= 3; // ", newText: n % 2 ? "= 3; // " : "= 3; //" }] }));
  }, 120_000);

  it("measures git planning, atomic commits and isolated copies", async () => {
    const repo = join(base, "gitrepo");
    mkdirSync(repo);
    const git = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "b@example.com");
    git("config", "user.name", "B");
    for (let f = 0; f < 100; f++) writeFileSync(join(repo, `f${f}.txt`), Array.from({ length: 50 }, (_, l) => `line ${l}`).join("\n") + "\n");
    git("add", ".");
    git("commit", "-q", "-m", "seed");
    const grepo = [{ name: "g", uri: uriOf(repo), scheme: "file" as const, authority: "", index: 0 }];
    const run = (tool: string, args: Record<string, unknown>) => CATALOG[tool]!.run(args, { ...ctx(), roots: grepo }, { ...env(tool, args), activationGeneration: 1 });
    let k = 0;
    await measure("git_hunks", 20, () => run("git_hunks", {}));
    const cycle = async (): Promise<void> => {
      writeFileSync(join(repo, "f1.txt"), Array.from({ length: 50 }, (_, l) => (l === 3 ? `changed ${k++}` : `line ${l}`)).join("\n") + "\n");
      const plan = (await run("git_commit_plan", { groups: [{ message: "docs(f1): change a line", files: [{ path: "f1.txt" }] }] })).structuredContent;
      if (plan["valid"] !== true) throw new Error(JSON.stringify(plan["problems"]));
      await run("git_commit_apply", { planId: plan["planId"], planDigest: plan["planDigest"] });
    };
    await measure("git_commit_plan+apply (1 file, hooks off)", 5, cycle);
    const iso = isolationOf(native)!;
    let n = 0;
    await measure("isolation.create+remove (100-file repo)", 5, async () => {
      const id = `bench-${n++}`;
      const c = iso.create(repo, join(base, "scratch"), id);
      iso.remove(repo, c.path, join(base, "scratch"));
    });
  }, 300_000);
});
