import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ICONS } from "../src/components/app/icons.gen.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundled = new Set([...readFileSync(join(root, "src", "components", "app", "icons.gen.ts"), "utf8").matchAll(/^ {2}"([a-z0-9-]+)":/gm)].map((m) => m[1]!));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx?$/.test(e.name) && e.name !== "icons.gen.ts" ? [join(dir, e.name)] : []);
}

describe("webview icons", () => {
  it("has a bundled Lucide shape for every icon name written in the sources", () => {
    const names = new Set<string>();
    for (const file of sources(join(root, "src"))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:\bicon\s*[:=]\s*\{?\s*|<Icon\s+name=\{?)"([a-z][a-z0-9-]*)(?:~spin)?"/g)) names.add(m[1]!);
      // Names chosen through a lookup table (`const KIND_ICON ... = { call: "tools" }`).
      for (const table of text.matchAll(/const [A-Z_]*ICON[^=\n]*= \{([^}]*)\}/g)) for (const v of table[1]!.matchAll(/: "([a-z][a-z0-9-]*)"/g)) names.add(v[1]!);
    }
    expect(bundled.size).toBeGreaterThan(0);
    expect([...names].filter((n) => !bundled.has(n)).sort()).toEqual([]);
  });

  it("keeps every shape's own measures: one without attributes draws nothing", () => {
    expect(Object.entries(ICONS).filter(([, shapes]) => shapes.some(([, attributes]) => Object.keys(attributes).length === 0)).map(([name]) => name)).toEqual([]);
    expect(ICONS["watch"]).toContainEqual(["line", expect.objectContaining({ x1: expect.any(String), y2: expect.any(String) })]);
  });

  it("matches what the generator writes from lucide-static", () => {
    expect(() => execFileSync(process.execPath, [join(root, "..", "..", "scripts", "gen-icons.mjs"), "--check"])).not.toThrow();
  });
});
