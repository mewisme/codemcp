import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const read = (path: string): string => readFileSync(join(src, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const sheets = readdirSync(join(src, "theme")).filter((f) => f.endsWith(".css"));

/** Innermost `selector { body }` rules. */
const rules = (css: string): [string, string][] => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1]!.trim(), m[2]!]);

describe("one focus ring in every Webview", () => {
  it("colours it with the accent, and leaves high contrast and forced colours to the theme and the system", () => {
    const declared = rules(read("theme/tokens.css")).flatMap(([selector, body]) =>
      [...body.matchAll(/--ds-focus:\s*([^;]+);/g)].map((m) => [selector, m[1]!.trim()]));
    expect(declared).toEqual([
      ["body", "var(--ds-accent-fill)"],
      ["body:is(.vscode-high-contrast, .vscode-high-contrast-light)", "var(--vscode-focusBorder, var(--vscode-contrastActiveBorder))"],
      ["body:is(.vscode-light, .vscode-dark, .vscode-high-contrast, .vscode-high-contrast-light)", "Highlight"],
    ]);
  });

  it("paints no ring in the editor's or the browser's blue", () => {
    const offenders: string[] = [];
    for (const file of sheets.filter((f) => f !== "tokens.css")) {
      const css = read(`theme/${file}`);
      if (/--vscode-focusBorder|-webkit-focus-ring-color/.test(css)) offenders.push(`${file}: names the editor or browser focus colour`);
      for (const [selector, body] of rules(css)) {
        if (!selector.includes(":focus")) continue;
        for (const [, value] of body.matchAll(/(?:^|;)\s*outline(?:-color)?:\s*([^;]+)/g)) {
          if (!/^\s*(none|revert-layer)\s*$|var\(--ds-focus\)|Highlight/.test(value!)) offenders.push(`${file} ${selector}: ${value}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("undoes VS Code's blue :focus ring outside any cascade layer, where it can win", () => {
    let css = read("theme/globals.css");
    for (let at = css.indexOf("@layer base"); at >= 0; at = css.indexOf("@layer base")) {
      let depth = 0, end = css.indexOf("{", at);
      do depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0; while (depth > 0 && ++end < css.length);
      css = css.slice(0, at) + css.slice(end + 1);
    }
    expect(css).toContain("html :is(a, input, select, textarea):focus { outline: revert-layer; outline-offset: revert-layer; }");
  });

  it("adds no second ring of its own in a component", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(src, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".tsx")) {
          // Box-shadow rings and ring-coloured borders; `outline-ring` is the token outline itself.
          for (const [utility] of read(path).matchAll(/focus(?:-visible|-within)?\]?:(?:ring(?![\w])|border-ring|shadow)[^\s"'`]*/g)) offenders.push(`${path}: ${utility}`);
        }
      }
    };
    walk("components");
    walk("webview");
    expect(offenders).toEqual([]);
  });
});
