// @vitest-environment happy-dom
import { cleanup, click, find, mount, posted, settle, type } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { ResolvedField, ResolvedForm } from "../src/ui/forms/types";
import type { Block } from "../src/ui/presentation/blocks";
import { SettingsGroupsBlock } from "../src/webview/control-center/forms/settings-groups";
import { formsStore } from "../src/webview/control-center/forms/session";

afterEach(cleanup);

const rev = "0000000000000001";
const hours = (id: string): ResolvedField => ({ id, kind: "number", label: `Hours ${id}`, value: 24, defaultValue: 24, rev, impact: "live", min: 1, max: 168, integer: true });
const text = (id: string): ResolvedField => ({ id, kind: "text", label: `Path ${id}`, value: "", rev, impact: "live" });

type Groups = Extract<Block, { t: "settingsGroups" }>;

/** Two categories, "<n>.logs" and "<n>.run", each with one form; `matches` are the field ids the words hit. */
function page(n: string, query: string, matches: string[] = []): Groups {
  const form = (formId: string, fields: ResolvedField[]): ResolvedForm => ({
    formId, schemaVersion: 1, title: formId, revision: "1", fields, canSave: true,
    ...(query !== "" ? { matches: fields.map((f) => f.id).filter((id) => matches.includes(id)) } : {}),
  });
  return {
    t: "settingsGroups", query, head: [{ t: "search", label: "Search", value: query }],
    groups: [
      { id: `${n}.logs`, title: "Logs", forms: [form(`${n}.logs`, [hours(`${n}.a`), hours(`${n}.b`)])] },
      { id: `${n}.run`, title: "Run", forms: [form(`${n}.run`, [text(`${n}.py`)])] },
    ],
  };
}

const draw = (b: Groups) => createElement(TooltipProvider, null, createElement(SettingsGroupsBlock, { b }));
const input = (form: string, field: string): string => `[data-key="field:${form}:${field}"]`;
const save = (form: string): string => `[data-key="save:${form}"]`;
const count = (selector: string): number => document.querySelectorAll(selector).length;
const searchBox = (): HTMLInputElement => find(".cc-settings-search input") as HTMLInputElement;

async function edit(n: string, pairs: [form: string, field: string, value: string][]) {
  const m = await mount(draw(page(n, "")));
  for (const [form, field, value] of pairs) {
    // Browsing shows one category at a time.
    await click(`[data-key="settings:${form}"]`);
    await type(input(form, field), value);
  }
  return m;
}

