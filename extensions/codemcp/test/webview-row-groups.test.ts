import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Block } from "../src/ui/presentation/blocks.js";
import { Blocks } from "../src/webview/control-center/blocks.js";

// The page modules read the CSP nonce and listen on the window as soon as they load.
vi.hoisted(() => { Object.assign(globalThis, { window: { addEventListener: () => undefined }, document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const list = (id: string): Block => ({ t: "rows", label: id, items: [{ id, title: id }] });
const draw = (blocks: Block[]): string => renderToStaticMarkup(React.createElement(Blocks, { blocks }));

describe("row columns shared down the page", () => {
  it("keeps lists separated by prose and folds on one grid", () => {
    const html = draw([list("switches"), { t: "text", text: "note" }, { t: "disclosure", open: true, summary: "Basic", blocks: [list("help")] }, { t: "text", text: "after" }]);
    expect(html.match(/class="cc-row-groups"/g)).toHaveLength(1);
    // Nothing behind the last list joins the grid.
    expect(html).toMatch(/<\/div>\s*<p[^>]*>after<\/p>$/);
  });

  it("leaves a single list, or a fold that holds more than rows, alone", () => {
    expect(draw([list("only"), { t: "text", text: "note" }])).not.toContain("cc-row-groups");
    expect(draw([list("a"), { t: "disclosure", summary: "Form", blocks: [{ t: "text", text: "x" }] }])).not.toContain("cc-row-groups");
  });
});
