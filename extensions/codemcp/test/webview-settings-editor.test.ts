import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FORMS } from "../src/ui/forms/registry";
import type { ResolvedField } from "../src/ui/forms/types";
import { sectionsForForm } from "../src/webview/control-center/forms/sections";
import { noticePoints } from "../src/webview/control-center/notice-format";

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

  it("splits managed agents into Identity, Browser, and Execution", () => {
    const form = FORMS.find((f) => f.id === "managed.config")!;
    const result = sectionsForForm(formId(form.id), form.fields.map(sample));
    expect(result.map((s) => s.title)).toEqual(["Identity", "Browser", "Execution"]);
    expect(result.map((s) => s.fields.map((f) => f.id))).toEqual([
      ["managed.connectorName", "managed.connectorAppId"],
      ["managed.adapter", "managed.userDataDir"],
      ["managed.maxAgents"],
    ]);
  });

  it("groups meaningful settings and connection sections, including security controls", () => {
    const names: Record<string, string[]> = {
      "settings.runtimes": ["Bun", "Python", "Downloads"],
      "settings.terminal": ["Cleanup", "Display"],
      "settings.logs": ["Logging", "Retention"],
      "settings.connections": ["OpenAI", "Local MCP", "Cloudflare", "Access policy"],
      "settings.browser": ["Browser mode", "Installed browser", "Sign-in checks"],
      "connection.named": ["Tunnel", "Authentication", "Access policy"],
    };
    for (const [id, labels] of Object.entries(names)) {
      const form = FORMS.find((f) => f.id === id)!;
      expect(sectionsForForm(formId(id), form.fields.map(sample)).map((s) => s.title), id).toEqual(labels);
    }
  });

  it("only renders host-provided fields, including filtered search results", () => {
    const result = sectionsForForm(formId("managed.config"), [sample("managed.userDataDir"), sample("managed.maxAgents")]);
    expect(result.map((s) => [s.id, s.fields.length])).toEqual([["browser", 1], ["execution", 1]]);
    expect(result.every((s) => s.fields.every((f) => f.id !== "managed.connectorName"))).toBe(true);
  });

  it("handles future host fields safely without creating another setting or authority", () => {
    const unknown = sample("managed.futureSetting");
    const grouped = sectionsForForm(formId("managed.config"), [unknown]);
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

  it("renders Title and Value headers with normal-weight values on all read-only tables", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const css = source("theme/console.css");
    expect(blocks).toContain('<TableHead>{t("web.control_center.blocks.title")}</TableHead>');
    expect(blocks).toContain('<TableHead>{t("web.control_center.blocks.value")}</TableHead>');
    expect(css).toContain('.cc-facts .cc-fact-value { font-weight: 400; }');
  });

  it("uses stable connected number stepper geometry and a full-sized Radix switch thumb", () => {
    const fields = source("webview/control-center/forms/fields.tsx");
    const switchUi = source("components/ui/switch.tsx");
    const css = source("theme/console.css");
    expect(fields).toContain('stepped && "cc-number-stepper"');
    expect(css).toContain("grid-template-columns: 32px minmax(60px, 78px) 32px");
    expect(css).toContain(".cc-number-stepper .cc-field-number");
    expect(css).toContain(".cc-field-controls-switch");
    expect(switchUi).toContain('size-[16px] data-[state=checked]:translate-x-[16px]');
    expect(switchUi).toContain('h-[20px] w-[36px]');
  });

  it("draws facts and other read-only tables with the same accessible shadcn table design", () => {
    const blocks = source("webview/control-center/blocks.tsx");
    const css = source("theme/console.css");
    expect(blocks).toContain('className="cc-static-table cc-facts');
    expect(blocks).toContain('scope="row"');
    expect(blocks).toContain('<Table className="w-max min-w-full table-auto">');
    expect(css).toContain(".cc-static-table [data-slot=\"table-header\"]");
    expect(css).toContain(".cc-facts .cc-fact-value");
    expect(css).toContain("font-size: 13.5px");
    expect(css).toContain("overflow-x: auto");
  });
});