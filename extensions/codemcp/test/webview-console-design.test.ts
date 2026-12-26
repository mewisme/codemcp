import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = (path: string): string => readFileSync(join(root, "src", path), "utf8");

describe("current React console design", () => {
  it("loads one shared console design layer in Control Center and decision Webviews", () => {
    const control = source("webview/control-center.tsx");
    const decision = source("webview/approval-detail.tsx");
    for (const entry of [control, decision]) {
      expect(entry).toContain('import "@/theme/globals.css"');
      expect(entry).toContain('import "@/theme/console.css"');
    }
  });


  it("takes every colour from the design tokens, with high contrast from the editor theme", () => {
    const css = source("theme/console.css");
    const tokens = source("theme/tokens.css");
    expect(source("theme/globals.css")).toContain('@import "./tokens.css"');
    expect(css.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/#[0-9a-fA-F]{3,8}\b|https?:\/\//);
    for (const theme of ["body.vscode-dark", "vscode-high-contrast", "vscode-high-contrast-light"]) expect(tokens).toContain(theme);
    expect(tokens).toContain("var(--vscode-editor-background)");
  });


  it("renders semantic host-owned metrics, cards and permission choice groups", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    expect(blocks).toContain("cc-metric-grid");
    expect(blocks).toContain("cc-feature-grid");
    expect(blocks).toContain("cc-section-title");
    const radios = source("webview/control-center/radios-block.tsx");
    expect(radios).toContain("cc-choice-option");
    expect(radios).toContain("<RadioGroup");
    expect(blocks).toContain("press({ label: c.title, route: c.route })");
    expect(blocks).not.toContain("dangerouslySetInnerHTML");
  });
});