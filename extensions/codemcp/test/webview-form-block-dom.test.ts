// @vitest-environment happy-dom
import { cleanup, click, find, mount, posted, settle } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { ResolvedField, ResolvedForm } from "../src/ui/forms/types";
import { FormBlock } from "../src/webview/control-center/forms/form-block";
import { formsStore } from "../src/webview/control-center/forms/session";

afterEach(cleanup);

describe("the Save button of a form", () => {
  it("is off, with the reason, while the only edit is in a field that is hidden now", async () => {
    const rev = "0000000000000001";
    const on: ResolvedField = { id: "h.on", kind: "boolean", label: "Cleanup", value: false, rev, impact: "live" };
    const keep: ResolvedField = { id: "h.keep", kind: "text", label: "Keep", value: "1", rev, impact: "live", showWhen: { field: "h.on", equals: true } };
    const form: ResolvedForm = { formId: "hidden.test", schemaVersion: 1, title: "T", revision: "1", fields: [on, keep], canSave: true };
    formsStore.ingest(form);
    formsStore.setValue(form.formId, keep, "2", "2");
    const { at } = await mount(createElement(TooltipProvider, null, createElement(FormBlock, { form })));
    const save = '[data-key="save:hidden.test"]';
    expect(find(save).getAttribute("aria-disabled")).toBe("true");
    expect(find('[data-key="cancel:hidden.test"]').hasAttribute("aria-disabled")).toBe(false);
    expect(at.textContent).toContain("An edit to a setting that is not shown now is kept.");
    await click(save);
    expect(posted).toEqual([]);

    await settle(() => { formsStore.setValue(form.formId, on, true); });
    expect(find(save).hasAttribute("aria-disabled")).toBe(false);
    expect(at.textContent).not.toContain("is kept.");
    await click(save);
    expect(posted).toEqual([expect.objectContaining({ type: "form.submit", changes: { "h.on": { base: rev, value: true }, "h.keep": { base: rev, value: "2" } } })]);
  });
});
