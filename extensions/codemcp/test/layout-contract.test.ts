import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LAYOUT_MAX, LAYOUT_MIN, READING_WIDTH, SPLIT_MIN } from "../src/webview/control-center/layout-widths.js";

const themes = fileURLToPath(new URL("../src/theme/", import.meta.url));
const css = (name: string): string => readFileSync(`${themes}${name}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The sidebar has its own viewport. */
const sheets = readdirSync(themes).filter((f) => f.endsWith(".css") && f !== "sidebar.css");
/** Decision pages and the browser viewer follow their real width. */
const standalone = /^\s*(\.cc-(decision|viewer)-[a-z-]+\s*,?\s*)+$/;

describe("the Control Center layout contract", () => {
  it("is 640 to 1440px, split from 860px, and the tokens and page stylesheet say the same", () => {
    expect([LAYOUT_MIN, SPLIT_MIN, LAYOUT_MAX]).toEqual([640, 860, 1440]);
    const tokens = css("tokens.css");
    expect(tokens).toContain(`--ds-page-min: ${LAYOUT_MIN}px;`);
    expect(tokens).toContain(`--ds-page-max: ${LAYOUT_MAX}px;`);
    expect(tokens).toContain(`--ds-reading-width: ${READING_WIDTH}px;`);
    const layout = css("layout.css");
    expect(layout).toContain('.cc-shell[data-layout="page"] { min-width: var(--ds-page-floor); }');
    expect(layout).toContain("width: 100%; max-width: var(--ds-page-max); margin-inline: auto;");
  });

  it("floors the page at the minimum less the vertical scrollbar, so a 640px view does not scroll sideways", () => {
    expect(css("tokens.css")).toContain("--ds-page-floor: calc(var(--ds-page-min) - (100vw - 100%));");
    expect(css("editor.css")).toContain("min-width: var(--ds-page-floor); max-width: var(--ds-page-max);");
    const unadjusted = sheets.filter((f) => /min-(?:width|inline-size):\s*(?:var\(--ds-page-min\)|640px)/.test(css(f)));
    expect(unadjusted).toEqual([]);
  });

  it("has no page-level breakpoint below the minimum width", () => {
    const offenders: string[] = [];
    for (const file of sheets) {
      // Page-level queries: the viewport (@media) and the page's own container (`app`). Component containers are free.
      for (const m of css(file).matchAll(/@(?:media|container app)\s*\((?:max|min)-width:\s*(\d+)px\)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
        if (Number(m[1]) >= LAYOUT_MIN) continue;
        for (const rule of m[2]!.matchAll(/([^{}]+)\{/g)) if (!standalone.test(rule[1]!)) offenders.push(`${file} @${m[1]}: ${rule[1]!.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("gives every route the same page width: no per-route or per-data cap on the page column", () => {
    const offenders: string[] = [];
    for (const file of sheets) {
      for (const [, selector, body] of css(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/(?:^|;)\s*(?:max-)?(?:width|inline-size)\s*:/.test(body!)) continue;
        if (!/\.page-|data-key|data-route|:has\(/.test(selector!)) continue;
        let bare = selector!.trim();
        for (let prev = ""; prev !== bare; ) { prev = bare; bare = bare.replace(/\([^()]*\)/g, ""); }
        if (bare.split(",").some((s) => /\.cc-content(?:-inner)?(?![\w-])/.test(s.trim().split(/[\s>+~]+/).pop()!))) offenders.push(`${file}: ${selector!.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("fills the parent: the reading measure caps prose, never a box, and no wide rule pulls actions off the far edge", () => {
    const layout = css("layout.css");
    const boxes = /\.cc-(card|alert|summary|status-line|facts|settings-editor|settings-search|choice-fieldset|pair|copy-row|row-copy|rows|list)$|\[data-slot="item-content"\]$/;
    const capped = [...layout.matchAll(/([^{}]+)\{[^{}]*max-width: var\(--ds-reading-width\)[^{}]*\}/g)]
      .flatMap(([, selector]) => selector!.replace(/^[^:]*:is\(([\s\S]*)\)\s*$/, "$1").split(/,(?![^()]*\))/))
      .map((s) => s.trim()).filter((s) => boxes.test(s));
    expect(capped).toEqual([]);
    expect(layout).not.toContain("margin-inline-start: 0");
  });

  it("aligns each group of rows on one grid, with state, actions and chevron in shared tracks", () => {
    const consoleCss = css("console.css");
    expect(consoleCss).toContain("[copy] minmax(0, 1fr) [status] auto [end] auto [chevron] auto");
    expect(consoleCss).toContain(".cc-rows > .cc-row { display: grid; grid-template-columns: subgrid;");
    expect(consoleCss).toContain("[copy] minmax(0, 1fr) [status] auto [end] auto; container: list / inline-size;");
  });

  it("puts a switch at the trailing edge, with no empty track after it and the help below", () => {
    const consoleCss = css("console.css");
    expect(consoleCss).toContain('.cc-field-row[data-kind="boolean"] { grid-template-columns: minmax(0, 1fr) max-content; grid-template-areas: "path path" "title control" "help help";');
    expect(css("layout.css")).not.toContain("cc-field-row");
  });

  it("leaves short copy, forms and cards unmeasured: only .cc-reading and the empty state take a reading measure", () => {
    const measured: string[] = [];
    for (const file of ["layout.css", "console.css", "routing-editor.css"]) {
      for (const [, selector, body] of css(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (/max-width:\s*(var\(--ds-reading-width\)|\d+ch)/.test(body!)) measured.push(selector!.trim());
      }
    }
    expect(measured).toEqual([".cc-reading", ".cc-empty-text"]);
  });

  it("lines sibling row sections up on the parent's tracks", () => {
    expect(css("console.css")).toContain(".cc-row-groups > .cc-rows { grid-template-columns: subgrid; margin-bottom: 0; container: none; }");
  });

  it("draws no contrast border around a link button, which has no padding to hold one", () => {
    expect(css("console.css")).toContain(':is(.cc-shell, .cm-editor) [data-slot="button"]:not(.cc-link) { border: 1px solid var(--ds-line); }');
  });

  it("reserves no scrollbar strip in the sidebar and keeps the state glyph off its text", () => {
    expect(css("sidebar.css")).toContain("html { scrollbar-gutter: auto; }");
    expect(css("sidebar.css")).toContain(".sb-sub { display: flex; column-gap: 4px;");
  });
});
