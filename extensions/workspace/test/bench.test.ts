// Opt-in micro-benchmark of the read/search/edit tools on a generated fixture (CODEMCP_BENCH=1). Prints one JSON line per
// measurement; it asserts nothing about speed because timings depend on the host. The fake editor stands in for VS Code, so
// numbers cover the tool logic and filesystem access only, not editor providers.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/catalog.js";
import { ContextCache } from "../src/context.js";
import { ProcessSupervisor } from "../src/processes.js";
import { DebugRegistry } from "../src/debug.js";
import { ProposalStore } from "../src/edit.js";
import { CommitPlanStore } from "../src/gitops.js";
import { ReviewStore } from "../src/review.js";
import { ExperimentStore } from "../src/experiment.js";
import { nodeFileAccess } from "../src/files-node.js";
import { fakeEditor, uriOf, type OpenDocs } from "./support/fake-editor.js";

const enabled = process.env.CODEMCP_BENCH === "1";
const FILES = Number(process.env.CODEMCP_BENCH_FILES ?? 400);
const LINES = 200;
let base: string;
let roots: WorkspaceRoot[];
const open: OpenDocs = new Map();
const ac = new AbortController();
const proposals = new ProposalStore();
const editor = fakeEditor(open);
const processes = new ProcessSupervisor();
const debug = new DebugRegistry(editor.debug);
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: ac.signal, memory: () => undefined, context: new ContextCache(), proposals, commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug, agents: () => undefined, home: undefined, regex: undefined });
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
    await measure("edit_file", 20, () => run("edit_file", { path: "src/f20.ts", edits: [{ oldText: n++ % 2 ? "= 3; //" : "= 3; // ", newText: n % 2 ? "= 3; // " : "= 3; //" }] }));
  }, 120_000);
});
