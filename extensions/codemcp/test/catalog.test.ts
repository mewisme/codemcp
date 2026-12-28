// Tool logic on real files with the fake editor (see support/fake-editor.ts). Real-editor behaviour is covered by the
// VS Code host suite.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import type { GrammarFetch } from "../src/workspace/grammars.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor, uriOf, type OpenDocs } from "./support/fake-editor.js";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadNative } from "../src/workspace/native.js";
import { astOf } from "../src/workspace/ast.js";
import { PROTOCOL_VERSION } from "@codemcp/protocol";

// The REAL native module provides linear-time regular expressions for search_text.
const here = dirname(fileURLToPath(import.meta.url));
const nativeApi = loadNative(resolve(here, ".."), join(tmpdir(), "cm-cat-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;

let base: string;
let a: string;
let b: string;
let outside: string;
let roots: WorkspaceRoot[];
const open: OpenDocs = new Map();
const editor = fakeEditor(open);
const files = nodeFileAccess(open);
const ac = new AbortController();
const proposals = new ProposalStore();
let fetchGrammar: GrammarFetch | undefined;
const processes = new ProcessSupervisor();
const debug = new DebugRegistry(editor.debug);
const ctx = (): ToolCtx => ({ files, editor, roots, signal: ac.signal, memory: () => undefined, context: new ContextCache(), proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug, home: undefined, regex: nativeApi ? (p, ci) => new nativeApi.RegexSearch(p, ci) : undefined, ast: astOf(nativeApi), edit: editOf(nativeApi), grammarFetch: () => fetchGrammar });
const env = (tool: string, category: ExecutionEnvelope["category"], args: Record<string, unknown>): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category, args, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown>) => CATALOG[tool]!.run(args, ctx(), env(tool, CATALOG[tool]!.category, args));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-cat-"));
  nativeApi?.astSetGrammarDir(join(base, "grammars"));
  [a, b, outside] = ["a", "b", "outside"].map((n) => join(base, n)) as [string, string, string];
  for (const d of [a, b, outside, join(a, "src"), join(a, "node_modules")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(a, "src", "main.ts"), "export const answer = 42;\nconsole.log(answer);\n");
  writeFileSync(join(a, "src", "util.ts"), "export function util() { return 'answer'; }\n");
  writeFileSync(join(a, "src", "data.unknownext"), "plain\n");
  writeFileSync(join(a, "notes.md"), "# Notes\nanswer is here\n");
  writeFileSync(join(a, "node_modules", "dep.js"), "answer");
  writeFileSync(join(a, "bin.dat"), Buffer.from([0, 1, 2]));
  writeFileSync(join(b, "other.txt"), "in b");
  writeFileSync(join(outside, "secret.txt"), "SECRET");
  try { symlinkSync(outside, join(a, "link-out"), "junction"); } catch { /* skipped below if missing */ }
  roots = [a, b].map((p, i) => ({ name: `r${i}`, uri: uriOf(p), scheme: "file", authority: "", index: i }));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("credential files are never handed to MCP clients", () => {
  it("read_file refuses secret stores, search skips them, lookalikes stay readable", async () => {
    mkdirSync(join(a, ".ssh"), { recursive: true });
    mkdirSync(join(a, ".git"), { recursive: true });
    for (const [p, body] of [[".env", "TOKEN=hunter2-secret-value"], [".env.local", "X=1"], [".ssh/id_rsa", "PRIVATE"], [".git/config", "[remote]"], ["server.pem", "PEM"], [".env.example", "TOKEN=changeme"], ["notes-key.txt", "plain"], [".ssh/id_rsa.pub", "pub"]] as const) writeFileSync(join(a, p), body);
    for (const p of [".env", ".env.local", ".ssh/id_rsa", ".git/config", "server.pem", ".ssh/id_rsa.pub"]) {
      await expect(run("read_file", { path: p }), p).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("holds credentials") });
    }
    for (const p of [".env.example", "notes-key.txt"]) expect(sc(await run("read_file", { path: p }))).toBeDefined();
    const hits = sc(await run("search_text", { query: "hunter2-secret-value" }));
    expect(hits["matches"]).toEqual([]);
    expect(JSON.stringify(hits)).not.toContain("hunter2");
    // the same applies to differently-cased and encoded spellings (they resolve to the same segments)
    await expect(run("read_file", { path: ".ENV" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("read_file", { path: "%2eenv" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("links never turn a credential file or an outside file into something readable", () => {
  const SECRET = "alias-secret-token-4711";
  let linked = true;
  beforeAll(() => {
    mkdirSync(join(a, ".ssh"), { recursive: true });
    writeFileSync(join(a, ".env"), `TOKEN=${SECRET}`);
    writeFileSync(join(a, ".ssh", "id_rsa"), SECRET);
    mkdirSync(join(base, "outside2"), { recursive: true });
    writeFileSync(join(base, "outside2", "alias-secret.txt"), SECRET);
    try {
      symlinkSync(join(a, ".env"), join(a, "alias.txt"), "file");
      symlinkSync(join(a, "alias.txt"), join(a, "alias2.txt"), "file");
      symlinkSync(join(a, ".ssh"), join(a, "keys"), "junction");
      symlinkSync(join(base, "outside2", "alias-secret.txt"), join(a, "out.txt"), "file");
      symlinkSync(join(a, "notes.md"), join(a, "plain-link.md"), "file");
    } catch {
      linked = false;
    }
  });
  const ALIASES = ["alias.txt", "alias2.txt", "keys/id_rsa", "out.txt"];
  const leak = (v: unknown) => expect(JSON.stringify(v)).not.toContain(SECRET);

  it("read_file, document_symbols and ast_search refuse aliases of credential files and outside files, without echoing content", async (ctx2) => {
    if (!linked) return ctx2.skip();
    for (const path of ALIASES) {
      for (const tool of ["read_file", "document_symbols"]) {
        const e = await run(tool, { path }).then(() => undefined, (x: unknown) => x);
        expect(e, `${tool} ${path}`).toMatchObject({ code: "InvalidRequest" });
        leak((e as Error).message);
      }
    }
    if (nativeApi) await expect(run("ast_search", { path: "alias.txt", pattern: "TOKEN" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("search_text and ast_search skip them, and an ordinary in-root link still reads", async (ctx2) => {
    if (!linked) return ctx2.skip();
    const original = editor.findFiles;
    editor.findFiles = async () => [...ALIASES, "plain-link.md", ".env"];
    try {
      const hits = sc(await run("search_text", { query: SECRET }));
      expect(hits["matches"]).toEqual([]);
      expect(hits["skippedFiles"]).toBeGreaterThanOrEqual(ALIASES.length);
      leak(hits);
      const ok = sc(await run("search_text", { query: "answer is here" }));
      expect((ok["matches"] as { path: string }[]).map((m) => m.path)).toEqual(["plain-link.md"]);
    } finally {
      editor.findFiles = original;
    }
    expect(sc(await run("read_file", { path: "plain-link.md" }))).toBeDefined();
  });

  it("a differently cased or encoded alias name is the same refusal", async (ctx2) => {
    if (!linked) return ctx2.skip();
    for (const path of ["KEYS/ID_RSA", "%6beys/id_rsa"]) {
      const e = await run("read_file", { path }).then(() => undefined, (x: unknown) => x);
      if (e === undefined) expect(process.platform === "win32" || process.platform === "darwin", path).toBe(false);
      else leak((e as Error).message);
    }
  });
});

describe("read tools", () => {
  it("list_files honours globs, excludes, limits and roots", async () => {
    expect(sc(await run("list_files", { pattern: "src/**/*.ts" }))["files"]).toEqual(["src/main.ts", "src/util.ts"]);
    const all = sc(await run("list_files", {}))["files"] as string[];
    expect(all).toContain("notes.md");
    expect(all.some((f) => f.includes("node_modules"))).toBe(false);
    expect(sc(await run("list_files", { maxResults: 1 }))).toMatchObject({ count: 1, truncated: true });
    expect(sc(await run("list_files", { root: 1 }))["files"]).toEqual(["other.txt"]);
    for (const bad of ["../*", "/etc/*", "a\\b"]) await expect(run("list_files", { pattern: bad })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("search_text cannot be frozen by a catastrophic pattern, and refuses what it cannot run safely", async () => {
    expect(nativeApi, "native module staged").toBeDefined();
    writeFileSync(join(a, "src", "evil.txt"), `${"a".repeat(60)}!\n`);
    const t0 = Date.now();
    const r = sc(await run("search_text", { query: "(a+)+$", regex: true, glob: "src/evil.txt" }));
    expect(Date.now() - t0, "linear-time engine").toBeLessThan(2000);
    expect(r["matches"]).toBeDefined();
    await expect(run("search_text", { query: "(unclosed", regex: true })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("search_text", { query: "x{1000}{1000}{1000}", regex: true })).rejects.toMatchObject({ code: "InvalidRequest" });
    const c = { ...ctx(), regex: undefined };
    await expect(CATALOG["search_text"]!.run({ query: "a+", regex: true }, c, env("search_text", "read", {}))).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(sc(await run("search_text", { query: "a+b", glob: "src/evil.txt" }))["matches"]).toEqual([]);
  });

  it("search_text finds literal and regex matches, prefers dirty buffers, skips binaries", async () => {
    const lit = sc(await run("search_text", { query: "answer", glob: "**/*.{ts,md}" }));
    expect((lit["matches"] as { path: string }[]).map((m) => m.path).sort()).toEqual(["notes.md", "src/main.ts", "src/main.ts", "src/util.ts"].sort());
    const rx = sc(await run("search_text", { query: "^export (const|function)", regex: true, glob: "src/*.ts" }));
    expect(rx["matches"]).toHaveLength(2);
    open.set(`${uriOf(a)}/src/util.ts`, { text: "// only in the editor: UNSAVED_MARKER\n", dirty: true, version: 2 });
    const dirty = sc(await run("search_text", { query: "UNSAVED_MARKER" }));
    expect(dirty["matches"]).toEqual([{ path: "src/util.ts", line: 1, column: 24, text: "// only in the editor: UNSAVED_MARKER" }]);
    open.clear();
    expect(sc(await run("search_text", { query: "ANSWER", caseSensitive: true, glob: "notes.md" }))["matches"]).toEqual([]);
    expect(sc(await run("search_text", { query: "x", glob: "bin.dat" }))).toMatchObject({ matches: [], skippedFiles: 1 });
    await expect(run("search_text", { query: "(", regex: true })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(sc(await run("search_text", { query: "answer", maxResults: 1 }))).toMatchObject({ truncated: true });
  });

  it("search_text refuses a literal query of several lines instead of finding nothing", async () => {
    for (const query of ["answer = 42;\nconsole", "answer\r\n"]) {
      await expect(run("search_text", { query, glob: "src/main.ts" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("one line at a time") });
    }
  });

  it("find_references leaves the declaration out unless it is asked for", async () => {
    const declaration = { uri: `${uriOf(a)}/src/main.ts`, line: 1, column: 14 };
    editor.defs = [declaration];
    editor.refs = [declaration, { ...declaration, line: 2, column: 13 }];
    const at = { path: "src/main.ts", line: 2, column: 13 };
    expect(sc(await run("find_references", at))).toMatchObject({ count: 1, locations: [{ path: "src/main.ts", line: 2, column: 13 }] });
    expect(sc(await run("find_references", { ...at, includeDeclaration: false }))["count"]).toBe(1);
    expect(sc(await run("find_references", { ...at, includeDeclaration: true }))["count"]).toBe(2);
  });

  it("get_diagnostics finds a file named in another case only where case does not count", async () => {
    editor.diagnosticsList = [{ uri: `${uriOf(a)}/src/main.ts`, line: 1, column: 1, severity: "error", message: "boom" }];
    const count = async (caseInsensitive: boolean) => sc(await CATALOG["get_diagnostics"]!.run({ path: "SRC/Main.ts" }, { ...ctx(), files: { ...files, caseInsensitive } }, env("get_diagnostics", "read", {})))["count"];
    expect(await count(true)).toBe(1);
    expect(await count(false)).toBe(0);
  });

  it("search_text cuts a long line before a character that does not fit, not inside it", async () => {
    writeFileSync(join(a, "src", "long.txt"), `needle${"x".repeat(293)}\u{1f600}tail\n`);
    const matches = sc(await run("search_text", { query: "needle", glob: "src/long.txt" }))["matches"] as { text: string }[];
    expect(matches.map((m) => m.text)).toEqual([`needle${"x".repeat(293)}`]);
  });

  it("diagnostics, symbols, definitions and references only expose locations inside the roots", async () => {
    editor.diagnosticsList = [
      { uri: `${uriOf(a)}/src/main.ts`, line: 3, column: 5, severity: "error", message: "boom", source: "ts", code: "2304" },
      { uri: `${uriOf(a)}/src/util.ts`, line: 1, column: 1, severity: "hint", message: "style" },
      { uri: `${uriOf(outside)}/secret.txt`, line: 1, column: 1, severity: "error", message: "leak" },
    ];
    const d = sc(await run("get_diagnostics", {}));
    expect(d["diagnostics"]).toEqual([{ root: 0, path: "src/main.ts", line: 3, column: 5, severity: "error", message: "boom", source: "ts", code: "2304" }]);
    expect(sc(await run("get_diagnostics", { severity: "hint" }))["count"]).toBe(2);
    expect(sc(await run("get_diagnostics", { path: "src/util.ts", severity: "hint" }))["count"]).toBe(1);
    const main = `${uriOf(a)}/src/main.ts`;
    editor.diagnosticsList = [{ uri: main, line: 1, column: 2, endLine: 1, endColumn: 9, severity: "error", message: "range", related: [{ uri: main, line: 2, column: 1, message: "declared here" }, { uri: `${uriOf(outside)}/secret.txt`, line: 1, column: 1, message: "outside" }] }];
    expect(sc(await run("get_diagnostics", {}))["diagnostics"]).toEqual([{ root: 0, path: "src/main.ts", line: 1, column: 2, endLine: 1, endColumn: 9, severity: "error", message: "range", relatedInformation: [{ root: 0, path: "src/main.ts", line: 2, column: 1, message: "declared here" }] }]);
    editor.symbolList = [{ name: "answer", kind: "Variable", uri: `${uriOf(a)}/src/main.ts`, line: 1, column: 14 }, { name: "answerElsewhere", kind: "Function", uri: `${uriOf(outside)}/x.ts`, line: 1, column: 1 }];
    expect((sc(await run("find_symbols", { query: "answer" }))["symbols"] as unknown[]).length).toBe(1);
    editor.defs = [{ uri: `${uriOf(a)}/src/main.ts`, line: 1, column: 14 }, { uri: "file:///c%3A/Windows/system.ini", line: 1, column: 1 }];
    expect(sc(await run("go_to_definition", { path: "src/main.ts", line: 2, column: 13 }))).toMatchObject({ count: 1, outsideWorkspace: 1 });
    editor.refs = [{ uri: `${uriOf(a)}/src/main.ts`, line: 2, column: 13 }];
    expect(sc(await run("find_references", { path: "src/main.ts", line: 1, column: 14 }))["count"]).toBe(1);
    await expect(run("go_to_definition", { path: "missing.ts", line: 1, column: 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("language intelligence beyond definitions", () => {
  it("returns the outline with read_file and names where it came from", async () => {
    const uri = `${uriOf(a)}/src/main.ts`;
    // no provider: the bundled grammar answers
    expect(sc(await run("read_file", { path: "src/main.ts", outline: true }))).toMatchObject({ outline: [{ name: "answer", kind: "constant" }], outlineSource: "ast:typescript" });
    expect(sc(await run("read_file", { path: "src/data.unknownext", outline: true }))).toMatchObject({ outline: [], outlineSource: "unavailable" });
    editor.outline[uri] = [{ name: "answer", kind: "Variable", startLine: 1, endLine: 1, children: [] }];
    const r = sc(await run("read_file", { path: "src/main.ts", outline: true }));
    expect(r).toMatchObject({ outlineSource: "documentSymbolProvider" });
    expect((r["outline"] as { name: string }[])[0]?.name).toBe("answer");
    expect(sc(await run("read_file", { path: "src/main.ts" }))["outline"]).toBeUndefined();
    expect(sc(await run("document_symbols", { path: "src/main.ts" }))).toMatchObject({ source: "documentSymbolProvider", path: "src/main.ts" });
  });

  it("returns hover text, implementations inside the roots only, and lists code actions without applying them", async () => {
    editor.hovers = ["const answer: 42", "x".repeat(5000)];
    const h = sc(await run("hover", { path: "src/main.ts", line: 1, column: 14 }));
    expect(h["count"]).toBe(2);
    expect(((h["hover"] as string[])[1] ?? "").length).toBe(4000);
    editor.impls = [{ uri: `${uriOf(a)}/src/util.ts`, line: 1, column: 17 }, { uri: "file:///c%3A/Windows/system.ini", line: 1, column: 1 }];
    expect(sc(await run("find_implementations", { path: "src/main.ts", line: 1, column: 14 }))).toMatchObject({ count: 1, outsideWorkspace: 1 });
    editor.actions = [{ title: "Add import", kind: "quickfix", isPreferred: true, hasEdit: true }];
    expect(sc(await run("code_actions", { path: "src/main.ts", startLine: 1 }))).toMatchObject({ count: 1, actions: [{ title: "Add import", hasEdit: true }] });
    await expect(run("hover", { path: "missing.ts", line: 1, column: 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("ast_search and the outline fallback (real native grammars)", () => {
  const items = (r: Awaited<ReturnType<typeof run>>) => sc(r)["matches"] as { path: string; text: string; startLine: number; captures: Record<string, { text: string }> }[];

  it("finds code by syntax in unsaved buffers, ignoring comments and strings", async () => {
    mkdirSync(join(a, "ast"), { recursive: true });
    writeFileSync(join(a, "ast", "one.ts"), "// legacy(1)\nconst s = 'legacy(2)';\nlegacy(3);\n");
    writeFileSync(join(a, "ast", "two.py"), "legacy(4)\n");
    writeFileSync(join(a, "ast", "notes.txt"), "legacy(5)\n");
    const r = await run("ast_search", { pattern: "legacy($A)", glob: "ast/*" });
    expect(items(r).map((m) => [m.path, m.captures["A"]?.text])).toEqual([["ast/one.ts", "3"], ["ast/two.py", "4"]]);
    expect(sc(r)).toMatchObject({ scannedFiles: 2, skippedFiles: 1 });
    // the buffer, not the stale disk text, is searched
    open.set(`${uriOf(a)}/ast/one.ts`, { text: "legacy(9);\n", dirty: true, version: 2 });
    try {
      expect(items(await run("ast_search", { pattern: "legacy($A)", path: "ast/one.ts" })).map((m) => m.captures["A"]?.text)).toEqual(["9"]);
    } finally {
      open.delete(`${uriOf(a)}/ast/one.ts`);
    }
  });

  it("refuses an invalid pattern for a named file, a forced language outside the grammars and a missing path", async () => {
    await expect(run("ast_search", { pattern: "fn (", path: "ast/one.ts", language: "typescript" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("ast_search", { pattern: "x", language: "cobol" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("ast_search", { pattern: "x", path: "ast/none.ts" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("ast_search", { pattern: "x", glob: "../*" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("never searches credential files and caps the results", async () => {
    writeFileSync(join(a, ".env.ts"), "legacy(7);\n");
    writeFileSync(join(a, "ast", "many.js"), Array.from({ length: 20 }, (_, i) => `legacy(${i});`).join("\n"));
    const all = await run("ast_search", { pattern: "legacy($A)", glob: "**/*.{ts,js}", maxResults: 5 });
    expect(items(all).length).toBe(5);
    expect(sc(all)["truncated"]).toBe(true);
    expect(items(all).some((m) => m.path.includes(".env"))).toBe(false);
  });

  it("falls back to the bundled grammar for outlines when no language server answers", async () => {
    writeFileSync(join(a, "ast", "shape.ts"), "export class Shape {\n  area() { return 0; }\n}\nfunction helper() {}\n");
    const doc = sc(await run("document_symbols", { path: "ast/shape.ts" }));
    expect(doc["source"]).toBe("ast:typescript");
    expect((doc["symbols"] as { name: string; children: { name: string }[] }[]).map((s) => s.name)).toEqual(["Shape", "helper"]);
    expect(sc(await run("read_file", { path: "ast/shape.ts", outline: true }))).toMatchObject({ outlineSource: "ast:typescript" });
    // a provider answer wins over the grammar
    editor.outline[`${uriOf(a)}/ast/shape.ts`] = [{ name: "fromProvider", kind: "Class", startLine: 1, endLine: 3, children: [] }];
    expect(sc(await run("document_symbols", { path: "ast/shape.ts" }))["source"]).toBe("documentSymbolProvider");
    delete editor.outline[`${uriOf(a)}/ast/shape.ts`];
    // no grammar and no provider
    expect(sc(await run("document_symbols", { path: "bin.dat" }))["source"]).toBe("unavailable");
  });
});

describe("anchored edits", () => {
  const anchors = async (path: string): Promise<Map<number, string>> => {
    const r = await run("read_file", { path, anchors: true });
    const m = new Map<number, string>();
    for (const l of String(r.content[0]?.["text"]).split("\n")) {
      const x = /^(\d+)#([0-9a-f]{4})\|/.exec(l);
      if (x) m.set(Number(x[1]), `${x[1]}#${x[2]}`);
    }
    return m;
  };

  it("reads with anchors and edits by them, keeping CRLF and reporting revisions", async () => {
    writeFileSync(join(a, "anch.txt"), "one\r\ntwo\r\nthree\r\n");
    const r = await run("read_file", { path: "anch.txt", anchors: true });
    expect(String(r.content[0]?.["text"])).toMatch(/^1#[0-9a-f]{4}\|one\n2#[0-9a-f]{4}\|two\n3#/);
    expect(sc(r)).toMatchObject({ anchored: true, lineCount: 3 });
    const an = await anchors("anch.txt");
    const out = sc(await run("edit_lines", { path: "anch.txt", expectedRevision: sc(r)["revision"], edits: [{ op: "replace", start: an.get(2), lines: ["TWO", "2b"] }] }));
    expect(out).toMatchObject({ applied: 1, linesAdded: 2, linesRemoved: 1 });
    expect(readFileSync(join(a, "anch.txt"), "utf8")).toBe("one\r\nTWO\r\n2b\r\nthree\r\n");
    expect(out["revisionBefore"]).toBe(sc(r)["revision"]);
    expect(out["revisionAfter"]).not.toBe(out["revisionBefore"]);
  });

  it("refuses the whole edit when a line changed and shows the current anchors", async () => {
    writeFileSync(join(a, "stale.txt"), "a\nb\nc\n");
    const an = await anchors("stale.txt");
    writeFileSync(join(a, "stale.txt"), "a\nB changed\nc\n");
    const err = await run("edit_lines", { path: "stale.txt", edits: [{ op: "replace", start: an.get(1), lines: ["A"] }, { op: "replace", start: an.get(2), lines: ["x"] }] }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "Conflict", message: expect.stringContaining("B changed") });
    expect(readFileSync(join(a, "stale.txt"), "utf8")).toBe("a\nB changed\nc\n");
  });

  it("refuses a stale revision, a stale version and credential files", async () => {
    writeFileSync(join(a, "rev.txt"), "a\n");
    const an = await anchors("rev.txt");
    const edits = [{ op: "replace", start: an.get(1), lines: ["b"] }];
    await expect(run("edit_lines", { path: "rev.txt", expectedRevision: "sha256:" + "0".repeat(64), edits })).rejects.toMatchObject({ code: "Conflict" });
    await expect(run("edit_lines", { path: "rev.txt", expectedVersion: 3, edits })).rejects.toMatchObject({ code: "Conflict" });
    writeFileSync(join(a, ".env"), "SECRET=1\n");
    await expect(run("edit_lines", { path: ".env", edits })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("edit_lines", { path: "rev.txt", edits: [{ op: "replace", start: "nope", lines: [] }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(readFileSync(join(a, "rev.txt"), "utf8")).toBe("a\n");
  });

  it("edits an open dirty buffer, not the disk, and refuses when the buffer moved on", async () => {
    writeFileSync(join(a, "buf.txt"), "disk\n");
    const uri = `${uriOf(a)}/buf.txt`;
    open.set(uri, { text: "buffer one\nbuffer two\n", dirty: true, version: 4 });
    try {
      const an = await anchors("buf.txt");
      const out = sc(await run("edit_lines", { path: "buf.txt", expectedVersion: 4, edits: [{ op: "insertAfter", at: an.get(1), lines: ["inserted"] }] }));
      expect(out).toMatchObject({ dirty: true, applied: 1 });
      expect(open.get(uri)?.text).toBe("buffer one\ninserted\nbuffer two\n");
      expect(readFileSync(join(a, "buf.txt"), "utf8")).toBe("disk\n");
      await expect(run("edit_lines", { path: "buf.txt", expectedVersion: 4, edits: [{ op: "insertAfter", at: an.get(1), lines: ["again"] }] })).rejects.toMatchObject({ code: "Conflict" });
    } finally {
      open.delete(uri);
    }
  });

  it("edit_file also honours expectedRevision", async () => {
    writeFileSync(join(a, "efr.txt"), "alpha\n");
    const rev = sc(await run("read_file", { path: "efr.txt" }))["revision"];
    writeFileSync(join(a, "efr.txt"), "alpha changed\n");
    await expect(run("edit_file", { path: "efr.txt", expectedRevision: rev, edits: [{ oldText: "alpha", newText: "x" }] })).rejects.toMatchObject({ code: "Conflict" });
  });
});

describe("edit proposals: lsp_rename and ast_rewrite with edit_apply", () => {
  const as = (caller: string, generation = 1): ExecutionEnvelope => ({ ...env("edit_apply", "write", {}), callerId: caller, activationGeneration: generation });
  const apply = (id: string, caller = "c", generation = 1) => CATALOG["edit_apply"]!.run({ proposalId: id }, ctx(), { ...as(caller, generation), args: { proposalId: id } });
  const preview = (args: Record<string, unknown>, caller = "c", generation = 1) => CATALOG["ast_rewrite"]!.run(args, ctx(), { ...as(caller, generation), tool: "ast_rewrite", category: "read", args });

  it("previews a rewrite with a diff, changes nothing, then applies it in every file at once", async () => {
    writeFileSync(join(a, "p1.ts"), "legacy(1);\nlegacy(2);\n");
    writeFileSync(join(a, "p2.ts"), "// legacy(3)\nlegacy(4);\n");
    const r = sc(await preview({ pattern: "legacy($A)", replacement: "modern($A, true)", glob: "p?.ts" }));
    expect(r).toMatchObject({ fileCount: 2, editCount: 3, kind: "rewrite" });
    expect(readFileSync(join(a, "p1.ts"), "utf8")).toBe("legacy(1);\nlegacy(2);\n");
    expect((r["files"] as { diff: string }[])[0]?.diff).toContain("+modern(1, true);");
    const out = sc(await apply(r["proposalId"] as string));
    expect(out).toMatchObject({ applied: 3 });
    expect(readFileSync(join(a, "p1.ts"), "utf8")).toBe("modern(1, true);\nmodern(2, true);\n");
    expect(readFileSync(join(a, "p2.ts"), "utf8")).toBe("// legacy(3)\nmodern(4, true);\n");
    // a proposal can be applied only once
    await expect(apply(r["proposalId"] as string)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("refuses a stale proposal (file or unsaved buffer changed) without applying any file", async () => {
    writeFileSync(join(a, "s1.ts"), "legacy(1);\n");
    writeFileSync(join(a, "s2.ts"), "legacy(2);\n");
    const r = sc(await preview({ pattern: "legacy($A)", replacement: "modern($A)", glob: "s?.ts" }));
    writeFileSync(join(a, "s2.ts"), "legacy(2); // edited meanwhile\n");
    await expect(apply(r["proposalId"] as string)).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("s2.ts") });
    expect(readFileSync(join(a, "s1.ts"), "utf8")).toBe("legacy(1);\n");
    const r2 = sc(await preview({ pattern: "legacy($A)", replacement: "modern($A)", path: "s1.ts" }));
    const uri = `${uriOf(a)}/s1.ts`;
    open.set(uri, { text: "legacy(1); // typed by the user\n", dirty: true, version: 9 });
    try {
      await expect(apply(r2["proposalId"] as string)).rejects.toMatchObject({ code: "Conflict" });
      expect(open.get(uri)?.text).toBe("legacy(1); // typed by the user\n");
    } finally {
      open.delete(uri);
    }
  });

  it("binds a proposal to its caller and activation and refuses unsafe rewrites", async () => {
    writeFileSync(join(a, "b1.ts"), "legacy(1);\n");
    const r = sc(await preview({ pattern: "legacy($A)", replacement: "modern($A)", path: "b1.ts" }, "alice", 5));
    const id = r["proposalId"] as string;
    await expect(apply(id, "mallory", 5)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(apply(id, "alice", 6)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(preview({ pattern: "legacy($A)", replacement: "modern($B)", path: "b1.ts" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(preview({ pattern: "legacy($A)", replacement: "modern(", path: "b1.ts" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("syntax errors") });
    await expect(preview({ pattern: "neverthere($A)", replacement: "x", path: "b1.ts" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(readFileSync(join(a, "b1.ts"), "utf8")).toBe("legacy(1);\n");
    expect(sc(await apply(id, "alice", 5))["applied"]).toBe(1);
  });

  it("turns the language server's rename into a proposal and refuses file operations and credential files", async () => {
    writeFileSync(join(a, "r1.ts"), "const oldName = 1;\nuse(oldName);\n");
    const uri = `${uriOf(a)}/r1.ts`;
    editor.rename = { files: [{ uri, edits: [{ start: 6, end: 13, newText: "newName" }, { start: 23, end: 30, newText: "newName" }] }] };
    const r = sc(await CATALOG["lsp_rename"]!.run({ path: "r1.ts", line: 1, column: 7, newName: "newName" }, ctx(), { ...as("c"), tool: "lsp_rename", category: "read" }));
    expect(r).toMatchObject({ kind: "rename", fileCount: 1, editCount: 2 });
    expect(readFileSync(join(a, "r1.ts"), "utf8")).toContain("oldName");
    await apply(r["proposalId"] as string);
    expect(readFileSync(join(a, "r1.ts"), "utf8")).toBe("const newName = 1;\nuse(newName);\n");
    editor.rename = { files: [], unsupported: "the rename also renames or creates files" };
    await expect(CATALOG["lsp_rename"]!.run({ path: "r1.ts", line: 1, column: 7, newName: "x" }, ctx(), { ...as("c"), tool: "lsp_rename", category: "read" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
    editor.rename = { files: [{ uri: `${uriOf(a)}/.env`, edits: [{ start: 0, end: 1, newText: "x" }] }] };
    await expect(CATALOG["lsp_rename"]!.run({ path: "r1.ts", line: 1, column: 7, newName: "x" }, ctx(), { ...as("c"), tool: "lsp_rename", category: "read" })).rejects.toMatchObject({ code: "InvalidRequest" });
    editor.rename = { files: [{ uri: "file:///c%3A/Windows/x.ts", edits: [{ start: 0, end: 1, newText: "x" }] }] };
    await expect(CATALOG["lsp_rename"]!.run({ path: "r1.ts", line: 1, column: 7, newName: "x" }, ctx(), { ...as("c"), tool: "lsp_rename", category: "read" })).rejects.toMatchObject({ code: "InvalidRequest" });
    editor.rename = { files: [] };
  });
});

describe("edit containment and what the editor really did", () => {
  const as = (caller = "c", generation = 1): ExecutionEnvelope => ({ ...env("edit_apply", "write", {}), callerId: caller, activationGeneration: generation });
  const apply = (id: string, save = false) => CATALOG["edit_apply"]!.run({ proposalId: id, save }, ctx(), { ...as(), args: { proposalId: id, save } });
  const rename = (files: { uri: string; edits: { start: number; end: number; newText: string }[] }[]) => {
    editor.rename = { files };
    return CATALOG["lsp_rename"]!.run({ path: "src/main.ts", line: 1, column: 14, newName: "x" }, ctx(), { ...as(), tool: "lsp_rename", category: "read" });
  };
  const e1 = [{ start: 0, end: 1, newText: "X" }];
  afterAll(() => { editor.rename = { files: [] }; });

  it("never accepts a URI from a language server by its prefix alone: traversal, encoded dots, query strings and sibling roots", async () => {
    for (const bad of [`${uriOf(a)}/src/../../outside/secret.txt`, `${uriOf(a)}/%2e%2e/outside/secret.txt`, `${uriOf(a)}/src/%2e%2e/%2e%2e/outside/secret.txt`, `${uriOf(a)}/src/main.ts?x=1`, `${uriOf(a)}/src/main.ts#frag`, `${uriOf(a)}x/src/main.ts`, `${uriOf(a)}/src%5Cmain.ts`]) {
      await expect(rename([{ uri: bad, edits: e1 }]), bad).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
  });

  it.skipIf(process.platform === "win32")("refuses a symlink that leads out of the workspace, also when it is swapped in after the preview", async () => {
    symlinkSync(outside, join(a, "escape"));
    try {
      await expect(rename([{ uri: `${uriOf(a)}/escape/secret.txt`, edits: e1 }])).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("outside") });
    } finally { rmSync(join(a, "escape")); }
    mkdirSync(join(a, "swap"), { recursive: true });
    writeFileSync(join(a, "swap", "f.ts"), "const v = 1;\n");
    writeFileSync(join(outside, "f.ts"), "const v = 1;\n");
    const p = sc(await rename([{ uri: `${uriOf(a)}/swap/f.ts`, edits: [{ start: 6, end: 7, newText: "w" }] }]));
    rmSync(join(a, "swap"), { recursive: true });
    symlinkSync(outside, join(a, "swap"));
    try {
      await expect(apply(p["proposalId"] as string)).rejects.toMatchObject({ code: "Conflict" });
      expect(readFileSync(join(outside, "f.ts"), "utf8")).toBe("const v = 1;\n");
    } finally { rmSync(join(a, "swap")); rmSync(join(outside, "f.ts"), { force: true }); }
  });

  it("reports each file's save on its own and never calls a refused or rewritten save a success", async () => {
    const mk = (n: string): string => { writeFileSync(join(a, n), "const v = 1;\n"); const u = `${uriOf(a)}/${n}`; open.set(u, { text: "const v = 1;\n", dirty: false, version: 1 }); return u; };
    const u1 = mk("sv1.ts");
    const u2 = mk("sv2.ts");
    const edits = [{ start: 6, end: 7, newText: "w" }];
    try {
      const p = sc(await rename([{ uri: u1, edits }, { uri: u2, edits }]));
      editor.refuseSave.add(u2);
      const r = sc(await apply(p["proposalId"] as string, true));
      expect(r).toMatchObject({ status: "applied_partially_saved", saved: false, notSaved: ["sv2.ts"] });
      expect((r["files"] as { path: string; saved: boolean; dirty: boolean }[]).map((f) => [f.path, f.saved, f.dirty])).toEqual([["sv1.ts", true, false], ["sv2.ts", false, true]]);
      expect(readFileSync(join(a, "sv1.ts"), "utf8")).toBe("const w = 1;\n");
      expect(readFileSync(join(a, "sv2.ts"), "utf8")).toBe("const v = 1;\n");
      // nothing saved at all
      mk("sv1.ts");
      mk("sv2.ts");
      editor.refuseSave.add(u1);
      const p2 = sc(await rename([{ uri: u1, edits }, { uri: u2, edits }]));
      expect(sc(await apply(p2["proposalId"] as string, true))).toMatchObject({ status: "applied_not_saved", saved: false });
      // a provider rewrote the text right after the edit: applied, but not verified
      editor.refuseSave.clear();
      mk("sv1.ts");
      editor.diverge.add(u1);
      const p3 = sc(await rename([{ uri: u1, edits }]));
      const out = await apply(p3["proposalId"] as string, true);
      expect(sc(out)).toMatchObject({ status: "applied_unverified", unverified: ["sv1.ts"] });
      expect(String(out.content[0]!["text"])).toContain("differs from the intended result");
    } finally {
      editor.refuseSave.clear();
      editor.diverge.clear();
      open.delete(u1);
      open.delete(u2);
    }
  });

  it("edit_file reports a refused save instead of claiming it", async () => {
    writeFileSync(join(a, "sv3.ts"), "let n = 1;\n");
    const u = `${uriOf(a)}/sv3.ts`;
    open.set(u, { text: "let n = 1;\n", dirty: false, version: 1 });
    editor.refuseSave.add(u);
    try {
      const r = sc(await run("edit_file", { path: "sv3.ts", edits: [{ oldText: "let n = 1;", newText: "let n = 2;" }], save: true }));
      expect(r).toMatchObject({ saved: false, saveFailed: true, dirty: true });
    } finally { editor.refuseSave.clear(); open.delete(u); }
  });
});

describe("limits are said, not hidden", () => {
  const listing = async <T>(paths: string[], f: () => Promise<T>): Promise<T> => {
    const real = editor.findFiles;
    editor.findFiles = async (_root, _glob, max) => paths.slice(0, max);
    try { return await f(); } finally { editor.findFiles = real; }
  };
  const absent = (n: number): string[] => Array.from({ length: n }, (_, i) => `gone/${i}.ts`);

  for (const [tool, args, limit] of [["search_text", { query: "limitcall" }, 5000], ["ast_search", { pattern: "limitcall($A)" }, 2000], ["ast_rewrite", { pattern: "limitcall($A)", replacement: "x($A)" }, 2000]] as const) {
    it(`${tool} says when the glob holds more files than the ${limit} it looks at`, async () => {
      writeFileSync(join(a, "limits.ts"), "limitcall(1);\n");
      const exact = sc(await listing(["limits.ts", ...absent(limit - 1)], () => run(tool, args)));
      expect(exact).toMatchObject({ filesTruncated: false, truncated: false });
      expect(exact["hint"]).toBeUndefined();
      const more = await listing(["limits.ts", ...absent(limit)], () => run(tool, args));
      expect(sc(more)).toMatchObject({ filesTruncated: true, truncated: false });
      expect(JSON.stringify(more.content)).toContain(`first ${limit} files`);
    }, 60_000);
  }

  it("ast_rewrite says when more matches remain, and only then", async () => {
    writeFileSync(join(a, "two.ts"), "limitcall(1);\nlimitcall(2);\n");
    writeFileSync(join(a, "three.ts"), "limitcall(3);\n");
    const of = (paths: string[], maxResults: number) => listing(paths, () => run("ast_rewrite", { pattern: "limitcall($A)", replacement: "x($A)", maxResults }));
    const one = await run("ast_rewrite", { path: "two.ts", pattern: "limitcall($A)", replacement: "x($A)", maxResults: 1 });
    expect(sc(one)).toMatchObject({ truncated: true, editCount: 1 });
    expect(String(one.content[0]!["text"])).toMatch(/NOT COMPLETE: more matches remain/);
    expect(sc(await of(["two.ts", "three.ts"], 2))).toMatchObject({ truncated: true, editCount: 2, fileCount: 1 });
    expect(sc(await of(["two.ts", "limits.ts"], 3))).toMatchObject({ truncated: false, editCount: 3 });
    writeFileSync(join(a, "none.ts"), "other();\n");
    expect(sc(await of(["two.ts", "none.ts"], 2))).toMatchObject({ truncated: false, editCount: 2 });
  });

  it("ast_rewrite refuses a template in the wrong metavariable form, over a glob too", async () => {
    for (const where of [{ path: "two.ts" }, { glob: "*.ts" }]) {
      await expect(run("ast_rewrite", { ...where, pattern: "limitcall($$$ARGS)", replacement: "x($ARGS)" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("write `$$$ARGS`") });
    }
  });
});

describe("grammar delivery for the 57-language registry", () => {
  const sc2 = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;

  it("reports 18 linked and 39 downloadable grammars and downloads nothing by itself", async () => {
    const r = sc2(await run("ast_grammars", {}));
    expect(r).toMatchObject({ total: 57, linked: 18, notInstalled: 39, installed: 0, invalid: 0, release: "v1" });
    expect((sc2(await run("ast_grammars", { state: "notInstalled" }))["grammars"] as { language: string; file: string; sha256: string }[]).map((g) => g.language)).toContain("zig");
    expect(sc2(await run("ast_grammars", { state: "linked" }))["grammars"]).toHaveLength(18);
  });

  it("lists files whose grammar is missing, fails clearly for a named file and never invents matches", async () => {
    mkdirSync(join(a, "zg"), { recursive: true });
    writeFileSync(join(a, "zg", "main.zig"), "pub fn main() void { work(1); }\n");
    writeFileSync(join(a, "zg", "main.ts"), "work(2);\n");
    const r = await run("ast_search", { pattern: "work($A)", glob: "zg/*" });
    expect(sc2(r)).toMatchObject({ missingGrammars: ["zig"], scannedFiles: 1 });
    expect((sc2(r)["matches"] as { path: string }[]).map((m) => m.path)).toEqual(["zg/main.ts"]);
    await expect(run("ast_search", { pattern: "work($A)", path: "zg/main.zig" })).rejects.toMatchObject({ code: "UnsupportedCapability", message: expect.stringContaining("ast_grammar_install") });
    expect(sc2(await run("document_symbols", { path: "zg/main.zig" }))).toMatchObject({ source: "unavailable", missingGrammar: "zig" });
    await expect(run("ast_rewrite", { pattern: "work($A)", replacement: "x($A)", path: "zg/main.zig" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });

  it("refuses to install when downloads are off, for linked or unknown languages, and rejects a wrong or oversized download", async () => {
    fetchGrammar = undefined;
    await expect(run("ast_grammar_install", { language: "zig" })).rejects.toMatchObject({ code: "UnsupportedCapability", message: expect.stringContaining("turned off") });
    const asked: { url: string; max: number }[] = [];
    fetchGrammar = async (url, max) => { asked.push({ url, max }); return Buffer.from("not a zstd module"); };
    await expect(run("ast_grammar_install", { language: "rust" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("linked") });
    await expect(run("ast_grammar_install", { language: "klingon" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(asked).toHaveLength(0);
    await expect(run("ast_grammar_install", { language: "zig" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(asked[0]?.url).toMatch(/^https:\/\/github\.com\/stencil-hq\/wasm-grammars\/releases\/download\/v1\/zig-[0-9a-f]{16}\.wasm\.zst$/);
    expect(asked[0]?.max).toBeGreaterThan(1_000_000);
    expect((sc2(await run("ast_grammars", { state: "notInstalled" }))["grammars"] as { language: string }[]).map((g) => g.language)).toContain("zig");
    fetchGrammar = async () => { throw new Error("offline"); };
    await expect(run("ast_grammar_install", { language: "zig" })).rejects.toThrow();
    fetchGrammar = undefined;
  });
});

describe("edit_file", () => {
  it("edits on disk when the file is not open and refuses an ambiguous or stale oldText", async () => {
    writeFileSync(join(a, "e.txt"), "alpha beta alpha\n");
    await expect(run("edit_file", { path: "e.txt", edits: [{ oldText: "alpha", newText: "x" }] })).rejects.toMatchObject({ code: "Conflict" });
    const r = await run("edit_file", { path: "e.txt", edits: [{ oldText: "beta", newText: "BETA" }] });
    expect(sc(r)).toMatchObject({ applied: 1, saved: false });
    expect(readFileSync(join(a, "e.txt"), "utf8")).toBe("alpha BETA alpha\n");
    await expect(run("edit_file", { path: "e.txt", edits: [{ oldText: "beta", newText: "x" }] })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("edits the editor buffer (not the disk) and enforces expectedVersion", async () => {
    writeFileSync(join(a, "d.txt"), "disk text\n");
    const uri = `${uriOf(a)}/d.txt`;
    open.set(uri, { text: "buffer text\n", dirty: true, version: 5 });
    await expect(run("edit_file", { path: "d.txt", expectedVersion: 4, edits: [{ oldText: "buffer", newText: "B" }] })).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("version 5") });
    expect(open.get(uri)!.text).toBe("buffer text\n");
    const ok = await run("edit_file", { path: "d.txt", expectedVersion: 5, edits: [{ oldText: "buffer", newText: "BUFFER" }] });
    expect(sc(ok)).toMatchObject({ version: 6, dirty: true });
    expect(open.get(uri)!.text).toBe("BUFFER text\n");
    expect(readFileSync(join(a, "d.txt"), "utf8")).toBe("disk text\n");
    // a version for a file that is not open cannot be honoured
    open.clear();
    await expect(run("edit_file", { path: "d.txt", expectedVersion: 1, edits: [{ oldText: "disk", newText: "D" }] })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("refuses binaries, directories, missing files and escapes", async () => {
    await expect(run("edit_file", { path: "bin.dat", edits: [{ oldText: "a", newText: "b" }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("edit_file", { path: "src", edits: [{ oldText: "a", newText: "b" }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("edit_file", { path: "nope.txt", edits: [{ oldText: "a", newText: "b" }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    for (const p of ["../outside/secret.txt", "/etc/passwd", "link-out/secret.txt"]) {
      await expect(run("edit_file", { path: p, edits: [{ oldText: "SECRET", newText: "x" }] }), p).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
  });
});

describe("write_file, delete_path, rename_path", () => {
  it("creates new files (with parents), refuses silent overwrite, overwrites on request", async () => {
    const r = await run("write_file", { path: "new/dir/f.txt", content: "hello" });
    expect(sc(r)).toMatchObject({ created: true });
    expect(readFileSync(join(a, "new", "dir", "f.txt"), "utf8")).toBe("hello");
    await expect(run("write_file", { path: "new/dir/f.txt", content: "x" })).rejects.toMatchObject({ code: "Conflict" });
    expect(sc(await run("write_file", { path: "new/dir/f.txt", content: "v2", overwrite: true }))).toMatchObject({ created: false });
    expect(readFileSync(join(a, "new", "dir", "f.txt"), "utf8")).toBe("v2");
    await expect(run("write_file", { path: "src", content: "x", overwrite: true })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("never writes outside the root, even through a link or a not-yet-existing path", async () => {
    for (const p of ["../outside/new.txt", "link-out/new.txt", "link-out/deep/er/new.txt"]) {
      await expect(run("write_file", { path: p, content: "pwn" }), p).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(readdirSync(outside)).toEqual(["secret.txt"]);
  });

  it("deletes files and (only with recursive) non-empty directories; the root itself is unreachable", async () => {
    writeFileSync(join(a, "del.txt"), "x");
    await run("delete_path", { path: "del.txt" });
    expect(existsSync(join(a, "del.txt"))).toBe(false);
    await expect(run("delete_path", { path: "new" })).rejects.toBeDefined();
    expect(existsSync(join(a, "new"))).toBe(true);
    await run("delete_path", { path: "new", recursive: true });
    expect(existsSync(join(a, "new"))).toBe(false);
    for (const p of [".", "", "..", "link-out/secret.txt"]) await expect(run("delete_path", { path: p }), p).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
  });

  it("renames inside a root, refuses an existing destination and a move into itself", async () => {
    mkdirSync(join(a, "rn"), { recursive: true });
    writeFileSync(join(a, "rn", "x.txt"), "x");
    await run("rename_path", { from: "rn/x.txt", to: "rn/y.txt" });
    expect(existsSync(join(a, "rn", "y.txt"))).toBe(true);
    writeFileSync(join(a, "rn", "z.txt"), "z");
    await expect(run("rename_path", { from: "rn/y.txt", to: "rn/z.txt" })).rejects.toMatchObject({ code: "Conflict" });
    await expect(run("rename_path", { from: "rn", to: "rn/inner" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("rename_path", { from: "rn/y.txt", to: "../outside/y.txt" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("rename_path", { from: "link-out/secret.txt", to: "stolen.txt" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(existsSync(join(a, "stolen.txt"))).toBe(false);
  });
});

describe("directories that protect files by their name", () => {
  it("are neither moved nor deleted, and nothing is taken out of a Git directory", async () => {
    for (const d of [".aws", ".ssh", ".gnupg", ".git/modules/x"]) mkdirSync(join(a, "vault", d), { recursive: true });
    writeFileSync(join(a, "vault", ".aws", "credentials"), "SECRET");
    writeFileSync(join(a, "vault", ".git", "modules", "x", "config"), "url = https://token@host");
    const refused = { code: "InvalidRequest", message: expect.stringContaining("does not move or delete") };
    for (const d of [".aws", ".ssh", ".gnupg", ".git"]) {
      await expect(run("rename_path", { from: `vault/${d}`, to: "vault/open" }), d).rejects.toMatchObject(refused);
      await expect(run("rename_path", { from: "src", to: `vault/new/${d}` }), d).rejects.toMatchObject(refused);
      await expect(run("delete_path", { path: `vault/${d}`, recursive: true }), d).rejects.toMatchObject(refused);
    }
    await expect(run("rename_path", { from: "vault/.git/modules", to: "vault/modules" })).rejects.toMatchObject(refused);
    await expect(run("read_file", { path: "vault/.git/modules/x/config" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("credentials") });
    expect(existsSync(join(a, "vault", ".aws", "credentials"))).toBe(true);
    // what lies beside them, or stays inside the Git directory, still moves
    await run("rename_path", { from: "vault/.git/modules", to: "vault/.git/other" });
    await run("rename_path", { from: "vault", to: "vault2" });
    expect(existsSync(join(a, "vault2", ".aws", "credentials"))).toBe(true);
  });
});

describe.runIf(process.platform === "win32" || process.platform === "darwin")("a change of letter case only", () => {
  it("renames the file, and still refuses another file or the same name", async () => {
    mkdirSync(join(a, "case"), { recursive: true });
    writeFileSync(join(a, "case", "foo.ts"), "x");
    await run("rename_path", { from: "case/foo.ts", to: "case/Foo.ts" });
    expect(readdirSync(join(a, "case"))).toEqual(["Foo.ts"]);
    await expect(run("rename_path", { from: "case/Foo.ts", to: "CASE/Foo.ts" })).rejects.toMatchObject({ code: "Conflict" });
    writeFileSync(join(a, "case", "bar.ts"), "y");
    await expect(run("rename_path", { from: "case/Foo.ts", to: "case/BAR.ts" })).rejects.toMatchObject({ code: "Conflict" });
  });
});

describe("run_command", () => {
  const node = `"${process.execPath}"`;
  it("runs in the root or a validated cwd, shows output in a visible terminal and returns the real exit code", async () => {
    const r = await run("run_command", { shell: "native", command: `${node} -e "console.log(process.cwd().split(/[\\\\/]/).pop())"`, cwd: "src" });
    expect(sc(r)).toMatchObject({ exitCode: 0, timedOut: false, cwd: "src", executionMode: "managed-process-terminal" });
    expect(String(r.content[0]!["text"])).toContain("src");
    const term = editor.terminals.at(-1)!;
    expect(term.title).toContain("CodeMCP:");
    expect(term.output).toContain("$ ");
    expect(term.status).toContain("exit code 0");
    const bad = await run("run_command", { shell: "native", command: `${node} -e "process.exit(3)"` });
    expect(sc(bad)["exitCode"]).toBe(3);
    expect(editor.terminals.at(-1)!.status).toContain("exit code 3");
  });

  it("tells the terminal how the run ended, correlates it with the call", async () => {
    const ok = await run("run_command", { shell: "native", command: `${node} -e "1"` });
    expect(sc(ok)["exitCode"]).toBe(0);
    expect(editor.terminals.at(-1)!).toMatchObject({ outcome: "success", info: { operationId: expect.any(String), callerId: expect.any(String) } });
    await run("run_command", { shell: "native", command: `${node} -e "process.exit(2)"` });
    expect(editor.terminals.at(-1)!.outcome).toBe("failure");
  });

  it("opens no terminal for a call it refuses before starting", async () => {
    const before = editor.terminals.length;
    await expect(run("run_command", { command: "echo x", shell: "embedded" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(editor.terminals.length).toBe(before);
  });

  it("refuses a cwd outside the root or that is not a directory", async () => {
    for (const cwd of ["../outside", "link-out", "notes.md", "missing"]) await expect(run("run_command", { shell: "native", command: "echo x", cwd }), cwd).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("reports timeouts and cancellation honestly", async () => {
    const t = await run("run_command", { shell: "native", command: `${node} -e "setInterval(()=>{},1000)"`, timeoutMs: 1000 });
    expect(sc(t)).toMatchObject({ timedOut: true });
    const stop = new AbortController();
    const p = CATALOG["run_command"]!.run({ shell: "native", command: `${node} -e "setInterval(()=>{},1000)"` }, { ...ctx(), signal: stop.signal }, env("run_command", "execute", {}));
    setTimeout(() => stop.abort(), 300);
    await expect(p).rejects.toMatchObject({ code: "Cancelled" });
    expect(editor.terminals.at(-1)!.status).toContain("Cancelled");
  }, 30_000);
});

describe("catalogue parity", () => {
  it("the host implements exactly the tools the gateway advertises (and vice versa)", () => {
    const rs = readFileSync(join(__dirname, "../../../crates/gateway/src/tools.rs"), "utf8");
    // browser_* tools run inside the gateway (the browser is on the local desktop), so the workspace host never implements them
    // subagent runs live in the gateway too
    const gatewayLocal = (n: string): boolean => n.startsWith("browser_") || n.startsWith("subagent_") || n === "plan_mode_enter";
    // The work plan tools are defined in plan_tools.rs (plan_mode_enter is answered by the gateway itself)
    const planRs = readFileSync(join(__dirname, "../../../crates/gateway/src/plan_tools.rs"), "utf8");
    const planDefs = [...planRs.matchAll(/def\(\s*"(plan_[a-z_]+)",\s*"[^"]*",\s*Category::(\w+),/g)].map((m) => [m[1]!, m[2]!.toLowerCase()] as const);
    const advertised = [...rs.matchAll(/^\s+name: "([a-z_]+)"\.into\(\),/gm)].map((m) => m[1]!).concat(planDefs.map(([n]) => n)).filter((n) => !gatewayLocal(n));
    // the trusted UI's own operations; they are not advertised tools
    const internal = ["operations_snapshot", "operations_stop", "operations_end"];
    const implemented = ["workspace_info", ...Object.keys(CATALOG).filter((n) => !internal.includes(n))];
    expect(implemented.sort()).toEqual(advertised.sort());
    const categories = [...rs.matchAll(/name: "([a-z_]+)"\.into\(\),[\s\S]*?category: Category::(\w+),/g)].map((m) => [m[1]!, m[2]!.toLowerCase()] as const).concat(planDefs);
    for (const [name, cat] of categories) if (name !== "workspace_info" && !gatewayLocal(name)) expect(CATALOG[name]!.category, name).toBe(cat);
  });
});
