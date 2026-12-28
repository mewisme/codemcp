import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Block } from "../src/ui/presentation/blocks.js";
import { codeCell, foldLiterals, type CodeLanguage } from "../src/ui/presentation/code-mode.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import type { TraceCall, TraceView } from "../src/ui/trace-feed.js";
import { registerTrace } from "../src/ui/trace-vscode.js";
import { state } from "./support/ui-state.js";
import { traceCall, traceView } from "./support/trace.js";

const editor = vi.hoisted(() => ({
  commands: new Map<string, (arg: unknown) => Promise<void>>(),
  provider: undefined as undefined | { provideTextDocumentContent(uri: { path: string; scheme: string }): Promise<string> },
  clipboard: "",
  opened: [] as { path: string; scheme: string }[],
  messages: [] as string[],
  saveTo: "",
}));
vi.mock("../src/ui/flow-vscode.js", () => ({ confirmPick: async () => true, pickItem: async (items: unknown[]) => items.at(-1) }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => undefined; },
  ViewColumn: { Beside: 2 },
  ProgressLocation: { Notification: 15 },
  Uri: { from: (u: { scheme: string; path: string }) => u, file: (fsPath: string) => ({ fsPath }) },
  env: { clipboard: { writeText: async (s: string) => { editor.clipboard = s; } } },
  commands: { registerCommand: (id: string, fn: (arg: unknown) => Promise<void>) => { editor.commands.set(id, fn); return { dispose() {} }; } },
  workspace: {
    fs: { copy: (from: { fsPath: string }, to: { fsPath: string }) => copyFile(from.fsPath, to.fsPath) },
    registerTextDocumentContentProvider: (_: string, p: typeof editor.provider) => { editor.provider = p; return { dispose() {} }; },
    openTextDocument: async (u: { path: string; scheme: string }) => { editor.opened.push(u); return {}; },
  },
  window: {
    showSaveDialog: async () => ({ fsPath: editor.saveTo }),
    withProgress: (_: unknown, work: () => Promise<unknown>) => work(),
    showTextDocument: async () => undefined,
    showErrorMessage: async (m: string) => { editor.messages.push(m); },
    showWarningMessage: async (m: string) => { editor.messages.push(m); },
    showInformationMessage: async (m: string) => { editor.messages.push(m); },
  },
}));

const SPAN = "sp-0123456789abcdef0123456789abcdef";
const fold = (code: string, language: CodeLanguage = "js") => foldLiterals(code, language, (n) => `<${n}>`);
const long = "a".repeat(150);
/** What a 150-character literal becomes: 40 kept at each end. */
const short = `${"a".repeat(40)}<70>${"a".repeat(40)}`;

describe("extracting a Code Mode run", () => {
  const input = (o: object): string => JSON.stringify(o, null, 2);

  it("takes the exact code, language, runtime and session of a run", () => {
    const code = "const s = \"a\\nb\\u00e9\";\r\n\tconsole.log(`${s} 😀`);\n";
    expect(codeCell("execute", input({ language: "ts", code, sessionId: "s1", action: "run" }))).toEqual({ code, language: "ts", runtime: "Bun", session: "s1", persistent: true });
    expect(codeCell("execute", input({ language: "py", code: "1", persistent: false }))).toMatchObject({ runtime: "Python", session: "default", persistent: false });
  });

  it("is not a run: an ordinary call, action call, an unknown language, a cut or unrecorded input", () => {
    expect(codeCell("run_command", input({ language: "js", code: "1" }))).toBeUndefined();
    expect(codeCell("execute", input({ action: "call", tool: "read_file", args: {} }))).toBeUndefined();
    expect(codeCell("execute", input({ language: "rb", code: "1" }))).toBeUndefined();
    expect(codeCell("execute", input({ language: "js", code: "x".repeat(50) }).slice(0, 40))).toBeUndefined();
    expect(codeCell("execute", "")).toBeUndefined();
  });
});

