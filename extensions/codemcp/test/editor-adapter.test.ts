// The real VS Code adapter (editor.ts, activate.ts) under the edit tools, over real files and a stand-in for the `vscode`
// module: which open document a name means, and that an edit only lands in the text it was planned on.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { vscodeFileAccess } from "../src/workspace/activate.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal, journalled } from "../src/workspace/changes.js";
import { ProposalStore, type EditApi } from "../src/workspace/edit.js";
import { documentKey, vscodeEditor } from "../src/workspace/editor.js";
import { readFile } from "../src/workspace/files.js";
import { planEdits, type TextEdit } from "../src/workspace/textedit.js";
import { Doc, Uri, state } from "./support/fake-vscode.js";

// A hoisted factory cannot use a static import.
vi.mock("vscode", async () => (await import("./support/fake-vscode.js")).vscode);

const foldsCase = process.platform === "win32" || process.platform === "darwin";
const signal = new AbortController().signal;

/** Edits given as text pairs instead of anchors: what is tested is where the result lands, not the anchor format. */
const edit: EditApi = {
  anchoredView: (t) => t,
  diff: () => "diff",
  applyAnchored(text, json) {
    const replacements = planEdits(text, JSON.parse(json) as TextEdit[]);
    return { replacements, newText: replacements.reduceRight((t, r) => t.slice(0, r.start) + r.newText + t.slice(r.end), text), linesAdded: 0, linesRemoved: 0 };
  },
};
/** Rewrites the first `pattern` found, taken literally. */
const ast = {
  resolveLanguage: () => "typescript",
  languageFor: () => "typescript",
  rewrite(_lang: string, text: string, pattern: string, newText: string) {
    const startByte = Buffer.byteLength(text.slice(0, text.indexOf(pattern)));
    return JSON.stringify({ edits: text.includes(pattern) ? [{ startByte, endByte: startByte + Buffer.byteLength(pattern), newText }] : [], skippedNested: 0, hasParseErrors: false, introducesParseErrors: false, truncated: false });
  },
};

let dir: string;
let roots: WorkspaceRoot[];
let ctx: ToolCtx;
let journal: ChangeJournal;
const env: ExecutionEnvelope = { requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "i", activationGeneration: 1, tool: "edit_file", category: "write", args: {}, deadlineUnixMs: Date.now() + 600_000 };

const write = (rel: string, text: string): void => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const disk = (rel: string): string => readFileSync(join(dir, rel), "utf8");
const run = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => (await CATALOG[tool]!.run(args, ctx, env)).structuredContent;
const uriOf = (rel: string): Uri => Uri.parse(pathToFileURL(join(dir, rel)).toString());
/** Opens `rel` with unsaved text. */
const typeInto = (rel: string, text: string): Doc => {
  const doc = new Doc(uriOf(rel), disk(rel));
  doc.change(text);
  state.docs.push(doc);
  return doc;
};
const documentOf = (rel: string): Doc => state.docs.find((d) => d.uri.toString() === uriOf(rel).toString())!;

