// @vitest-environment happy-dom
import { cleanup, click, find, key, mount, settle, type } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DecisionController, type Outgoing } from "../src/ui/decision-controller";
import type { DecisionView } from "../src/ui/decision-model";
import { DecisionPage } from "../src/webview/approval/DecisionPage";

afterEach(cleanup);

const PREVIEW = "0123456789abcdef0123456789abcdef";
const view = (over: Partial<DecisionView> = {}): DecisionView => ({
  page: "approval", title: "Run a command?", footer: "Closing denies.", labels: { highRisk: "", askedFor: "" },
  sections: [
    { kind: "code", heading: "Command", text: "git status", diff: false, open: [{ previewId: PREVIEW, label: "Open", title: "Open" }] },
    { kind: "markdown", heading: "Notes", text: "# Plan\n\ntext" },
  ],
  actions: { deny: { label: "Deny" }, positive: { label: "Allow once" }, session: { label: "Allow for this session", scope: "This command" } }, ...over,
});
async function open(v: DecisionView): Promise<{ sent: Outgoing[]; c: DecisionController; at: HTMLElement }> {
  const sent: Outgoing[] = [];
  const c = new DecisionController(v, (m) => { sent.push(m); });
  const { at } = await mount(createElement(DecisionPage, { view: v, controller: c }));
  return { sent, c, at };
}
const button = (choice: string): string => `[data-choice="${choice}"]`;

describe("the decision page", () => {
  it("opens with the focus on Deny and posts exactly the choice of the pressed button, once", async () => {
    for (const choice of ["deny", "allowOnce", "allowSession"]) {
      const { sent } = await open(view());
      expect(document.activeElement).toBe(find(button("deny")));
      await click(button(choice));
      await click(button("deny"));
      expect(sent).toEqual([{ type: "decide", choice }]);
      for (const x of ["deny", "allowOnce", "allowSession"]) expect((find(button(x)) as HTMLButtonElement).disabled, x).toBe(true);
      await cleanup();
    }
  });

  it("denies on Escape, and leaves only Deny once the time is up", async () => {
    const first = await open(view());
    await key(button("deny"), "Escape");
    expect(first.sent).toEqual([{ type: "decide", choice: "deny" }]);
    await cleanup();
    const { sent, c } = await open(view());
    await settle(() => { c.expire(); });
    await click(button("allowOnce"));
    expect(sent).toEqual([]);
    await click(button("deny"));
    expect(sent).toEqual([{ type: "decide", choice: "deny" }]);
  });

  it("opens a preview without deciding", async () => {
    const { sent } = await open(view());
    await click(`[data-preview="${PREVIEW}"]`);
    expect(sent).toEqual([{ type: "openPreview", previewId: PREVIEW }]);
    expect((find(button("allowOnce")) as HTMLButtonElement).disabled).toBe(false);
  });

  it("sends the typed comment with a rejected plan", async () => {
    const { sent } = await open(view({ page: "work-plan", actions: { deny: { label: "Reject" }, positive: { label: "Approve" }, close: { label: "Close" }, comment: { label: "Comment", placeholder: "" } } }));
    await type("textarea", "smaller steps");
    await click(button("reject"));
    expect(sent).toEqual([{ type: "decide", choice: "reject", comment: "smaller steps" }]);
  });

  it("says what each scrolling text region is", async () => {
    const { at } = await open(view());
    const named = [...at.querySelectorAll('[tabindex="0"][aria-label]')];
    expect(named.map((el) => el.getAttribute("aria-label"))).toEqual(["Command", "Notes"]);
    expect(named.map((el) => el.getAttribute("role"))).toEqual(["region", "region"]);
  });
});