describe("Settings search with unsaved edits", () => {
  it("keeps the edited field and its Save above the results, each field once, with the focus left in the search box", async () => {
    const m = await edit("s1", [["s1.logs", "s1.a", "48"]]);
    searchBox().focus();
    await m.redraw(draw(page("s1", "py", ["s1.py"])));
    expect(document.activeElement).toBe(searchBox());
    expect(count(input("s1.logs", "s1.a"))).toBe(1);
    expect(find(".cc-settings-editing").textContent).toContain("Outside search results");
    expect(find(".cc-settings-editing").textContent).toContain("Saved: 24");
    expect(count(`.cc-settings-editing ${save("s1.logs")}`)).toBe(1);
    expect(count(input("s1.logs", "s1.b"))).toBe(0);
    expect(count(input("s1.run", "s1.py"))).toBe(1);
  });

  it("keeps the edit when nothing matches, and Save sends only that form's change", async () => {
    const m = await edit("s2", [["s2.logs", "s2.a", "48"]]);
    await m.redraw(draw(page("s2", "xyz")));
    expect(count(input("s2.logs", "s2.a"))).toBe(1);
    await click(save("s2.logs"));
    expect(posted).toEqual([expect.objectContaining({ type: "form.submit", formId: "s2.logs", changes: { "s2.a": { base: rev, value: 48 } } })]);
  });

  it("lists two edited forms with their own actions and never writes across them", async () => {
    const m = await edit("s3", [["s3.logs", "s3.a", "48"], ["s3.run", "s3.py", "/usr/bin/python"]]);
    await m.redraw(draw(page("s3", "xyz")));
    expect(find(".cc-settings-editing").textContent).toContain("Editing · 2");
    await click(save("s3.run"));
    expect(posted).toEqual([expect.objectContaining({ formId: "s3.run", changes: { "s3.py": { base: rev, value: "/usr/bin/python" } } })]);
    await click('[data-key="cancel:s3.logs"]');
    expect(count(input("s3.logs", "s3.a"))).toBe(0);
    expect(count(input("s3.run", "s3.py"))).toBe(1);
  });

  it("does not move a result field while it is being edited, and keeps it in sight when its group is closed", async () => {
    const m = await mount(draw(page("s4", "")));
    await m.redraw(draw(page("s4", "path", ["s4.py"])));
    find(input("s4.run", "s4.py")).focus();
    await type(input("s4.run", "s4.py"), "x");
    expect(document.activeElement).toBe(find(input("s4.run", "s4.py")));
    expect(count(".cc-settings-editing")).toBe(0);
    expect(count(save("s4.run"))).toBe(1);
    const trigger = [...document.querySelectorAll<HTMLElement>(".cc-settings-results button")].find((x) => x.textContent === "Run")!;
    await settle(() => { trigger.click(); });
    expect(count(`.cc-settings-editing ${input("s4.run", "s4.py")}`)).toBe(1);
    expect(count(save("s4.run"))).toBe(1);
  });
});

describe("validation of a Settings form", () => {
  it("drops the field error and the count once 5000000000 becomes 48", async () => {
    await edit("v1", [["v1.logs", "v1.a", "5000000000"]]);
    await click(save("v1.logs"));
    expect(posted).toEqual([]);
    expect(document.activeElement).toBe(find(input("v1.logs", "v1.a")));
    expect(find('[data-key="errors:v1.logs"]').textContent).toBe("1 error");
    await type(input("v1.logs", "v1.a"), "48");
    expect(count('[data-key="errors:v1.logs"]')).toBe(0);
    expect(count("[role=alert]")).toBe(0);
    expect(find(save("v1.logs")).hasAttribute("aria-disabled")).toBe(false);
  });

  it("counts what is left after fixing one of two errors, jumps to it, and clears on reset to default", async () => {
    await edit("v2", [["v2.logs", "v2.a", "500"], ["v2.logs", "v2.b", "0"]]);
    expect(find('[data-key="errors:v2.logs"]').textContent).toBe("2 errors");
    await type(input("v2.logs", "v2.a"), "48");
    expect(find('[data-key="errors:v2.logs"]').textContent).toBe("1 error");
    await click('[data-key="errors:v2.logs"]');
    expect(document.activeElement).toBe(find(input("v2.logs", "v2.b")));
    await click('[data-key="reset:v2.logs:v2.b"]');
    expect(count('[data-key="errors:v2.logs"]')).toBe(0);
    expect(count("[role=alert]")).toBe(0);
  });

  it("keeps the host's own error after a failed save and moves to the refused field", async () => {
    await edit("v3", [["v3.logs", "v3.a", "48"]]);
    await click(save("v3.logs"));
    searchBox().blur();
    await settle(() => { formsStore.applyResult({ type: "form.result", formId: "v3.logs", ok: false, message: "Not saved.", applied: [], conflicts: [], failed: {}, fieldErrors: { "v3.a": "Refused.", form: "The settings file is read-only." } }); });
    expect(document.activeElement).toBe(find(input("v3.logs", "v3.a")));
    await type(input("v3.logs", "v3.a"), "49");
    expect(count('[data-key="errors:v3.logs"]')).toBe(0);
    expect(document.body.textContent).not.toContain("Refused.");
    expect(document.body.textContent).toContain("The settings file is read-only.");
  });
});
