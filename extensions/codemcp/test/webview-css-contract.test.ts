import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Audit authored extension CSS, not generated bundles or third-party files.
const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const excluded = new Set(["dist", "out", "node_modules", "coverage", ".vscode-test"]);

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return excluded.has(entry.name) ? [] : cssFiles(join(dir, entry.name));
    return entry.isFile() && entry.name.endsWith(".css") ? [join(dir, entry.name)] : [];
  });
}

function violations(css: string): string[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const errors: string[] = [];
  // Localized, human-facing attributes are presentation text, not stable CSS hooks.
  const textAttribute = /\[\s*(?:aria-label|aria-description|title|placeholder|alt|data-label|data-title|data-tooltip|data-text)\b[^\]]*\]/gi;
  for (const match of source.matchAll(textAttribute)) errors.push("translated attribute selector: " + match[0]);
  // CSS-generated words cannot be translated or reliably announced by assistive tech.
  for (const match of source.matchAll(/\bcontent\s*:\s*(['"])(.*?)\1/gi)) {
    const actual = match[2]!.replace(/\\([0-9a-f]{1,6})\s?/gi, (_whole, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
    if (/\p{L}/u.test(actual)) errors.push("textual CSS content: " + match[0]);
  }
  return errors;
}

describe("authored Webview CSS locale-safety contract", () => {
  it("rejects translated attribute selectors and user-visible text in CSS", () => {
    expect(violations('.buttons[aria-label="Bun actions"] { display: grid; }')).toHaveLength(1);
    expect(violations('.tip[title="Warning"] { color: red; }')).toHaveLength(1);
    expect(violations('.row::after { content: " (open)"; }')).toHaveLength(1);
    expect(violations('.warn::before { content: "Warning: "; }')).toHaveLength(1);
  });

  it("permits stable state attributes, semantic classes, and decorative glyphs", () => {
    expect(violations('.buttons.equal-actions { display: grid; } .nav-item[aria-current="page"] { font-weight: 600; } .warn::before { content: "\\26A0\\FE0E "; } .link::after { content: ""; }')).toEqual([]);
  });

  it("scans all owned extension stylesheets and forbids locale-dependent CSS", () => {
    const files = cssFiles(extensionRoot);
    expect(files.length).toBeGreaterThan(0);
    const findings = files.flatMap((file) => violations(readFileSync(file, "utf8")).map((error) => file + ": " + error));
    expect(findings).toEqual([]);
  });
});
