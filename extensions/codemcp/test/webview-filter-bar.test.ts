import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Block } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { Blocks } from "../src/webview/control-center/blocks.js";
import { parseSnapshot } from "../src/ui/capabilities-model.js";
import { rawSnapshot } from "./support/capabilities.js";
import { state } from "./support/ui-state.js";
import { traceView } from "./support/trace.js";

// The page modules read the CSP nonce and listen on the window as soon as they load.
vi.hoisted(() => { Object.assign(globalThis, { window: { addEventListener: () => undefined }, document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const draw = (blocks: Block[]): string => renderToStaticMarkup(React.createElement(Blocks, { blocks }));

describe("a toolbar with a search box", () => {
  it("draws the named search first, without a visible label, ahead of the filters and the actions", () => {
    const html = draw([{
      t: "toolbar", label: "Bar", search: { label: "Search calls (tool, caller)", placeholder: "Search calls", value: "" },
      filters: [{ t: "filters", label: "Origin", items: [{ label: "All", action: "ui.capabilities.filter", target: "origin:all", active: true }] }],
      buttons: [{ label: "Export", action: "trace.export" }],
    }]);
    expect(html).not.toContain("<label");
    expect(html).toMatch(/<input[^>]*aria-label="Search calls \(tool, caller\)"[^>]*placeholder="Search calls"/);
    const order = ["<input", "cc-segments", "cc-toolbar-end"].map((x) => html.indexOf(x));
    expect(order.every((at, i) => at > (order[i - 1] ?? -1))).toBe(true);
  });

  it("leaves a toolbar without a search outside any query container", () => {
    expect(draw([{ t: "toolbar", label: "Bar", buttons: [{ label: "Export", action: "trace.export" }] }])).not.toContain("cc-filterbar");
  });

  it("is what Activity and the Capabilities tools tab draw, with no search box of their own left beside it", () => {
    const pages = [
      pageOf("tools.activity", state({ trace: traceView({}) }), freshView()),
      pageOf("capabilities", state({ capSnapshot: parseSnapshot(rawSnapshot({}))! }), { ...freshView(), capTab: "tools" }),
    ];
    for (const { blocks } of pages) {
      expect(blocks.filter((b) => b.t === "search")).toHaveLength(0);
      expect(blocks.filter((b) => b.t === "toolbar" && b.search !== undefined)).toHaveLength(1);
    }
  });
});