describe("folding long literals in a preview", () => {
  it("folds only the middle, keeping quotes, the call around it and the following lines", () => {
    expect(fold(`f(g("${long}"), 2);\nnext('${long}');\n// '${long}'`)).toEqual({ text: `f(g("${short}"), 2);\nnext('${short}');\n// '${long}'`, folded: 2 });
  });

  it("leaves a short literal with .repeat(100) and code of 100-character literals alone", () => {
    const code = `console.log('long text here you must trim'.repeat(100));\nx("${"b".repeat(100)}");`;
    expect(fold(code)).toEqual({ text: code, folded: 0 });
  });

  it("never cuts an escape, a surrogate pair or a grapheme", () => {
    const escapes = "\\u00e9".repeat(40);
    expect(fold(`"${escapes}"`).text).toMatch(/^"(\\u00e9){6}<\d+>(\\u00e9){6}"$/);
    const family = "👨‍👩‍👧".repeat(60);
    const out = fold(`"${family}"`).text;
    expect(out).toMatch(/^"(👨‍👩‍👧){5}<\d+>(👨‍👩‍👧){5}"$/u);
  });

  it("counts characters, not UTF-16 units", () => {
    const code = `"${"😀".repeat(60)}"`;
    expect(fold(code).folded).toBe(0);
  });

  it("folds template text around substitutions, nested literals and multiline templates", () => {
    expect(fold(`\`${long}\${f("${long}", {a: 1})}\n${long}\``).text).toBe(`\`${short}\${f("${short}", {a: 1})}\n${"a".repeat(39)}<71>${"a".repeat(40)}\``);
  });

  it("folds Python triple-quoted, raw and f-strings without touching comments or substitutions", () => {
    expect(fold(`x = """${long}\n""" # "${long}"`, "py").text).toBe(`x = """${"a".repeat(40)}<71>${"a".repeat(39)}\n""" # "${long}"`);
    expect(fold(`print(rb'${long}', f"{{${long}}} {value:>{width}}")`, "py").text).toContain("{value:>{width}}\")");
    expect(fold(`print(rb'${long}')`, "py")).toEqual({ text: `print(rb'${short}')`, folded: 1 });
  });

  it("changes nothing when it cannot be sure", () => {
    for (const [code, language] of [
      [`const a = "${long}"; const b = 'open`, "js"],
      [`const a = "${long}";\n<p>don't</p>`, "js"],
      [`if (x) /"/.test("${long}")`, "js"],
      [`x = "${long}"\ny = f"{d['k']}"`, "py"],
      [`x = """${long}`, "py"],
    ] as const) expect(fold(code, language)).toEqual({ text: code, folded: 0 });
  });

  it("leaves code unchanged when a `/` may start a regular expression or divide", () => {
    const calls = "await api.deleteEverything(customerId, { force: true, reason: reasonText });\nawait api.wipeBackups(customerId, { force: true });";
    for (const [code, language] of [
      [`const pct = total! / 100, url = \`/api/\${pct}\`;\n${calls}\nconst doc = \`https://example.com/\${pct}\`;`, "ts"],
      [`if (ok) /[/*]/.test(p);\nconst g = \`src/**/*.ts\`;\n${calls}\n// it\`s`, "js"],
      [`export default /\`/;\n${calls}\nfoo(/\`/)`, "js"],
      [`const of = 4, u = of / 2 + \`/x\`;\n${calls}\nconst a = \`https://a\`;`, "js"],
    ] as const) expect(fold(code, language)).toEqual({ text: code, folded: 0 });
  });

  it("keeps a Python substitution behind a backslash", () => {
    for (const prefix of ["rf", "f"]) {
      expect(fold(`${prefix}"${"a".repeat(60)}\\{danger(x)}${"a".repeat(60)}"`, "py").text).toContain("\\{danger(x)}");
    }
  });

  it("reads regular expressions and divisions", () => {
    expect(fold(`const r = /["'\`]/g; const d = a / 2; s("${long}")`)).toEqual({ text: `const r = /["'\`]/g; const d = a / 2; s("${short}")`, folded: 1 });
  });
});

const CODE = `const note = '${long}';\nconsole.log(note.length);`;
const INPUT = JSON.stringify({ language: "js", code: CODE, sessionId: "win-js" }, null, 2);
const OUTPUT = JSON.stringify({ content: [{ type: "text", text: "150\n".repeat(3000) }] }, null, 2);
const excerpt = (text: string, o: object = {}) => ({ text, truncated: false, state: "captured", totalBytes: text.length, originalBytes: text.length, redactions: 0, ...o });
const stored = (kind: string, st = "captured") => ({ kind, state: st, bytes: 10, originalBytes: 10, redactions: 0 });
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]));
const page = (o: Partial<TraceView>): Block[] => flat(pageOf("tools.call", state({ trace: traceView(o) }), freshView()).blocks);

