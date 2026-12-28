import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CodeViewer } from "../src/components/app/code-viewer.js";
import { Progress } from "../src/components/ui/progress.js";
import { barMode } from "../src/lib/bar-mode.js";
import { languageOf, lines, tokenize, HIGHLIGHT_LIMIT } from "../src/lib/highlight.js";

const SAMPLES = {
  javascript: "const a = \"x // not a comment\"; // real\n/* open\n\tstill */ f(`t ${a}`, 0x1F)\n",
  python: "def f(x):\n    \"\"\"doc\n    # inside\"\"\"\n    return '<script>' # end\n",
  shell: "echo \"$HOME#x\" # c\nfor f in *; do :; done",
  json: "{\n  \"a\": [1, true, null, \"b\"]\n}",
  text: "plain \u202e text",
} as const;

describe("the code viewer's tokenizer", () => {
  it("never changes the text it splits, in tokens or in numbered lines", () => {
    for (const [language, text] of Object.entries(SAMPLES)) {
      const tokens = tokenize(text, language as keyof typeof SAMPLES);
      expect(tokens.map((t) => t.s).join(""), language).toBe(text);
      expect(lines(tokens).map((l) => l.map((t) => t.s).join("")).join("\n"), language).toBe(text);
    }
  });
  it("tells a comment marker inside a string from a comment", () => {
    const tokens = tokenize(SAMPLES.javascript, "javascript");
    expect(tokens.find((t) => t.s.includes("not a comment"))?.c).toBe("string");
    expect(tokens.find((t) => t.s === "// real")?.c).toBe("comment");
  });
  it("takes a string that never ends to the end of its line, and an escape outside a string as text", () => {
    expect(tokenize("echo \"a \\\" b\nif x", "shell")).toEqual([{ s: "echo " }, { c: "string", s: "\"a \\\" b" }, { s: "\n" }, { c: "keyword", s: "if" }, { s: " x" }]);
    expect(tokenize("echo \\\"hi 3", "shell")).toEqual([{ s: "echo \\\"hi " }, { c: "number", s: "3" }]);
  });
  it("stays fast on a long line of quotes that never pair up", () => {
    const lines = { bare: "\\\"".repeat(45_000), unclosed: `"${"\\\"".repeat(45_000)}`, single: `'${"\\'".repeat(45_000)}`, template: `\`${"\\`".repeat(45_000)}`, names: "a$".repeat(45_000) };
    for (const [name, text] of Object.entries(lines)) {
      for (const language of ["javascript", "typescript", "python", "shell", "json"] as const) {
        const from = performance.now();
        const tokens = tokenize(text, language);
        expect(performance.now() - from, `${name}, ${language}`).toBeLessThan(500);
        expect(tokens.map((t) => t.s).join("")).toBe(text);
      }
    }
  });
  it("leaves large payloads plain and only names a language the hint states", () => {
    const big = "x".repeat(HIGHLIGHT_LIMIT + 1);
    expect(tokenize(big, "javascript")).toEqual([{ s: big }]);
    expect(languageOf("execute · Bun")).toBe("javascript");
    expect(languageOf("Write file")).toBe("text");
  });
});

describe("a diff in the code viewer", () => {
  /** Each line as the sign of its gutter followed by its text, with its colour. */
  const classes = (text: string): [string, string][] => [...renderToStaticMarkup(createElement(CodeViewer, { text, title: "Diff", diff: true })).matchAll(/<span class="cm-code-line cm-diff-line ?([^"]*)">(.*?)<span class="cm-diff-text">([^<]*)<\/span><\/span>/g)]
    .map((m) => [(/cm-diff-sign">([^<]*)</.exec(m[2]!)?.[1] ?? "") + m[3]!, m[1]!.replace("cm-diff-meta", "")]);
  const added = "cm-code-added";
  const removed = "cm-code-removed";

  it("colours changed lines that look like file headers, and no real header", () => {
    expect(classes("--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old note\n+++ y\n same\n--- a/r.sql\n+++ b/r.sql\n@@ -1 +1 @@\n-x\n+y")).toEqual([
      ["--- a/q.sql", ""], ["+++ b/q.sql", ""], ["@@ -1,2 +1,2 @@", ""], ["--- old note", removed], ["+++ y", added], ["same", ""],
      ["--- a/r.sql", ""], ["+++ b/r.sql", ""], ["@@ -1 +1 @@", ""], ["-x", removed], ["+y", added],
    ]);
  });
  it("colours a preview without hunks by its signs", () => {
    expect(classes("--- a/x\n+++ b/x\n-one\n+two")).toEqual([["--- a/x", ""], ["+++ b/x", ""], ["-one", removed], ["+two", added]]);
  });
});

describe("a progress bar", () => {
  it("tells assistive technology its value", () => {
    expect(renderToStaticMarkup(createElement(Progress, { value: 42, "aria-label": "Download" }))).toContain('aria-valuenow="42"');
  });
});

describe("the tab line", () => {
  it("folds secondary commands before turning the tabs into a picker", () => {
    expect(barMode(600, 300, 200, 100)).toBe("full");
    expect(barMode(440, 300, 200, 100)).toBe("folded");
    expect(barMode(300, 300, 200, 100)).toBe("picker");
    expect(barMode(300, 300, 0, 0)).toBe("full");
    expect(barMode(299, 300, 0, 0)).toBe("picker");
  });
});