beforeEach(() => {
  state.reset();
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-adapter-")));
  roots = [{ name: "r", uri: Uri.parse(pathToFileURL(dir).toString()).toString(), scheme: "file", authority: "", index: 0 }];
  const files = vscodeFileAccess();
  journal = new ChangeJournal();
  ctx = { files, editor: journalled(vscodeEditor([]), files, roots, journal, env, () => true), roots, signal, edit, ast, proposals: new ProposalStore() } as unknown as ToolCtx;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("which open document a name means", () => {
  it("folds letter case for files on a case-insensitive file system only", () => {
    const key = (uri: string, ci: boolean): string => documentKey(Uri.parse(uri) as never, ci);
    expect(key("file:///w/app/(group)/a!'*.ts", false)).toBe(key("file:///w/app/%28group%29/a%21%27%2A.ts", false));
    expect(key("file:///w/SRC/%C3%89.ts", true)).toBe(key("file:///w/src/%C3%A9.ts", true));
    expect(key("file:///w/SRC/a.ts", false)).not.toBe(key("file:///w/src/a.ts", false));
    expect(key("vscode-vfs://github/o/SRC/a.ts", true)).not.toBe(key("vscode-vfs://github/o/src/a.ts", true));
    // a file whose name really holds "%28" is another file
    expect(key("file:///w/%2528.ts", true)).not.toBe(key("file:///w/%28.ts", true));
  });

  for (const rel of ["app/(group)/page.tsx", "it's! (1).ts", "plain.ts", "caf\u00e9/#1 100%.ts"]) {
    it(`reads and edits the unsaved text of ${rel}`, async () => {
      write(rel, "one\ntwo\n");
      const doc = typeInto(rel, "// a new first line\none\ntwo\n");
      const read = await readFile(ctx.files, roots, { path: rel });
      expect(read.structuredContent).toMatchObject({ source: "editorBuffer", dirty: true, version: 2 });
      expect(await run("edit_file", { path: rel, edits: [{ oldText: "two", newText: "TWO" }] })).toMatchObject({ verified: true, dirty: true });
      expect(doc.text).toBe("// a new first line\none\nTWO\n");
      expect(await run("edit_lines", { path: rel, edits: [{ oldText: "one", newText: "ONE" }] })).toMatchObject({ verified: true });
      expect(doc.text).toBe("// a new first line\nONE\nTWO\n");
      expect(disk(rel)).toBe("one\ntwo\n");
    });
  }

  it("does not take a closed document for an open one", () => {
    write("a.ts", "one\n");
    typeInto("a.ts", "old\n").isClosed = true;
    expect(ctx.files.openDocument(uriOf("a.ts").toString())).toBeUndefined();
    const live = typeInto("a.ts", "new\n");
    expect(ctx.files.openDocument(uriOf("a.ts").toString())?.text).toBe(live.text);
  });

  it.runIf(foldsCase)("finds and edits the document of a name in another letter case, still fenced by its version", async () => {
    write("src/Main.ts", "one\ntwo\n");
    const doc = typeInto("src/Main.ts", "zero\none\ntwo\n");
    expect((await readFile(ctx.files, roots, { path: "SRC/main.ts" })).structuredContent).toMatchObject({ source: "editorBuffer", dirty: true });
    await run("edit_file", { path: "SRC/main.ts", edits: [{ oldText: "two", newText: "TWO" }] });
    expect(doc.text).toBe("zero\none\nTWO\n");
    state.beforeApply = () => doc.change("typed\n");
    await expect(run("edit_file", { path: "SRC/main.ts", edits: [{ oldText: "TWO", newText: "2" }] })).rejects.toMatchObject({ code: "Conflict" });
    expect(doc.text).toBe("typed\n");
  });

  it("reports a rewrite of such a file as applied and saved", async () => {
    write("app/(group)/page.tsx", "old(1);\n");
    const p = await run("ast_rewrite", { path: "app/(group)/page.tsx", pattern: "old", replacement: "fresh" });
    expect(await run("edit_apply", { proposalId: p["proposalId"], save: true })).toMatchObject({ status: "applied_saved", files: [{ verified: true, saved: true, dirty: false }] });
    expect(disk("app/(group)/page.tsx")).toBe("fresh(1);\n");
  });
});

describe("a file that is not UTF-8", () => {
  const latin1 = Buffer.from("caf\xe9 = 1;\nlimit = 10;\n", "latin1");
  const bytes = (rel: string): Buffer => readFileSync(join(dir, rel));
  const attempts: [string, Record<string, unknown>][] = [
    ["edit_file", { edits: [{ oldText: "10", newText: "20" }], save: true }],
    ["edit_lines", { edits: [{ oldText: "10", newText: "20" }], save: true }],
    ["ast_rewrite", { pattern: "limit", replacement: "bound" }],
  ];
  const refused = { code: "InvalidRequest", message: expect.stringContaining("not UTF-8 text") };

  it("is read with a flag and refused by every edit, closed or open", async () => {
    write("l.ts", "");
    writeFileSync(join(dir, "l.ts"), latin1);
    for (const state_ of ["closed", "open"]) {
      if (state_ === "open") state.docs.push(new Doc(uriOf("l.ts"), new TextDecoder().decode(latin1)));
      expect((await readFile(ctx.files, roots, { path: "l.ts" })).structuredContent, state_).toMatchObject({ lossy: true });
      for (const [tool, args] of attempts) await expect(run(tool, { path: "l.ts", ...args }), `${tool} ${state_}`).rejects.toMatchObject(refused);
    }
    expect(state.sent).toBe(0);
    expect(bytes("l.ts").equals(latin1)).toBe(true);
  });

  it("over a glob is left out and counted", async () => {
    writeFileSync(join(dir, "l.ts"), latin1);
    write("good.ts", "limit = 10;\n");
    ctx = { ...ctx, editor: { ...ctx.editor, findFiles: async () => ["l.ts", "good.ts"] } };
    expect(await run("ast_rewrite", { glob: "*.ts", pattern: "limit", replacement: "bound" })).toMatchObject({ skippedFiles: 1, files: [{ path: "good.ts" }] });
  });

  it("is edited normally once the editor decoded it properly, and a real U+FFFD in a UTF-8 file is no failure", async () => {
    writeFileSync(join(dir, "l.ts"), latin1);
    const doc = new Doc(uriOf("l.ts"), latin1.toString("latin1"));
    state.docs.push(doc);
    expect((await readFile(ctx.files, roots, { path: "l.ts" })).structuredContent).not.toHaveProperty("lossy");
    expect(await run("edit_file", { path: "l.ts", edits: [{ oldText: "10", newText: "20" }] })).toMatchObject({ verified: true });
    expect(doc.text).toBe("caf\u00e9 = 1;\nlimit = 20;\n");
    write("u.ts", "a = '\uFFFD';\n");
    expect((await readFile(ctx.files, roots, { path: "u.ts" })).structuredContent).not.toHaveProperty("lossy");
    expect(await run("edit_file", { path: "u.ts", edits: [{ oldText: "a", newText: "b" }], save: true })).toMatchObject({ saved: true });
  });

  it("whose bytes happen to be valid UTF-8 is taken from the editor when that names another encoding", async () => {
    write("jis.ts", "\u001b$B$\"\u001b(B\n");
    const doc = new Doc(uriOf("jis.ts"), "\u3042\n");
    doc.encoding = "iso2022jp";
    state.docs.push(doc);
    const r = await readFile(ctx.files, roots, { path: "jis.ts" });
    expect(r).toMatchObject({ content: [{ text: "\u3042\n" }], structuredContent: { source: "editorBuffer" } });
  });
});

describe("one revision for one text", () => {
  for (const tool of ["edit_file", "edit_lines"]) {
    it(`${tool} accepts the revision read_file gave for a file with a BOM, closed and open`, async () => {
      write("b.ps1", "\uFEFFa\r\nlimit = 10;\r\n");
      const closed = (await readFile(ctx.files, roots, { path: "b.ps1" })).structuredContent;
      expect(closed).toMatchObject({ source: "disk", lineCount: 2 });
      await ctx.editor.applyTextEdits(uriOf("b.ps1").toString(), [], { baseText: "a\r\nlimit = 10;\r\n", save: false }); // opens it
      documentOf("b.ps1").isDirty = false;
      const opened = (await readFile(ctx.files, roots, { path: "b.ps1" })).structuredContent;
      expect(opened).toMatchObject({ source: "editorBuffer", revision: closed["revision"] });
      expect(await run(tool, { path: "b.ps1", expectedRevision: opened["revision"], edits: [{ oldText: "10", newText: "20" }] })).toMatchObject({ verified: true });
      state.docs = [];
      const out = await run(tool, { path: "b.ps1", expectedRevision: closed["revision"], edits: [{ oldText: "10", newText: "20" }], save: true });
      expect(out["revisionAfter"]).toBe((await readFile(ctx.files, roots, { path: "b.ps1" })).structuredContent["revision"]);
    });
  }
});

describe("the editor changes what it is given", () => {
  it("new lines take the line endings of the document and the edit still counts as the caller's", async () => {
    write("c.ts", "a\r\nold(1);\r\nz\r\n");
    expect(await run("edit_file", { path: "c.ts", edits: [{ oldText: "a", newText: "a1\na2" }], save: true })).toMatchObject({ verified: true });
    const p = await run("ast_rewrite", { path: "c.ts", pattern: "old", replacement: "first();\nfresh" });
    expect(await run("edit_apply", { proposalId: p["proposalId"], save: true })).toMatchObject({ status: "applied_saved", files: [{ verified: true }] });
    expect(disk("c.ts")).toBe("a1\r\na2\r\nfirst();\r\nfresh(1);\r\nz\r\n");
    expect(journal.list("c", { limit: 5 }).map((r) => r.evidence)).toEqual(["verified", "verified"]);
    expect(journal.attribute(roots[0]!.uri, "c.ts", disk("c.ts")).owners).toEqual([1, 1, 1, 1, 0]);
  });

  it("a formatter on save: the revision is that of the saved text and its lines are nobody's", async () => {
    const tidy = (t: string): string => t.replace(/ +$/gm, "");
    const revision = async (rel: string): Promise<unknown> => (await readFile(ctx.files, roots, { path: rel })).structuredContent["revision"];
    const owners = (rel: string): number[] => journal.attribute(roots[0]!.uri, rel, disk(rel)).owners;
    for (const tool of ["edit_file", "edit_lines"]) {
      write(`${tool}.ts`, "one\ntwo\nthree   \n");
      state.onSave = tidy;
      const out = await run(tool, { path: `${tool}.ts`, edits: [{ oldText: "one", newText: "ONE" }], save: true });
      expect(out).toMatchObject({ verified: true, saved: true, changedOnSave: true, revisionAfter: await revision(`${tool}.ts`) });
      expect(disk(`${tool}.ts`)).toBe("ONE\ntwo\nthree\n");
      expect(owners(`${tool}.ts`)).toEqual([1, 0, 0]);
      // nothing left to format: nothing to report
      expect(await run(tool, { path: `${tool}.ts`, expectedRevision: out["revisionAfter"], edits: [{ oldText: "two", newText: "TWO" }], save: true })).not.toHaveProperty("changedOnSave");
    }
    write("p.ts", "old(1);\nrest   \n");
    const p = await run("ast_rewrite", { path: "p.ts", pattern: "old", replacement: "fresh" });
    expect(await run("edit_apply", { proposalId: p["proposalId"], save: true })).toMatchObject({ status: "applied_saved", files: [{ changedOnSave: true, revisionAfter: await revision("p.ts") }] });
    expect(owners("p.ts")).toEqual([1, 0]);
  });
});

describe("a document older than the disk", () => {
  /** A clean open document, and then a command that rewrites the file behind the editor's back. */
  const behind = (rel: string, text: string, now: string): Doc => {
    write(rel, text);
    const doc = new Doc(uriOf(rel), text);
    state.docs.push(doc);
    write(rel, now);
    return doc;
  };

  it("is read from the disk, by every tool that reads text", async () => {
    behind("s.ts", "alpha = 1;\n", "gamma = 1;\n");
    expect(await readFile(ctx.files, roots, { path: "s.ts" })).toMatchObject({ content: [{ text: "gamma = 1;\n" }], structuredContent: { source: "disk", dirty: false, version: null } });
    ctx = { ...ctx, editor: { ...ctx.editor, findFiles: async () => ["s.ts"] } };
    expect((await run("search_text", { query: "gamma" }))["matches"]).toHaveLength(1);
    expect((await run("search_text", { query: "alpha" }))["matches"]).toHaveLength(0);
  });

  it("is not edited while the editor holds the old text", async () => {
    const doc = behind("s.ts", "alpha = 1;\nb\n", "gamma = 1;\nb\n");
    await expect(run("edit_file", { path: "s.ts", edits: [{ oldText: "b", newText: "B" }], save: true })).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("changed on disk") });
    expect(state.sent).toBe(0);
    expect(doc.isDirty).toBe(false);
    expect(disk("s.ts")).toBe("gamma = 1;\nb\n");
  });

  it("is edited as soon as the editor has loaded the new text", async () => {
    const doc = behind("s.ts", "alpha = 1;\nb\n", "gamma = 1;\nb\n");
    setTimeout(() => { doc.text = disk("s.ts"); doc.version++; }, 120);
    expect(await run("edit_file", { path: "s.ts", edits: [{ oldText: "b", newText: "B" }], save: true })).toMatchObject({ verified: true, saved: true });
    expect(disk("s.ts")).toBe("gamma = 1;\nB\n");
  });

  it("is not suspected for mixed line endings the editor evened out, nor for unsaved text", async () => {
    write("m.ts", "a\r\nb\nc\r\n");
    state.docs.push(new Doc(uriOf("m.ts"), "a\r\nb\r\nc\r\n"));
    expect((await readFile(ctx.files, roots, { path: "m.ts" })).structuredContent).toMatchObject({ source: "editorBuffer" });
    behind("d.ts", "a\n", "b\n").change("typed\n");
    expect((await readFile(ctx.files, roots, { path: "d.ts" })).content[0]).toMatchObject({ text: "typed\n" });
  });
});

