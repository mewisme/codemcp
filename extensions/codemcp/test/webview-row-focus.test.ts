// Design Review 06, audit 11: the page moves to the row of what was just saved.
import { describe, expect, it } from "vitest";
import { focusRow } from "../src/webview/control-center/row-focus";

describe("the saved row", () => {
  it("scrolls to it and focuses its control, and reports a row that is not drawn", () => {
    const calls: string[] = [];
    const control = { focus: () => calls.push("focus"), matches: () => false };
    const row = { getAttribute: () => "token.a", querySelector: () => control, scrollIntoView: () => calls.push("scroll"), setAttribute: () => undefined };
    const root = { querySelectorAll: () => [row] } as unknown as ParentNode;
    expect(focusRow(root, "token.other")).toBe(false);
    expect(focusRow(root, "token.a")).toBe(true);
    expect(calls).toEqual(["scroll", "focus"]);
  });

  it("focuses the row, not a destructive button that Enter would press", () => {
    const calls: string[] = [];
    const remove = { focus: () => calls.push("delete"), matches: () => true };
    const row = { getAttribute: () => "client.a", querySelector: (q: string) => (q === ".cc-row-hit" ? null : remove), scrollIntoView: () => undefined, setAttribute: () => undefined, focus: () => calls.push("row") };
    expect(focusRow({ querySelectorAll: () => [row] } as unknown as ParentNode, "client.a")).toBe(true);
    expect(calls).toEqual(["row"]);
  });
});
