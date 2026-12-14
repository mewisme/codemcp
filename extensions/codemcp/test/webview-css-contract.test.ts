import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The legacy renderer (src/webview-legacy, shipped only by `--legacy` builds) keeps its own layout contract. Audit authored extension CSS, not generated bundles or third-party Codicons.
const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const excluded = new Set(["codicons", "dist", "out", "node_modules", "coverage", ".vscode-test"]);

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

  it("retains visible search and form borders in themes without input-border tokens", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/control-center.css"), "utf8");
    expect(css).toMatch(/--cm-input-border:\s*color-mix\(/);
    expect(css).toMatch(/\.search\s*\{[^}]*border:\s*1px solid var\(--cm-input-border\)/);
    expect(css).toMatch(/\.search:focus-visible\s*\{[^}]*border-color:\s*var\(--vscode-focusBorder/);
    expect(css).toMatch(/\.field input\[type="text"\][\s\S]*?border:\s*1px solid var\(--cm-input-border\)/);
  });

  it("keeps buttons single-line and content-sized while preserving responsive group wrapping", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain("--cm-action-size: 176px");
    expect(css).toContain("--cm-action-height: 34px");
    expect(css).toContain("container: compact-group / inline-size");
    expect(css).toContain("@container compact-group (max-width: 370px)");
    expect(css).toContain("container: form-footer-actions / inline-size");
    expect(css).toContain("white-space: nowrap");
    expect(css).toContain("flex: 0 1 auto");
    expect(css).toContain("text-overflow: ellipsis");
  });

  it("keeps fluid and table action layouts loaded and independent of labels", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain(".buttons.fluid-actions");
    expect(css).toContain(".table-row-actions");
    expect(css).toContain("> :only-child");
    expect(css).toMatch(/gap:\s*8px/);
    const html = readFileSync(join(extensionRoot, "src/webview-legacy/host/page.ts"), "utf8");
    expect(html).toContain("action-layout.css");
    const renderer = readFileSync(join(extensionRoot, "src/webview-legacy/control-center.ts"), "utf8");
    expect(renderer).toContain("table-row-actions");
    expect(renderer).toContain("fluid-actions");
    expect(renderer).toContain('b.layout === "equal" ? " equal-actions" : " fluid-actions"');
  });

  it("keeps every Webview action surface responsive, including approvals and forms", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    for (const selector of [".buttons.fluid-actions", ".actions:not(.form-actions)", ".form-actions", ".tile-list .row .actions", ".banner .body", ".filters, .tabs", ".table-row-actions"]) expect(css).toContain(selector);
  });

  it("places field reset and remove actions beside their controls and stacks them in narrow containers", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain("container: field-actions / inline-size");
    expect(css).toContain(".field-control-row:has(> .btn)");
    expect(css).toContain("@container field-actions (max-width: 580px)");
    const forms = readFileSync(join(extensionRoot, "src/webview-legacy/forms.ts"), "utf8");
    expect(forms).toContain("field-control-main");
    expect(forms).toContain("fieldControl.append(reset)");
    expect(forms).toContain("fieldControl.append(b)");
    expect(forms).not.toContain("row.append(reset)");
  });

  it("uses balanced detail tabs and compact secondary actions without translated selectors", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain(".buttons.compact-actions");
    expect(css).toContain("container: list-actions / inline-size");
    expect(css).toContain("@container detail-actions (max-width: 410px)");
    const renderer = readFileSync(join(extensionRoot, "src/webview-legacy/control-center.ts"), "utf8");
    expect(renderer).toContain("single-action");
    expect(renderer).toContain("compact-actions");
    expect(renderer).toContain('"data-count": String(b.items.length)');
  });

  it("positions multi-action list controls beside wide content and below narrow content", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain(".list:not(.tile-list) .row.multi-action");
    expect(css).toContain("@container list-actions (max-width: 600px)");
    const renderer = readFileSync(join(extensionRoot, "src/webview-legacy/control-center.ts"), "utf8");
    expect(renderer).toContain("multi-action");
  });

  it("keeps Copy action compact and next to its value until the panel is narrow", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/action-layout.css"), "utf8");
    expect(css).toContain("container: copy-actions / inline-size");
    expect(css).toContain("@container copy-actions (max-width: 480px)");
    const renderer = readFileSync(join(extensionRoot, "src/webview-legacy/control-center.ts"), "utf8");
    expect(renderer).toContain("copyrow-controls");
  });

  it("keeps Connections cards compact with contextual Configure actions", () => {
    const css = readFileSync(join(extensionRoot, "src/webview-legacy/media/unified.css"), "utf8");
    expect(css).toContain("container: connections-page / inline-size");
    expect(css).toContain("container: connections-tiles / inline-size");
    expect(css).toContain(".page-connections .tile-list .row > .actions");
    expect(css).toContain("@container connections-tiles (max-width: 510px)");
    expect(css).toContain("@container connections-page (max-width: 850px)");
    expect(css).not.toContain("min-height: 162px");
    expect(css).toContain(".page-connections .page-inner > .buttons.related-actions");
  });

  it("scans all owned extension stylesheets and forbids locale-dependent CSS", () => {
    const files = cssFiles(extensionRoot);
    expect(files.length).toBeGreaterThan(0);
    const findings = files.flatMap((file) => violations(readFileSync(file, "utf8")).map((error) => file + ": " + error));
    expect(findings).toEqual([]);
  });
});
