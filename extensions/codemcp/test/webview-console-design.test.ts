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

  it("keeps switches and progress bars visible in high contrast, where the button colour can be the page colour", () => {
    const css = source("theme/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const high = "body:is(.vscode-high-contrast, .vscode-high-contrast-light) ";
    const rule = (selector: string): string => css.split("\n").find((line) => line.startsWith(`${high}${selector} {`)) ?? "";
    expect(css.split("\n").find((line) => line.startsWith(high) && line.includes('[data-slot="switch"]') && line.includes("border-color"))).toContain("border-color: var(--ds-line-strong)");
    // On and off differ in fill, and the thumb is never the colour of its track.
    expect(rule('[data-slot="switch"]')).toContain("background: var(--ds-bg)");
    expect(rule('[data-slot="switch-thumb"]')).toContain("background: var(--ds-text)");
    expect(rule('[data-slot="switch"][data-state="checked"]')).toContain("background: var(--ds-text)");
    expect(rule('[data-slot="switch-thumb"][data-state="checked"]')).toContain("background: var(--ds-bg)");
    expect(rule('[data-slot="progress"]')).toContain("border: 1px solid var(--ds-line-strong)");
    expect(rule('[data-slot="progress-indicator"]')).toContain("background: var(--ds-text)");
  });

  it("renders semantic host-owned metrics, metrics and cards", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    expect(blocks).toContain("cc-metric-grid");
    expect(blocks).toContain("cc-feature-grid");
    expect(blocks).toContain("cc-section-title");
    expect(blocks).toContain("press({ label: c.title, route: c.route })");
    expect(blocks).not.toContain("dangerouslySetInnerHTML");
  });
});