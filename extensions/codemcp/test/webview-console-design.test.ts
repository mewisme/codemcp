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

  it("keeps current app actions/host messages intact and uses a container-responsive shell", () => {
    const app = source("webview/control-center/App.tsx");
    expect(app).toContain("cc-shell");
    expect(app).toContain("@container/app");
    expect(app).toContain("cc-sidebar");
    expect(app).toContain("cc-compact-nav");
    expect(app).toContain('data-key={`nav:${n.route}`}');
    expect(app).toContain("press({ label: n.label, route: n.route })");
    expect(app).toContain("<Blocks blocks={page.blocks} />");
    expect(app).not.toContain("dangerouslySetInnerHTML");
  });

  it("uses VS Code theme tokens, contained layout and responsive action grouping", () => {
    const css = source("theme/console.css");
    expect(css).toContain("var(--vscode-editor-background)");
    expect(css).toContain("var(--vscode-foreground)");
    expect(css).toContain("var(--vscode-focusBorder");
    expect(css).toContain("@container app (min-width: 880px)");
    expect(css).toContain("@container app (max-width: 560px)");
    expect(css).toContain(".cc-action-group");
    expect(css).toContain("flex-wrap: wrap");
    expect(css).toContain("white-space: nowrap");
    expect(css).toContain(".cc-grid-block");
    expect(css).toContain(".cc-form-actions");
    expect(css).toContain(".cc-decision-footer");
    expect(css).not.toMatch(/https?:\/\//);
  });

  it("uses labelled colour-coded status badges with only one subtle dot", () => {
    const tone = source("components/app/tone-status.tsx");
    const badge = source("components/app/status-badge.tsx");
    const app = source("webview/control-center/App.tsx");
    expect(tone).toContain("statusVariantOf(tone)");
    expect(tone).toContain("<StatusLabel");
    expect(tone).not.toContain("<ToneDot");
    expect(tone).toContain("<StatusIndicator");
    expect(tone).not.toContain("<Codicon");
    expect(badge).toContain("{s.label}");
    expect(badge).not.toContain("<Codicon");
    expect(app).toContain("<ToneStatus tone={c.tone}");
    expect(app).not.toContain("name={c.icon}");
  });

  it("renders semantic host-owned metrics, cards and permission choice groups", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    expect(blocks).toContain("cc-metric-grid");
    expect(blocks).toContain("cc-feature-grid");
    expect(blocks).toContain("cc-section-title");
    expect(blocks).toContain("cc-choice-option");
    expect(blocks).toContain("<RadioGroup");
    expect(blocks).toContain("press({ label: c.title, route: c.route })");
    expect(blocks).not.toContain("dangerouslySetInnerHTML");
  });
});