describe("an edit lands only in the text it was planned on", () => {
  const change = { edits: [{ oldText: "limit = 10;", newText: "limit = 20;" }], save: true };
  const mixed: Record<string, [string, string]> = {
    "mostly CRLF": ["a\r\nb\r\nc\r\nlimit = 10;\nd\n", "a\r\nb\r\nc\r\nlimit = 20;\r\nd\r\n"],
    "mostly LF": ["a\r\nb\nc\nlimit = 10;\nd\n", "a\nb\nc\nlimit = 20;\nd\n"],
    "a lone CR": ["a\rb\nc\nlimit = 10;\nd\n", "a\nb\nc\nlimit = 20;\nd\n"],
  };
  for (const tool of ["edit_file", "edit_lines"]) {
    for (const [name, [before, after]] of Object.entries(mixed)) {
      it(`${tool}: a closed file with ${name} is refused untouched, then edited in the right place`, async () => {
        write("m.ts", before);
        await expect(run(tool, { path: "m.ts", ...change })).rejects.toMatchObject({ code: "Conflict" });
        expect(state.sent).toBe(0);
        expect(disk("m.ts")).toBe(before);
        expect(documentOf("m.ts").isDirty).toBe(false);
        expect(journal.list("c", { limit: 5 })).toHaveLength(0);
        // the editor holds the file now, so the repeated edit is planned on its text
        expect(await run(tool, { path: "m.ts", ...change })).toMatchObject({ verified: true, saved: true });
        expect(disk("m.ts")).toBe(after);
      });
    }

    for (const [name, text] of Object.entries({ LF: "a\nlimit = 10;\n", CRLF: "a\r\nlimit = 10;\r\n", "one line": "limit = 10;", "a BOM": "\uFEFFa\r\nlimit = 10;\r\n" })) {
      it(`${tool}: a closed file with ${name} is edited at once`, async () => {
        write("u.ts", text);
        expect(await run(tool, { path: "u.ts", ...change })).toMatchObject({ verified: true, saved: true });
        expect(documentOf("u.ts").text).toBe(text.replace("\uFEFF", "").replace("10", "20"));
      });
    }

    it(`${tool}: of two edits of one closed file planned together, one lands and the other is refused`, async () => {
      write("p.ts", "one two three four\n");
      const both = await Promise.allSettled([["two", "a much longer word"], ["three", "3"]].map(([oldText, newText]) => run(tool, { path: "p.ts", edits: [{ oldText, newText }], save: true })));
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "Conflict" } });
      expect(disk("p.ts")).toBe(both[0]!.status === "fulfilled" ? "one a much longer word three four\n" : "one two 3 four\n");
    });

    it(`${tool}: a file that changes on disk between the read and the open is refused`, async () => {
      write("d.ts", "a\nlimit = 10;\n");
      state.beforeOpen = () => write("d.ts", "a new line\na\nlimit = 10;\n");
      await expect(run(tool, { path: "d.ts", ...change })).rejects.toMatchObject({ code: "Conflict" });
      expect(state.sent).toBe(0);
      expect(disk("d.ts")).toBe("a new line\na\nlimit = 10;\n");
    });
  }

  it("refuses an edit whose document moves on after the comparison", async () => {
    write("t.ts", "a\nlimit = 10;\n");
    state.beforeApply = () => documentOf("t.ts").change("typed\na\nlimit = 10;\n");
    await expect(run("edit_file", { path: "t.ts", ...change })).rejects.toMatchObject({ code: "Conflict" });
    expect(state.sent).toBe(1);
    expect(documentOf("t.ts").text).toBe("typed\na\nlimit = 10;\n");
  });

  it("applies a proposal to all of its files or to none", async () => {
    write("one.ts", "old(1);\n");
    write("two.ts", "a\r\nb\r\nold(2);\n");
    const editor = vscodeEditor([]);
    const files = ["one.ts", "two.ts"].map((f) => ({ uri: uriOf(f).toString(), edits: [{ start: disk(f).indexOf("old"), end: disk(f).indexOf("old") + 3, newText: "fresh" }], baseText: disk(f) }));
    await expect(editor.applyWorkspaceEdit(files, { save: true })).rejects.toMatchObject({ code: "Conflict" });
    expect(state.sent).toBe(0);
    expect([disk("one.ts"), disk("two.ts")]).toEqual(["old(1);\n", "a\r\nb\r\nold(2);\n"]);
    expect(state.docs.some((d) => d.isDirty)).toBe(false);
  });

  it("compares every file again after the last one is open", async () => {
    write("one.ts", "old(1);\n");
    write("two.ts", "old(2);\n");
    const files = ["one.ts", "two.ts"].map((f) => ({ uri: uriOf(f).toString(), edits: [{ start: 0, end: 3, newText: "fresh" }], baseText: disk(f) }));
    // the user types in the first file while the second one is being opened
    state.beforeOpen = (uri) => { if (uri.path.endsWith("two.ts")) documentOf("one.ts").change("typed\nold(1);\n"); };
    await expect(vscodeEditor([]).applyWorkspaceEdit(files, { save: false })).rejects.toMatchObject({ code: "Conflict" });
    expect(state.docs.map((d) => d.text)).toEqual(["typed\nold(1);\n", "old(2);\n"]);
  });

  it("ast_rewrite then edit_apply on a closed mixed file changes nothing the preview did not show", async () => {
    write("r.ts", "a\r\nb\r\nold(1);\n");
    const p = await run("ast_rewrite", { path: "r.ts", pattern: "old", replacement: "fresh" });
    await expect(run("edit_apply", { proposalId: p["proposalId"], save: true })).rejects.toMatchObject({ code: "Conflict" });
    expect(disk("r.ts")).toBe("a\r\nb\r\nold(1);\n");
    const again = await run("ast_rewrite", { path: "r.ts", pattern: "old", replacement: "fresh" });
    expect(await run("edit_apply", { proposalId: again["proposalId"], save: true })).toMatchObject({ status: "applied_saved" });
    expect(disk("r.ts")).toBe("a\r\nb\r\nfresh(1);\r\n");
  });

  it("ast_rewrite over a glob leaves out a file that cannot be parsed, and says so", async () => {
    write("good.ts", "old(1);\n");
    write("bad.ts", "UNPARSABLE old(2);\n");
    const rewrite = (lang: string, text: string, pattern: string, to: string): string => {
      if (text.startsWith("UNPARSABLE")) throw new Error(JSON.stringify({ code: "InvalidRequest", message: "the source could not be parsed" }));
      return ast.rewrite(lang, text, pattern, to);
    };
    ctx = { ...ctx, ast: { ...ast, rewrite }, editor: { ...ctx.editor, findFiles: async () => ["bad.ts", "good.ts"] } } as unknown as ToolCtx;
    expect(await run("ast_rewrite", { glob: "*.ts", pattern: "old", replacement: "fresh" })).toMatchObject({ skippedFiles: 1, files: [{ path: "good.ts" }] });
    await expect(run("ast_rewrite", { path: "bad.ts", pattern: "old", replacement: "fresh" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("ast_rewrite and ast_search over a glob leave out a file whose name is refused", async () => {
    write("good.ts", "old(1);\n");
    const search = (): string => JSON.stringify({ matches: [{}], truncated: false, hasParseErrors: false });
    ctx = { ...ctx, ast: { ...ast, search }, editor: { ...ctx.editor, findFiles: async () => ["aux.ts", ".ssh/x.ts", "good.ts"] } } as unknown as ToolCtx;
    expect(await run("ast_rewrite", { glob: "**/*.ts", pattern: "old", replacement: "fresh" })).toMatchObject({ skippedFiles: 2, files: [{ path: "good.ts" }] });
    expect(await run("ast_search", { glob: "**/*.ts", pattern: "old" })).toMatchObject({ matches: [{ path: "good.ts" }] });
  });

  it("a proposal with many long diffs keeps its id and says where the rest is", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `f${i}.ts`);
    for (const n of names) write(n, "old(1);\n");
    ctx = { ...ctx, edit: { ...edit, diff: () => '"'.repeat(20_000) }, editor: { ...ctx.editor, findFiles: async () => names } } as unknown as ToolCtx;
    const r = await CATALOG["ast_rewrite"]!.run({ glob: "*.ts", pattern: "old", replacement: "fresh" }, ctx, env);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(700_000);
    const id = String(r.structuredContent["proposalId"]);
    expect(r.content[0]!["text"]).toContain(`codemcp://proposals/${id}`);
    const files = r.structuredContent["files"] as { diff: string; diffTruncated: boolean }[];
    expect([files[0], files[59]].map((f) => [f!.diff.length, f!.diffTruncated])).toEqual([[20_000, false], [0, true]]);
    expect(await run("edit_apply", { proposalId: id })).toMatchObject({ applied: 60 });
  });

  it("lsp_rename refuses when a file moves on between the server's answer and the preview", async () => {
    write("n.ts", "old(1);\n");
    const doc = typeInto("n.ts", "old(1);\n");
    const rename = { ...ctx.editor, renameEdits: async () => { doc.change("typed\nold(1);\n"); return { files: [{ uri: doc.uri.toString(), edits: [{ start: 0, end: 3, newText: "fresh" }], baseText: "old(1);\n" }] }; } };
    ctx = { ...ctx, editor: rename };
    await expect(run("lsp_rename", { path: "n.ts", line: 1, column: 1, newName: "fresh" })).rejects.toMatchObject({ code: "Conflict" });
    expect(doc.text).toBe("typed\nold(1);\n");
  });
});

describe("text that is not saved yet", () => {
  it("is not replaced by write_file unless the caller names its version", async () => {
    write("a.ts", "disk\n");
    const doc = typeInto("a.ts", "typed\n");
    await expect(run("write_file", { path: "a.ts", content: "new\n", overwrite: true })).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("expectedVersion") });
    expect([doc.text, doc.isDirty, disk("a.ts"), journal.list("c", { limit: 9 })]).toEqual(["typed\n", true, "disk\n", []]);
    expect(await run("write_file", { path: "a.ts", content: "new\n", overwrite: true, expectedVersion: doc.version })).toMatchObject({ saved: true });
    expect(disk("a.ts")).toBe("new\n");
  });

  it("stays reported as unsaved when its file or folder is renamed", async () => {
    write("src/a.ts", "disk\n");
    typeInto("src/a.ts", "typed\n");
    expect(await run("rename_path", { from: "src/a.ts", to: "src/b.ts" })).toMatchObject({ dirty: true });
    expect(journal.list("c", { limit: 1 })[0]!.files).toMatchObject([{ kind: "rename", path: "src/b.ts", dirty: true, saved: false }]);
    expect((await readFile(ctx.files, roots, { path: "src/b.ts" })).structuredContent).toMatchObject({ dirty: true });
    await documentOf("src/b.ts").save();
    expect(await run("rename_path", { from: "src/b.ts", to: "src/c.ts" })).toMatchObject({ dirty: false });
    expect(journal.list("c", { limit: 1 })[0]!.files).toMatchObject([{ dirty: false, saved: true }]);
  });
});
