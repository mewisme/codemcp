import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = (path: string): string => readFileSync(join(root, "src", path), "utf8");
// The checkout may use CRLF line endings (Windows); the assertions below are written with LF.
const css = source("theme/console.css").replace(/\r\n/g, "\n");

describe("shared Webview layout across every host route", () => {
  it("leaves the active tab underline on the shared separator", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    expect(blocks).not.toContain("after:bottom-0");
  });

  it("centers every title-adjacent status badge vertically, without an extra icon", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const badge = source("components/app/status-badge.tsx");
    expect(blocks).toContain('className="cc-item-title');
    expect(badge).toContain("self-center");
    expect(badge).not.toContain("<Codicon");
    expect(css).toContain(".cc-item-title [data-slot=\"badge\"]");
    expect(css).toContain("align-items: center;");
    expect(css).toContain("align-self: center;");
  });

  it("aligns both plain and actionable notice icons to text line boxes", () => {
    const notice = source("components/registry/localmode/system-notice-banner.tsx");
    const blocks = source("webview/control-center/blocks.tsx");
    expect(notice).toContain("size-5");
    expect(notice).toContain("leading-5");
    expect(blocks).toContain("cc-alert-message");
    expect(css).toContain(".cc-alert-icon");
    expect(css).toContain(".cc-system-notice");
  });

  it("fits tables to their container instead of scrolling them sideways", () => {
    const grid = source("webview/control-center/tables/grid-block.tsx");
    const model = source("webview/control-center/tables/grid-model.ts");
    const columns = source("webview/control-center/tables/grid-columns.tsx");
    const table = source("components/data-table/data-table.tsx");
    const blocks = source("webview/control-center/blocks.tsx");
    expect(grid).toContain("<DataTable table={table}");
    expect(grid).toContain("<GridCards");
    expect(model).toContain("const body = Math.min(longest, nowrap ? 88 : 40)");
    expect(columns).not.toContain("text-ellipsis");
    expect(table).toContain("regionLabel");
    expect(css).toContain("table-layout: auto");
    expect(css).not.toMatch(/\.cc-static-table[^{}]*\{[^}]*max-content/);
    expect(blocks).toContain("cc-static-table");
  });

  it("aligns switches independently from flexible input fields", () => {
    const fields = source("webview/control-center/forms/fields.tsx");
    expect(fields).toContain('data-kind={f.kind}');
    expect(fields).toContain("cc-field-switch");
    expect(fields).toContain("cc-field-number");
    expect(fields).toContain("cc-field-input");
    expect(css).toContain('.cc-field-row[data-kind="boolean"]');
    expect(css).toContain("@container form (min-width: 620px)");
  });

  it("draws a split button through the shared group", () => {
    const action = source("components/app/action-button.tsx");
    const group = source("components/ui/button-group.tsx");
    expect(action).toContain("<ButtonGroup");
    expect(group).toContain('data-slot="button-group"');
    expect(action).toContain("actionClusters(items)");
    expect(css).toContain(".cc-button-group");
  });
});
describe("the authentication editor", () => {
  it("caps only its prose: its switches, dividers and Save bar stay as wide as the rows below", () => {
    const editor = source("webview/control-center/auth-policy-editor.tsx");
    expect(editor).not.toMatch(/<(?:section|div)\b[^>]*cc-reading/);
  });
});
