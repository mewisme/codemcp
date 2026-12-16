import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = (path: string): string => readFileSync(join(root, "src", path), "utf8");
// The checkout may use CRLF line endings (Windows); the assertions below are written with LF.
const css = source("theme/console.css").replace(/\r\n/g, "\n");

describe("shared Webview layout across every host route", () => {
  it("renders each host route through the same shell and page heading", () => {
    const pages = source("ui/presentation/pages.ts");
    const app = source("webview/control-center/App.tsx");
    for (const route of [
      "overview", "operations", "permissions", "connections", "authentication",
      "settings", "runtimes", "agents", "managed", "backends", "browser",
      "telegram", "diagnostics", "about", "tools.activity", "tools.reviews",
      "tools.changes", "tools.capabilities", "tools.skills", "tools.memory", "plans",
    ]) {
      expect(pages, route).toContain(`case "${route}":`);
    }
    expect(app).toContain('className="cc-page-heading"');
    expect(app).toContain("<Blocks blocks={page.blocks} />");
    expect(css).toContain(".cc-page-heading { border: 0; }");
    expect(css).toContain(".cc-section-title::before, .cc-section-title::after { display: none; }");
  });

  it("keeps the selected managed-agent row in view instead of focusing the page heading", () => {
    const press = source("components/app/press.ts");
    const app = source("webview/control-center/App.tsx");
    expect(press).toContain('b.action === "ui.managed.select" ? undefined');
    expect(app).toContain('const el = req === "detail" ? target : title.current');
    expect(app).toContain('el.focus({ preventScroll: req === "detail" })');
  });

  it("keeps both Attention and Workspace card actions fully labeled and responsive", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const pages = source("ui/presentation/pages.ts");
    const protocol = source("ui/presentation/blocks.ts");
    expect(pages.match(/actionLayout: "card"/g)).toHaveLength(2);
    expect(protocol).toContain('actionLayout?: "card"');
    expect(blocks).toContain('actionLayout={b.actionLayout}');
    const actions = source("components/app/action-button.tsx");
    expect(blocks).toContain('cardActions && "cc-action-card"');
    expect(blocks).toContain('cardActions && "cc-action-card-actions"');
    expect(blocks).not.toContain('i.id === "workspace" && "cc-workspace-item"');
    expect(actions).toContain("<span className=\"min-w-0 truncate\">{b.label}</span>");
    expect(css).toContain(".cc-action-card-actions .cc-action-group {");
    expect(css).toContain("container-type: normal;");
    expect(css).toContain(".cc-action-card {\n  display: flex;\n  flex-wrap: wrap;");
    expect(css).toContain("margin-inline-start: auto;");
    expect(css).toContain('@container row (max-width: 700px)');
    expect(css).toContain(".cc-action-card > [data-slot=\"item-content\"] {");
    expect(css).toContain("flex: 1 1 100%;");
    expect(css).toContain(".cc-action-card-actions .cc-action-group > * {");
    expect(css).toContain("flex-direction: column;");
    expect(css).toContain('[data-slot="button-group"] > [data-slot="button"]');
    expect(css).toContain("justify-content: center;");
    expect(css).toContain("white-space: normal;");
  });

  it("aligns the active tab underline with the shared separator", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    expect(blocks).not.toContain("after:bottom-0");
    expect(css).toContain('.cc-tabs [data-slot="tabs-trigger"]::after { bottom: -1px; }');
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

  it("uses scrollable minimum-width tables even in very narrow Webviews", () => {
    const grid = source("webview/control-center/tables/grid-block.tsx");
    const model = source("webview/control-center/tables/grid-model.ts");
    const columns = source("webview/control-center/tables/grid-columns.tsx");
    const table = source("components/data-table/data-table.tsx");
    const blocks = source("webview/control-center/blocks.tsx");
    expect(grid).toContain("<DataTable table={table}");
    expect(grid).not.toContain("<GridCards");
    expect(grid).toContain("const BANDS = [640, 768]");
    expect(model).toContain("const body = Math.min(longest, nowrap ? 88 : 40)");
    expect(columns).toContain("whitespace-nowrap");
    expect(columns).not.toContain("whitespace-normal [overflow-wrap:anywhere]");
    expect(table).toContain("regionLabel");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain(".cc-static-table");
    expect(blocks).toContain("cc-static-table");
    expect(blocks).toContain('className="whitespace-nowrap"');
  });

  it("does not show sticky Save/Cancel when no settings field has changed", () => {
    const forms = source("webview/control-center/forms/form-block.tsx");
    expect(forms).toContain("editable && (dirty || d.pending)");
    expect(forms).toContain("<ButtonGroup>");
    expect(forms).toContain("cc-form-actions");
    expect(forms).not.toContain("      {editable ? (");
  });

  it("aligns switches independently from flexible input fields", () => {
    const fields = source("webview/control-center/forms/fields.tsx");
    expect(fields).toContain('data-kind={f.kind}');
    expect(fields).toContain("cc-field-switch");
    expect(fields).toContain("cc-field-number");
    expect(fields).toContain("cc-field-input");
    expect(css).toContain('.cc-field-row[data-kind="boolean"]');
    expect(css).toContain("grid-template-columns: minmax(0,1fr) max-content");
    expect(css).toContain("@container form (min-width: 620px)");
  });

  it("joins related actions into a proper group and does not join danger or disabled actions", () => {
    const action = source("components/app/action-button.tsx");
    const group = source("components/ui/button-group.tsx");
    expect(action).toContain("<ButtonGroup");
    expect(group).toContain('data-slot="button-group"');
    expect(action).toContain("b.danger === true || b.disabledReason !== undefined");
    expect(css).toContain(".cc-button-group");
  });

  it("shows the active navigation item without an extra selection stripe and increases small reading text", () => {
    expect(css).toContain('.cc-nav-link[aria-current="page"] { box-shadow: none');
    expect(css).toContain(".cc-shell { font-size: max(14px");
    expect(css).toContain(".cc-settings-section-fields");
  });

  it("does not move secret, permission, or approval decisions into presentation", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const forms = source("webview/control-center/forms/form-block.tsx");
    const approval = source("webview/approval/DecisionPage.tsx");
    expect(blocks).not.toContain("dangerouslySetInnerHTML");
    expect(forms).toContain("submitForm(");
    expect(approval).toContain("c.decide(");
    expect(approval).toContain('data-choice="deny"');
  });
});