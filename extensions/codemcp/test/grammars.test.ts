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
import { astOf, type AstApi } from "../src/workspace/ast.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { nodeGrammarFetch, type GrammarFetch } from "../src/workspace/grammars.js";
import { loadNative, type NativeApi } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const componentVersion = (JSON.parse(readFileSync(resolve(here, "..", "package.json"), "utf8")) as { version: string }).version;
const net = process.env.CODEMCP_NET_TESTS === "1";

type Documents = Map<string, { text: string; dirty: boolean; version: number }>;

function ctxOf(ast: AstApi | undefined, roots: WorkspaceRoot[], open: Documents): ToolCtx {
  const editor = fakeEditor(open);
  return { files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), ast, grammarFetch: () => nodeGrammarFetch() };
}

const env = (tool: string): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 120_000 });

describe("grammar downloader host policy", () => {
  const fetchIt = nodeGrammarFetch();
  const signal = new AbortController().signal;

  it("refuses any URL that is not https on a GitHub release host before making a request", async () => {
    for (const url of ["http://github.com/stencil-hq/x.zst", "https://example.com/x.zst", "https://github.com.evil.test/x.zst", "file:///etc/passwd", "https://127.0.0.1/x.zst"]) {
      await expect(fetchIt(url, 1000, signal), url).rejects.toMatchObject({ code: "InvalidRequest" });
    }
  });
});

describe("ast_search over files the engine refuses", () => {
  let base: string;
  let c: ToolCtx;
  const refuse = (code: string, message: string): never => { throw new Error(JSON.stringify({ code, message })); };
  // The module's functions as the host sees them: the text of a file decides how its parse ends.
  const module = {
    astLanguageForPath: (path: string) => ({ ts: "typescript", rb: "ruby" })[path.split(".").pop()!] ?? null,
    astResolveLanguage: (alias: string) => alias,
    astSearch(_language: string, source: string, pattern: string) {
      if (pattern === "fn (") refuse("InvalidRequest", "the pattern is not valid ruby code");
      if (source.startsWith("unparsable")) refuse("InvalidRequest", "the source could not be parsed");
      if (source.startsWith("large")) refuse("InvalidRequest", "source is larger than 4194304 bytes");
      if (source.startsWith("crash")) refuse("Internal", "boom");
      return JSON.stringify({ matches: [{ text: source }], truncated: false, hasParseErrors: false });
    },
  } as unknown as NativeApi;
  const search = (args: Record<string, unknown>) => CATALOG["ast_search"]!.run({ pattern: "f($A)", ...args }, c, env("ast_search"));

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "cm-astglob-"));
    for (const [name, text] of [["ok/a.ts", "f(1)"], ["ok/b.rb", "unparsable"], ["ok/c.rb", "large"], ["ok/d.rb", "f(2)"], ["ok/e.ts", "f(3)"], ["crash/a.ts", "f(1)"], ["crash/b.rb", "crash"]] as const) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      writeFileSync(join(base, name), text);
    }
    c = ctxOf(astOf(module), [{ name: "r0", uri: uriOf(base), scheme: "file", authority: "", index: 0 }], new Map());
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("skips and counts a file that cannot be parsed or is too large, and searches the rest", async () => {
    const all = (await search({ glob: "ok/*" })).structuredContent;
    expect((all["matches"] as { path: string }[]).map((m) => m.path)).toEqual(["ok/a.ts", "ok/d.rb", "ok/e.ts"]);
    expect(all).toMatchObject({ scannedFiles: 3, skippedFiles: 2, patternInvalidFor: [], missingGrammars: [], truncated: false });
    const ruby = (await search({ glob: "ok/*", language: "ruby" })).structuredContent;
    expect(ruby).toMatchObject({ count: 1, scannedFiles: 1, skippedFiles: 4 });
  });

  it("still fails for a named file, for a pattern the only language refuses, and for an internal failure", async () => {
    await expect(search({ path: "ok/b.rb" })).rejects.toMatchObject({ code: "InvalidRequest", message: "the source could not be parsed" });
    await expect(search({ glob: "ok/*", language: "ruby", pattern: "fn (" })).rejects.toMatchObject({ code: "InvalidRequest", message: "the pattern is not valid ruby code" });
    await expect(search({ glob: "crash/*" })).rejects.toMatchObject({ code: "Internal" });
  });
});