function runView(o: { input?: ReturnType<typeof excerpt> | undefined; inputState?: string; children?: TraceCall[] } = {}) {
  const call = traceCall({ spanId: SPAN, tool: "execute", input: { state: o.inputState ?? "captured", bytes: 1 } });
  return { selected: SPAN, tab: "source" as const, detail: { call, events: [], payloads: [stored("input", o.inputState), stored("output")], children: o.children ?? [] }, excerpts: { ...("input" in o ? (o.input ? { input: o.input } : {}) : { input: excerpt(INPUT) }), output: excerpt(OUTPUT) } };
}

describe("the source view of a run", () => {
  it("shows folded code with the full text behind it, collapsed output, and both ways into the editor", () => {
    const blocks = page(runView({ children: [traceCall({ spanId: "sp-00000000000000000000000000000002", tool: "read_file", parentOperationId: "op-1" })] }));
    const source = blocks.find((b) => b.t === "source");
    expect(source).toMatchObject({ language: "javascript", text: CODE, folded: 1 });
    expect(source && source.t === "source" && source.preview).toContain("characters");
    expect(source && source.t === "source" && source.copy).toBeUndefined();
    expect(blocks.find((b) => b.t === "pre")).toMatchObject({ text: OUTPUT, collapsible: true });
    const actions = blocks.flatMap((b) => (b.t === "buttons" ? b.items.map((x) => x.target) : []));
    expect(actions).toEqual([`${SPAN}:code`, `${SPAN}:input`, `${SPAN}:output`]);
    expect(JSON.stringify(blocks)).toContain("win-js");
    expect(blocks.some((b) => b.t === "list" && b.items[0]?.title === "read_file")).toBe(true);
  });

  it("copies through the host when the page holds only part of the output", () => {
    const blocks = page({ ...runView(), excerpts: { input: excerpt(INPUT), output: excerpt("{", { truncated: true }) } });
    expect(blocks.find((b) => b.t === "pre")).toMatchObject({ copy: `${SPAN}:output` });
  });

  it("labels a masked source", () => {
    const blocks = page(runView({ inputState: "redacted", input: excerpt(INPUT, { state: "redacted", redactions: 1 }) }));
    expect(blocks.some((b) => b.t === "banner" && b.title.includes("masked"))).toBe(true);
  });

  it("never folds a masked source, whose mask may have taken a delimiter", () => {
    const code = `const token = [redacted] value\`;\nawait api.deleteEverything(customerId, { force: true, reason: reasonText });\nawait api.wipeBackups(customerId, { force: true });\nconst cookie = [redacted] b\`;`;
    const input = JSON.stringify({ language: "js", code }, null, 2);
    const source = page(runView({ inputState: "redacted", input: excerpt(input, { state: "redacted", redactions: 2 }) })).find((b) => b.t === "source");
    expect(source).toMatchObject({ text: code, folded: 0 });
    expect(source).not.toHaveProperty("preview");
  });

  it("shows no source for a cut or metadata-only input", () => {
    for (const view of [runView({ inputState: "capped", input: excerpt(INPUT.slice(0, 60), { state: "capped" }) }), runView({ inputState: "disabled_by_policy", input: undefined })]) {
      const blocks = page(view);
      expect(blocks.some((b) => b.t === "source")).toBe(false);
      expect(JSON.stringify(blocks)).not.toContain(`${SPAN}:code`);
    }
  });

  it("an ordinary call has no source tab", () => {
    const call = traceCall({ spanId: SPAN, tool: "read_file" });
    const tabs = page({ selected: SPAN, detail: { call, events: [], payloads: [], children: [] } }).find((b) => b.t === "filters");
    expect(tabs && tabs.t === "filters" && tabs.items.map((x) => x.target)).not.toContain("source");
  });

  it("accepts the code as a payload target", () => {
    const st = state({ trace: traceView(runView()) });
    expect(knownTarget("tracePayload", "codemcp.trace.openPayload", `${SPAN}:code`, st)).toBe(true);
  });
});

