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
    expect(layout).toContain('.cc-shell[data-layout="page"] { min-width: var(--ds-page-min); }');
    expect(layout).toContain("min-width: var(--ds-page-min); max-width: var(--ds-page-max); margin-inline: auto;");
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

  it("switches the endpoint form at the same width as the lists", () => {
    expect([...css("endpoints.css").matchAll(/@media \(max-width: (\d+)px\)/g)].map((m) => Number(m[1]))).toEqual([SPLIT_MIN - 1]);
  });
});