describe("ast_grammar_install shared by several callers", () => {
  const module = {
    astSearch: () => "",
    astGrammarStatus: () => JSON.stringify({ release: "r1", grammars: ["zig", "ada"].map((language) => ({ language, kind: "wasm", state: "notInstalled", file: `${language}.wasm`, size: 10 })) }),
    astGrammarInstall: (language: string) => JSON.stringify({ language, kind: "wasm", state: "installed" }),
  } as unknown as NativeApi;
  const setup = (language: string) => {
    const fetches: { signal: AbortSignal; finish: () => void }[] = [];
    const grammarFetch = (): GrammarFetch => (_url, _max, signal) =>
      new Promise((resolve, reject) => {
        fetches.push({ signal, finish: () => resolve(new Uint8Array(1)) });
        signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    const install = (signal: AbortSignal) => CATALOG["ast_grammar_install"]!.run({ language }, { ...ctxOf(astOf(module), [], new Map()), grammarFetch, signal }, env("ast_grammar_install"));
    return { fetches, install };
  };

  it("goes on for the others when one is cancelled, and lets that one go at once", async () => {
    const { fetches, install } = setup("zig");
    const first = new AbortController();
    const a = install(first.signal);
    const b = install(new AbortController().signal);
    first.abort();
    await expect(a).rejects.toMatchObject({ code: "Cancelled" });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.signal.aborted).toBe(false);
    fetches[0]!.finish();
    expect((await b).structuredContent).toMatchObject({ language: "zig", state: "installed" });
  });

  it("stops the download when the last one is cancelled, and a later call starts its own", async () => {
    const { fetches, install } = setup("ada");
    const both = [new AbortController(), new AbortController()];
    const calls = both.map((c) => install(c.signal));
    for (const c of both) c.abort();
    for (const c of calls) await expect(c).rejects.toMatchObject({ code: "Cancelled" });
    expect(fetches[0]!.signal.aborted).toBe(true);
    const later = install(new AbortController().signal);
    expect(fetches).toHaveLength(2);
    fetches[1]!.finish();
    expect((await later).structuredContent).toMatchObject({ state: "installed" });
  });
});

describe.skipIf(!net)("pinned grammar assets over the real network", () => {
  let base: string;
  let roots: WorkspaceRoot[];
  const open: Documents = new Map();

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
    // with the parse cache, as the host builds it
    const cached = astOf(native, new native.AstCache!(8, 8 * 1024 * 1024))!;
    const plain = astOf(native)!;
    const c = ctxOf(cached, roots, open);
    await expect(CATALOG["ast_search"]!.run({ pattern: "work($A)", path: "main.zig" }, c, env("ast_search"))).rejects.toMatchObject({ code: "UnsupportedCapability" });
    const done = await CATALOG["ast_grammar_install"]!.run({ language: "zig" }, c, env("ast_grammar_install"));
    expect(done.structuredContent).toMatchObject({ language: "zig", state: "installed", alreadyInstalled: false });
    const again = await CATALOG["ast_grammar_install"]!.run({ language: "zig" }, c, env("ast_grammar_install"));
    expect(again.structuredContent).toMatchObject({ alreadyInstalled: true });
    const hit = await CATALOG["ast_search"]!.run({ pattern: "work($A)", path: "main.zig" }, c, env("ast_search"));
    expect((hit.structuredContent["matches"] as { captures: { A: { text: string } } }[])[0]?.captures.A.text).toBe("1");
    for (const text of ["pub fn main() void {\n    work(1);\n}\n", "pub fn main() void {\n    work(1);\n    work(\"é😀\");\n}\n"]) {
      expect(cached.search("zig", text, "work($A)", 10, 300, "0:main.zig")).toBe(plain.search("zig", text, "work($A)", 10, 300));
      expect(cached.outline("zig", text, 10, "0:main.zig")).toBe(plain.outline("zig", text, 10));
      expect(cached.rewrite("zig", text, "work($A)", "play($A)", 10, "0:main.zig")).toBe(plain.rewrite("zig", text, "work($A)", "play($A)", 10));
    }
    const status = await CATALOG["ast_grammars"]!.run({ state: "installed" }, c, env("ast_grammars"));
    expect((status.structuredContent["grammars"] as { language: string }[]).map((g) => g.language)).toEqual(["zig"]);
  }, 120_000);
});