describe("editor documents and copy", () => {
  /** The gateway's answers, with the stored input served in small pages. */
  async function register(input: string, inputState = "captured") {
    editor.opened.length = 0;
    const view = traceView(runView({ inputState }));
    registerTrace({ subscriptions: [] } as never, {
      feed: { view: () => view } as never,
      log: () => {},
      request: async (method, p) => {
        if (method === "trace.get") return { call: view.detail!.call };
        const text = p["kind"] === "input" ? input : OUTPUT;
        const offset = p["offset"] as number;
        const next = Math.min(text.length, offset + 64);
        return { text: text.slice(offset, next), nextOffset: next, eof: next >= text.length, state: p["kind"] === "input" ? inputState : "captured" };
      },
    });
  }

  it("opens the exact code and JSON as typed documents and copies the originals", async () => {
    await register(INPUT);
    await editor.commands.get("codemcp.trace.openPayload")!(`${SPAN}:code`);
    await editor.commands.get("codemcp.trace.openPayload")!(`${SPAN}:output`);
    expect(editor.opened.map((u) => u.path)).toEqual([`/${SPAN}/source.js`, `/${SPAN}/output.json`]);
    expect(await editor.provider!.provideTextDocumentContent(editor.opened[0]!)).toBe(CODE);
    expect(await editor.provider!.provideTextDocumentContent(editor.opened[1]!)).toBe(OUTPUT);
    await editor.commands.get("codemcp.trace.copyPayload")!(`${SPAN}:code`);
    expect(editor.clipboard).toBe(CODE);
    await editor.commands.get("codemcp.trace.copyPayload")!(`${SPAN}:output`);
    expect(editor.clipboard).toBe(OUTPUT);
  });

  it("names a masked document and refuses to make source from a cut input", async () => {
    await register(INPUT, "redacted");
    await editor.commands.get("codemcp.trace.openPayload")!(`${SPAN}:code`);
    expect(editor.opened[0]!.path).toBe(`/${SPAN}/source.redacted.js`);
    await register(INPUT.slice(0, 80), "capped");
    editor.messages.length = 0;
    await editor.commands.get("codemcp.trace.openPayload")!(`${SPAN}:code`);
    expect(editor.opened).toHaveLength(0);
    expect(editor.messages).toHaveLength(1);
  });
});

describe("exporting the history", () => {
  async function run(pages: Record<string, unknown>[]) {
    const dir = await mkdtemp(join(tmpdir(), "codemcp-export-test-"));
    try {
      editor.saveTo = join(dir, "out.json");
      await writeFile(editor.saveTo, "before");
      editor.messages.length = 0;
      const asked: unknown[] = [];
      registerTrace({ subscriptions: [] } as never, {
        feed: { view: () => traceView({ scope: "all", status: "failed", text: "x" }) } as never,
        log: () => {},
        request: async (method, p) => {
          asked.push([method, p]);
          const page = pages[asked.length - 1];
          if (!page) throw new Error("the trace was cleared");
          return page;
        },
      });
      await editor.commands.get("codemcp.trace.export")!(undefined);
      return { asked, text: await readFile(editor.saveTo, "utf8"), files: await readdir(dir) };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const part = (spanId: string, ...payloads: [string, string][]) => ({ spanId, payloads: payloads.map(([kind, text]) => ({ kind, state: "captured", text })) });
  const pages = [
    { calls: [part("sp-3", ["input", "i3"]), part("sp-2", ["input", "i2"], ["output", "one "])], nextCursor: { at: 1 } },
    { calls: [part("sp-2", ["output", "two "])], nextCursor: { at: 2 } },
    { calls: [part("sp-2", ["output", "three"]), part("sp-1")], nextCursor: null, manifest: { count: 3 } },
  ];

  it("asks for every page and writes them as one JSON file, joining content that was split", async () => {
    const r = await run(pages);
    const query = { scope: "all", text: "x", status: "failed", payloads: true };
    expect(r.asked).toEqual([null, { at: 1 }, { at: 2 }].map((exportCursor) => ["trace.export", { ...query, exportCursor }]));
    expect(JSON.parse(r.text)).toEqual({ calls: [part("sp-3", ["input", "i3"]), part("sp-2", ["input", "i2"], ["output", "one two three"]), part("sp-1")], manifest: { count: 3 } });
    expect(editor.messages).toEqual([expect.stringContaining("exported 3 calls")]);
  });

  it("leaves the chosen file as it was when a page fails", async () => {
    const r = await run(pages.slice(0, 2));
    expect(r.text).toBe("before");
    expect(r.files).toEqual(["out.json"]);
    expect(editor.messages).toEqual([expect.stringContaining("the trace was cleared")]);
  });
});
