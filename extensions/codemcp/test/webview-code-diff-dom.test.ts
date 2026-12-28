// @vitest-environment happy-dom
import { cleanup, click, mount } from "./support/dom";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeViewer } from "../src/components/app/code-viewer";

afterEach(cleanup);

const PATCH = "--- a/x.js\n+++ b/x.js\n@@ -4,3 +4,3 @@\n \tkeep  \n---count;\n-total = --other;\n+++count;\n+total = ++other;\n";

describe("the diff viewer", () => {
  it("puts numbers and signs in a gutter and leaves the source, operators and headers as they are", async () => {
    const { at } = await mount(createElement(CodeViewer, { title: "Proposal", text: PATCH, diff: true }));
    const rows = [...at.querySelectorAll(".cm-diff-line")].map((row) => [
      row.querySelector('[data-side="old"]')?.textContent, row.querySelector('[data-side="new"]')?.textContent,
      row.querySelector(".cm-diff-sign")?.textContent, row.querySelector(".cm-diff-text")?.textContent,
    ]);
    expect(rows).toEqual([
      [undefined, undefined, undefined, "--- a/x.js"],
      [undefined, undefined, undefined, "+++ b/x.js"],
      [undefined, undefined, undefined, "@@ -4,3 +4,3 @@"],
      ["4", "4", "", "\tkeep  "],
      ["5", "", "-", "--count;"],
      ["6", "", "-", "total = --other;"],
      ["", "5", "+", "++count;"],
      ["", "6", "+", "total = ++other;"],
    ]);
    expect(at.querySelector(".cm-code-title")?.textContent).toBe("x.js");
    expect(at.querySelector(".cm-code-stats")?.textContent).toBe("+2−2");
  });

  it("copies the patch exactly as it was given", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const crlf = PATCH.replaceAll("\n", "\r\n");
    await mount(createElement(CodeViewer, { title: "Proposal", text: crlf, diff: true }));
    await click('[data-key="code:copy"]');
    expect(writeText).toHaveBeenCalledWith(crlf);
    vi.unstubAllGlobals();
  });
});
