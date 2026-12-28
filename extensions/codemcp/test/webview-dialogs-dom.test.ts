// @vitest-environment happy-dom
import { cleanup, click, find, key, mount, posted, settle, type } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { DialogHostMessage } from "../src/ui/dialog-types";
import type { BearerData, BearerDraft } from "../src/ui/editors/kinds/bearer";
import type { EditorState } from "../src/ui/editors/protocol";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { receive } from "../src/lib/host-state";
import { PageDialog } from "../src/webview/control-center/page-dialog";
import { EditorApp } from "../src/webview/editor/App";

const host = (m: DialogHostMessage): Promise<void> => settle(() => { receive(m); });
let id = "d0";
afterEach(async () => { await host({ type: "dialog.close", id }); await cleanup(); });

/** The one button of the dialog with these words. */
async function press(words: string): Promise<void> {
  const all = [...document.querySelectorAll<HTMLElement>('[role$="dialog"] button')].filter((b) => b.textContent === words);
  expect(all, words).toHaveLength(1);
  all[0]!.dataset["pressed"] = "";
  await click("[data-pressed]");
  delete all[0]!.dataset["pressed"];
}

describe("a question on the page", () => {
  it("answers a confirmation with the pressed button, and Escape is a No", async () => {
    await mount(createElement(PageDialog));
    for (const [at, answer] of [[() => press("Restart"), true], [() => press("Cancel"), false], [() => key('[role$="dialog"]', "Escape"), false]] as const) {
      id = `d${Number(id.slice(1)) + 1}`;
      posted.length = 0;
      await host({ type: "dialog.open", id, kind: "confirm", title: "Restart?", detail: "It stops requests.", button: "Restart", danger: false });
      expect(find('[role$="dialog"]').contains(document.activeElement)).toBe(true);
      await at();
      expect(posted).toEqual([{ type: "dialog.confirm", id, accepted: answer }]);
      expect(document.querySelector('[role$="dialog"]')).toBeNull();
    }
  });

  it("keeps a refused text open with the reason", async () => {
    await mount(createElement(PageDialog));
    id = "d11";
    await host({ type: "dialog.open", id, kind: "input", title: "Name", prompt: "", value: "", password: false, multiline: false });
    await type('[role$="dialog"] input', "ab");
    await press("OK");
    expect(posted).toEqual([{ type: "dialog.input", id, value: "ab" }]);
    await host({ type: "dialog.invalid", id, text: "too short" });
    expect(find('[role$="dialog"]').textContent).toContain("too short");
  });

  it("says Copied for a one-time value only after the clipboard took it, and says so when it did not", async () => {
    await mount(createElement(PageDialog));
    id = "d12";
    await host({ type: "dialog.open", id, kind: "reveal", title: "Created", note: "", items: [{ label: "Client secret", text: "s3" }] });
    const text = (): string => find('[role$="dialog"]').textContent!;
    await press("Copy");
    expect(posted).toEqual([{ type: "dialog.copy", id, index: 0 }]);
    expect(text()).not.toContain("Copied");
    await host({ type: "dialog.copied", id, index: 0, ok: false });
    expect(text()).not.toContain("Copied");
    expect(find('[role$="dialog"] [role="alert"]').textContent).toContain("Could not copy");
    await press("Copy");
    await host({ type: "dialog.copied", id, index: 0, ok: true });
    expect(text()).toContain("Copied");
    expect(document.querySelector('[role$="dialog"] [role="alert"]')).toBeNull();
  });
});

describe("the form editor", () => {
  const draft: BearerDraft = { name: "CI", scopes: ["read"], connections: ["local"], expiry: "24h", customAt: null };
  const data: BearerData = { existing: [], scopeOptions: [{ id: "read", label: "Read", high: false, ask: false }], limits: { local: ["read"], remote: ["read"], named: ["read"] }, denied: [] };
  const state = (over: Partial<EditorState> = {}): EditorState => ({ kind: "bearer", title: "Add token", crumb: "", status: "editing", rev: 3, draft, data, pending: false, errors: {}, primary: { label: "Create", disabled: false }, ...over });
  const editor = (s: EditorState) => createElement(TooltipProvider, null, createElement(EditorApp, { state: s }));

  it("sends every change with the state it was typed into, then the submit", async () => {
    const { at } = await mount(editor(state()));
    const name = [...at.querySelectorAll<HTMLInputElement>("input")].find((el) => el.value === "CI")!;
    name.id = "name-under-test";
    await type("#name-under-test", "CI 2");
    expect(posted).toEqual([{ type: "editor.draft", seq: 1, rev: 3, draft: { ...draft, name: "CI 2" } }]);
    posted.length = 0;
    await click('[data-key="editor:submit"]');
    expect(posted).toEqual([{ type: "editor.submit" }]);
  });

  it("confirms a review with its token only, and starts the reader at its heading", async () => {
    const { redraw } = await mount(editor(state()));
    await redraw(editor(state({ status: "review", review: { title: "Create this token?", rows: [], confirmLabel: "Create", token: 7 } })));
    expect(document.activeElement?.textContent).toBe("Create this token?");
    await click('[data-key="editor:confirm"]');
    await click('[data-key="editor:back"]');
    expect(posted).toEqual([{ type: "editor.confirm", token: 7 }, { type: "editor.back" }]);
  });

  it("sends nothing while a save runs", async () => {
    await mount(editor(state({ status: "busy" })));
    await click('[data-key="editor:submit"]');
    expect(posted).toEqual([]);
  });
});
