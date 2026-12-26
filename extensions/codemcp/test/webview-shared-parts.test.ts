import { describe, expect, it } from "vitest";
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
  it("leaves large payloads plain and only names a language the hint states", () => {
    const big = "x".repeat(HIGHLIGHT_LIMIT + 1);
    expect(tokenize(big, "javascript")).toEqual([{ s: big }]);
    expect(languageOf("execute · Bun")).toBe("javascript");
    expect(languageOf("Write file")).toBe("text");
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
