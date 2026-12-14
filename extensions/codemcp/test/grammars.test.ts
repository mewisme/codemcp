// The downloader's host policy runs offline; the real download of pinned assets is opt-in (CODEMCP_NET_TESTS=1).
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { astOf } from "../src/workspace/ast.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { nodeGrammarFetch } from "../src/workspace/grammars.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const componentVersion = (JSON.parse(readFileSync(resolve(here, "..", "package.json"), "utf8")) as { version: string }).version;
const net = process.env.CODEMCP_NET_TESTS === "1";

describe("grammar downloader host policy", () => {
  const fetchIt = nodeGrammarFetch();
  const signal = new AbortController().signal;

  it("refuses any URL that is not https on a GitHub release host before making a request", async () => {
    for (const url of ["http://github.com/stencil-hq/x.zst", "https://example.com/x.zst", "https://github.com.evil.test/x.zst", "file:///etc/passwd", "https://127.0.0.1/x.zst"]) {
      await expect(fetchIt(url, 1000, signal), url).rejects.toMatchObject({ code: "InvalidRequest" });
    }
  });
});

describe.skipIf(!net)("pinned grammar assets over the real network", () => {
  let base: string;
  let roots: WorkspaceRoot[];
  const open = new Map<string, { text: string; dirty: boolean; version: number }>();
  const editor = fakeEditor(open);
  const ctxFor = (native: ReturnType<typeof loadNative>["api"]): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), agents: () => undefined, home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), ast: astOf(native), grammarFetch: () => nodeGrammarFetch() });
  const env = (tool: string): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 120_000 });

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "cm-net-"));
    mkdirSync(join(base, "w"), { recursive: true });
    writeFileSync(join(base, "w", "main.zig"), "pub fn main() void {\n    work(1);\n}\n");
    roots = [{ name: "r0", uri: uriOf(join(base, "w")), scheme: "file", authority: "", index: 0 }];
  });
  // the loaded native module keeps its staged file open on Windows: cleanup is best effort
  afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* still loaded */ } });

  it("downloads, verifies and installs a grammar on request, then searches with it", async () => {
    const native = loadNative(resolve(here, ".."), join(base, "stage"), { componentVersion, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api!;
    native.astSetGrammarDir(join(base, "grammars"));
    const c = ctxFor(native);
    await expect(CATALOG["ast_search"]!.run({ pattern: "work($A)", path: "main.zig" }, c, env("ast_search"))).rejects.toMatchObject({ code: "UnsupportedCapability" });
    const done = await CATALOG["ast_grammar_install"]!.run({ language: "zig" }, c, env("ast_grammar_install"));
    expect(done.structuredContent).toMatchObject({ language: "zig", state: "installed", alreadyInstalled: false });
    const again = await CATALOG["ast_grammar_install"]!.run({ language: "zig" }, c, env("ast_grammar_install"));
    expect(again.structuredContent).toMatchObject({ alreadyInstalled: true });
    const hit = await CATALOG["ast_search"]!.run({ pattern: "work($A)", path: "main.zig" }, c, env("ast_search"));
    expect((hit.structuredContent["matches"] as { captures: { A: { text: string } } }[])[0]?.captures.A.text).toBe("1");
    const status = await CATALOG["ast_grammars"]!.run({ state: "installed" }, c, env("ast_grammars"));
    expect((status.structuredContent["grammars"] as { language: string }[]).map((g) => g.language)).toEqual(["zig"]);
  }, 120_000);
});
