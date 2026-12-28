// @vitest-environment happy-dom
import { cleanup, click, find, mount, posted, settle } from "./support/dom";
import { act, createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "../src/components/app/segmented-control";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { ResolvedField, ResolvedForm } from "../src/ui/forms/types";
import { FormBlock } from "../src/webview/control-center/forms/form-block";
import { formsStore } from "../src/webview/control-center/forms/session";

// Widths the layout would give: what the labels need, and what the column offers.
const widths = { needed: 300, available: 400 };
let resize: (() => void)[] = [];

beforeEach(() => {
  widths.needed = 300; widths.available = 400; resize = [];
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { resize.push(cb); } observe(): void {} unobserve(): void {} disconnect(): void {} });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("cc-segmented-ruler") ? widths.needed : 0; });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("cc-segmented-host") ? widths.available : 0; });
});
afterEach(async () => { await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const relayout = (change: Partial<typeof widths>): Promise<void> => settle(() => { Object.assign(widths, change); for (const cb of resize) cb(); });
const options = [{ value: "latest", label: "Latest", key: "k:latest" }, { value: "pinned", label: "Pin version", key: "k:pinned" }];
const trigger = '[data-slot="select-trigger"]';

function Harness() {
  const [value, setValue] = useState("latest");
  return createElement(SegmentedControl, { options, value, onChange: setValue, className: "cc-form-segmented", "aria-label": "Channel" });
}

describe("a segmented control that may not fit", () => {
  it("is a group while its labels fit and a dropdown once they need one pixel more, and back", async () => {
    const { at } = await mount(createElement(Harness));
    const group = () => at.querySelector('[data-slot="toggle-group"]');
    await relayout({ available: 300 });
    expect(group()).not.toBeNull();
    await relayout({ available: 299 });
    expect(group()).toBeNull();
    expect(find(trigger).textContent).toContain("Latest");
    // Longer labels or a zoom change what is needed; a hidden tab (no width) changes nothing.
    await relayout({ available: 0 });
    expect(group()).toBeNull();
    await relayout({ available: 320, needed: 321 });
    expect(group()).toBeNull();
    await relayout({ needed: 320 });
    expect(group()).not.toBeNull();
  });

  it("keeps the choice and the focus across both changes of shape", async () => {
    await mount(createElement(Harness));
    await click('[data-key="k:pinned"]');
    act(() => { find('[data-key="k:pinned"]').focus(); });
    await relayout({ available: 100 });
    expect(document.activeElement).toBe(find(trigger));
    expect(find(trigger).textContent).toContain("Pin version");
    await relayout({ available: 400 });
    expect(document.activeElement).toBe(find('[data-key="k:pinned"]'));
    expect(find('[data-key="k:pinned"]').getAttribute("data-state")).toBe("on");
  });

  it("does not take focus that was elsewhere", async () => {
    await mount(createElement(Harness));
    await relayout({ available: 100 });
    expect(document.activeElement).toBe(document.body);
  });
});

describe("a stored value of the wrong type", () => {
  const rev = "0000000000000001";
  const field: ResolvedField = { id: "w.on", kind: "boolean", label: "Auto download", value: false, defaultValue: true, rev, impact: "live", invalid: "CodeMCP is using Off for now." };
  const form: ResolvedForm = { formId: "repair.test", schemaVersion: 1, title: "T", revision: "1", fields: [field], canSave: true };
  const view = (f: ResolvedForm) => createElement(TooltipProvider, null, createElement(FormBlock, { form: f }));
  const reset = '[data-key="reset:repair.test:w.on"]';

  it("writes nothing until Reset is pressed, then sends the default once; the warning leaves with a valid value", async () => {
    const { at, redraw } = await mount(view(form));
    expect(at.textContent).toContain("The saved value is invalid.");
    expect(at.textContent).toContain("CodeMCP is using Off for now. Choose Reset to restore the default value.");
    expect(posted).toEqual([]);
    await click(reset);
    await click(reset);
    expect(posted).toEqual([expect.objectContaining({ type: "form.submit", formId: "repair.test", changes: { "w.on": { base: rev, value: true } } })]);

    await settle(() => { formsStore.applyResult({ type: "form.result", formId: "repair.test", ok: true, message: "", applied: ["w.on"], failed: {}, conflicts: [], fieldErrors: {} }); });
    const valid = { ...field };
    delete valid.invalid;
    await redraw(view({ ...form, revision: "2", fields: [{ ...valid, value: true, rev: "0000000000000002" }] }));
    expect(at.textContent).not.toContain("invalid");
  });
});
