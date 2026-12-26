import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FORMS } from "../src/ui/forms/registry";
import type { ResolvedField, ResolvedForm } from "../src/ui/forms/types";
import { FieldRow } from "../src/webview/control-center/forms/fields";
import { formsStore } from "../src/webview/control-center/forms/session";
import { sectionsForForm } from "../src/webview/control-center/forms/sections";
import { noticePoints } from "../src/webview/control-center/notice-format";

// The renderer's modules read the page's script tag and listen for its unload at import; there is no page here.
vi.mock("../src/lib/nonce", () => ({ cspNonce: undefined }));
vi.hoisted(() => { globalThis.window ??= { addEventListener: () => undefined, setTimeout: () => 0 } as unknown as Window & typeof globalThis; });

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const source = (name: string): string => readFileSync(join(sourceRoot, name), "utf8");
const sample = (id: string): ResolvedField => ({
  id, kind: "text", label: id, value: "example", rev: "1234567890abcdef", impact: "live",
});

describe("grouped settings editor", () => {
  it("places every host-allowlisted field exactly once, across every form", () => {
    for (const form of FORMS) {
      const visible = form.fields.map(sample);
      const result = sectionsForForm({ formId: form.id }, visible);
      const mapped = result.flatMap((section) => section.fields.map((field) => field.id));
      expect(mapped.length, form.id).toBe(form.fields.length);
      expect(new Set(mapped).size, form.id).toBe(form.fields.length);
      expect([...mapped].sort(), form.id).toEqual([...form.fields].sort());
    }
  });

  it("groups meaningful settings and connection sections, including security controls", () => {
    const names: Record<string, string[]> = {
      "settings.runtimes": ["Bun", "Python", "Downloads"],
      "settings.terminal": ["Cleanup", "Display"],
      "settings.logs": ["Logging", "Retention"],
      "settings.connections": ["OpenAI", "Local MCP", "Cloudflare", "Access policy"],
      "settings.camoufox": ["Sessions", "Network"],
      "connection.named": ["Tunnel", "Authentication", "Access policy"],
    };
    for (const [id, labels] of Object.entries(names)) {
      const form = FORMS.find((f) => f.id === id)!;
      expect(sectionsForForm(formId(id), form.fields.map(sample)).map((s) => s.title), id).toEqual(labels);
    }
  });

  it("only renders host-provided fields, including filtered search results", () => {
    const result = sectionsForForm(formId("settings.camoufox"), [sample("browser.allowPrivateNetwork")]);
    expect(result.map((s) => [s.id, s.fields.length])).toEqual([["network", 1]]);
  });

  it("handles future host fields safely without creating another setting or authority", () => {
    const unknown = sample("browser.futureSetting");
    const grouped = sectionsForForm(formId("settings.camoufox"), [unknown]);
    expect(grouped).toMatchObject([{ id: "other", title: "Other settings", fields: [unknown] }]);
    expect(sectionsForForm(formId("future.form"), [unknown])).toMatchObject([{ id: "main", fields: [unknown] }]);
  });

  it("uses real Radix controls and preserves host-driven validation and conflict handling", () => {
    const fields = source("webview/control-center/forms/fields.tsx");
    const block = source("webview/control-center/forms/form-block.tsx");
    const css = source("theme/console.css");

    expect(block).toContain("sectionsForForm(form, shown)");
    expect(block).toContain('data-settings-section={section.id}');
    expect(block).toContain("editable && (dirty || d.pending)");
    expect(block).toContain("submitForm(form.formId, \"all\")");

    expect(fields).toContain('<ToggleGroup type="single"');
    expect(fields).toContain('className="cc-form-segmented"');
    expect(fields).toContain('className={cn("cc-number-control", stepped && "cc-number-stepper")}');
    expect(fields).toContain("<Popover>");
    expect(fields).toContain('data-key={`reset:${formId}:${f.id}`}');
    expect(fields).toContain("formsStore.resetToDefault(formId, f)");
    expect(fields).toContain("d.conflicts.has(f.id)");
    expect(fields).toContain("formsStore.secretOf(formId, f.id)");

    expect(css).toContain("@container form (min-width: 620px)");
    expect(css).toContain(".cc-settings-section");
    expect(css).toContain(".cc-field-row[data-kind=\"boolean\"]");
    expect(css).toContain(".cc-setting-info-popover");
  });
});

const formId = (id: string): { formId: string } => ({ formId: id });

describe("the info trigger of a field", () => {
  it("follows the label as its own named button, with the edited marker after it", () => {
    const field: ResolvedField = { id: "a.flag", kind: "boolean", label: "A long label that wraps", help: "More.", value: false, rev: "1", impact: "live" };
    const form: ResolvedForm = { formId: "info.test", schemaVersion: 1, title: "T", revision: "1", fields: [field], canSave: true };
    const d = formsStore.ingest(form);
    formsStore.setValue(form.formId, field, true);
    const html = renderToStaticMarkup(createElement(FieldRow, { form, d, f: field }));
    // The button is a sibling right after the label's end, never inside it, so a click on the label cannot open it.
    expect(html).toMatch(/A long label that wraps<\/label><button[^>]*aria-label="Details for A long label that wraps"/);
    expect(html).toMatch(/<\/button><span id="ff-info-test-a-flag-edited" class="cc-setting-edited">/);
    expect(html).toContain('aria-describedby="ff-info-test-a-flag-edited"');
  });
});

describe("status notices and semantic reference tables", () => {
  it("renders separate bullet points for multiple ideas, without breaking version numbers or domains", () => {
    expect(noticePoints("Current mode: Full Control. Sign-in scopes still apply.")).toEqual([
      "Current mode: Full Control.", "Sign-in scopes still apply.",
    ]);
    expect(noticePoints("Discovery checks passed · Client authorization not verified")).toEqual([
      "Discovery checks passed", "Client authorization not verified",
    ]);
    expect(noticePoints("Version v0.3.0, protocol v1.")).toEqual(["Version v0.3.0, protocol v1."]);
    expect(noticePoints("Everything passed or is intentionally off.")).toEqual(["Everything passed or is intentionally off."]);
    expect(noticePoints("")).toEqual([]);
  });

  it("uses the shared dot-list notice content for both status and actionable alerts", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const banner = source("components/registry/localmode/system-notice-banner.tsx");
    expect(blocks).toContain("noticePoints(details)");
    expect(blocks).toContain('className="cc-notice-points"');
    expect(blocks).toContain("<NoticeBody title={b.title} text={b.text} />");
    expect(blocks).toContain("<NoticeBody text={b.text} />");
    expect(banner).toContain('<div className="min-w-0 flex-1');
  });


  it("uses stable connected number stepper geometry and a full-sized Radix switch thumb", () => {
    const fields = source("webview/control-center/forms/fields.tsx");
    const switchUi = source("components/ui/switch.tsx");
    const css = source("theme/console.css");
    expect(fields).toContain('stepped && "cc-number-stepper"');
    expect(css).toContain(".cc-number-stepper .cc-field-number");
    expect(css).toContain(".cc-field-controls-switch");
    expect(switchUi).toContain('size-[16px] data-[state=checked]:translate-x-[16px]');
    expect(switchUi).toContain('h-[20px] w-[36px]');
  });

});