import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const sheet = (name: string): string => readFileSync(join(src, "theme", name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
type Rgb = [number, number, number];
type Vars = Record<string, string>;

/** The custom properties a rule sets, by its exact selector. */
function vars(css: string, selector: string): Vars {
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === selector);
  if (!rule) throw new Error(`no rule ${selector}`);
  return Object.fromEntries([...rule[2]!.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

/** The colour a value ends up as over `behind`: hex, var() with a fallback, and an sRGB color-mix. */
function colour(value: string, all: Vars, behind: Rgb): Rgb {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb;
  if (value === "transparent") return behind;
  const ref = /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(value);
  if (ref) return colour(all[ref[1]!] ?? ref[2]!, all, behind);
  const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(value);
  if (!mix) throw new Error(`cannot read ${value}`);
  const [a, b, part] = [colour(mix[1]!, all, behind), colour(mix[3]!, all, behind), Number(mix[2]) / 100];
  return a.map((x, i) => x * part + b[i]! * (1 - part)) as Rgb;
}
function contrast(a: Rgb, b: Rgb): number {
  const light = (c: Rgb): number => {
    const [r, g, bl] = c.map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const tokens = sheet("tokens.css");
const PALETTE: Record<"light" | "dark", Vars> = { light: vars(tokens, "body"), dark: { ...vars(tokens, "body"), ...vars(tokens, "body.vscode-dark") } };
const black: Rgb = [0, 0, 0];

describe("text colours", () => {
  it("reach 4.5:1 on every surface they are drawn on", () => {
    for (const [theme, all] of Object.entries(PALETTE)) {
      for (const text of ["--ds-text", "--ds-text-2", "--ds-text-3", "--ds-accent-text"]) {
        for (const surface of ["--ds-bg", "--ds-surface-1", "--ds-elevated"]) {
          expect(contrast(colour(all[text]!, all, black), colour(all[surface]!, all, black)), `${theme}: ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("never use the accent of indicators, which is too pale to read, nor text faded by opacity", () => {
    for (const file of readdirSync(join(src, "theme")).filter((f) => f.endsWith(".css"))) expect(sheet(file), file).not.toMatch(/(?:^|[;{\s])color:\s*var\(--ds-accent\)/);
    const tabs = readFileSync(join(src, "components/ui/tabs.tsx"), "utf8");
    expect(tabs).toContain("text-(--ds-text-2)");
    expect(tabs).not.toMatch(/\btext-foreground\/\d/);
  });
});

describe("the sidebar on the theme's own side bar", () => {
  const css = sheet("sidebar.css");
  // [theme kind, side bar background, side bar text]: the default themes, and themes whose side bar is the other way round.
  const themes: ["light" | "dark", string, string][] = [
    ["light", "#f8f8f8", "#3b3b3b"], ["dark", "#181818", "#cccccc"], ["light", "#252526", "#e0e0e0"], ["light", "#2c2c2c", "#cccccc"], ["dark", "#f3f3f3", "#333333"],
  ];
  it("keeps titles, details and states readable whichever way the side bar goes", () => {
    for (const [kind, back, ink] of themes) {
      const body: Vars = { ...PALETTE[kind], "--vscode-sideBar-foreground": ink };
      const states = Object.fromEntries(Object.entries(vars(css, "body")).map(([name, value]) => [name, body[/var\((--[\w-]+)\)/.exec(value)![1]!]!]));
      const all: Vars = { ...body, ...states, ...vars(css, "body:is(.vscode-light, .vscode-dark) #app") };
      const surface = colour(back, all, black);
      for (const text of ["--ds-text", "--ds-text-2", "--ds-text-3", "--ds-success", "--ds-warning", "--ds-danger"]) {
        expect(contrast(colour(all[text]!, all, surface), surface), `${kind} theme, ${ink} on ${back}: ${text}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("less motion", () => {
  it("is honoured the same way when the editor asks for it as when the system does", () => {
    const css = sheet("globals.css");
    const body = (selector: string): string => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^{}]*)\\}`).exec(css)![1]!.trim();
    const system = body("*, ::before, ::after");
    expect(system).toContain("animation-duration: 0.01ms !important");
    const cls = "body.vscode-reduce-motion";
    expect(body(`${cls}, ${cls} *, ${cls} ::before, ${cls} ::after`)).toBe(system);
  });
});
