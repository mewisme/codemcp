// Static guards for the React Webview: nothing Base UI, nothing fetched at run time, and every registry the project adopted is
// really used by a Control Center route (the provenance table cannot rot into a list of unused files).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const rel = (f: string): string => relative(src, f).replace(/\\/g, "/");
const code = (f: string): boolean => /\.(tsx?|css)$/.test(f);
const webviewFiles = walk(src).filter((f) => code(f) && /^(components|lib|hooks|webview|theme)\//.test(rel(f)));
const read = (f: string): string => readFileSync(f, "utf8");

const VENDOR_REGISTRY: Record<string, string> = { dashboardcn: "@dashboardcn", reui: "@reui", localmode: "@localmode", evilcharts: "@evilcharts", diceui: "@diceui" };

describe("webview sources", () => {
  it("never import Base UI (a comment may name it) or the Next.js nuqs adapter", () => {
    const pkg = read(join(root, "package.json"));
    expect(pkg).not.toMatch(/@base-ui/);
    for (const f of walk(src).filter(code).filter((x) => !rel(x).startsWith("webview-legacy/"))) {
      const text = read(f);
      expect({ file: rel(f), base: /(?:from\s+|import\s*\(\s*|require\(\s*|import\s+)["']@base-ui\//.test(text) }).toEqual({ file: rel(f), base: false });
      expect({ file: rel(f), next: /nuqs\/adapters\/next|from ["']next\//.test(text) }).toEqual({ file: rel(f), next: false });
    }
  });

  it("carry no http(s) URL outside comments and the SVG namespace", () => {
    const offenders: string[] = [];
    for (const f of webviewFiles) {
      read(f).split(/\r?\n/).forEach((line, i) => {
        if (!/https?:\/\//.test(line)) return;
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || line.includes("www.w3.org")) return;
        offenders.push(`${rel(f)}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("do not inject HTML or evaluate strings", () => {
    const offenders = webviewFiles.filter((f) => /dangerouslySetInnerHTML|\.innerHTML\s*=|\beval\(|new Function\(/.test(read(f))).map(rel);
    expect(offenders).toEqual([]);
  });
});

describe("registry adoption", () => {
  const table = read(join(src, "components/registry/PROVENANCE.md")).split(/\r?\n/).filter((l) => /^\| (dashboardcn|reui|localmode|evilcharts|diceui) \|/.test(l)).map((l) => {
    const c = l.split("|").map((x) => x.trim());
    return { vendor: c[1] as string, item: c[2] as string, file: c[3] as string };
  });
  const importers = (module: string): string[] => webviewFiles.filter((f) => read(f).includes(`"${module}"`)).map(rel);

  it("lists only files that exist", () => {
    const existing = new Set(walk(join(src, "components/registry")).map((f) => relative(join(src, "components/registry"), f).replace(/\\/g, "/")));
    expect(table.filter((r) => !existing.has(r.file)).map((r) => r.file)).toEqual([]);
  });

  for (const [vendor, registry] of Object.entries(VENDOR_REGISTRY)) {
    it(`${registry} has a vendored component that a route uses`, () => {
      const rows = table.filter((r) => r.vendor === vendor);
      expect(rows.length).toBeGreaterThan(0);
      const used = rows.filter((r) => {
        const module = `@/components/registry/${r.file.replace(/\.tsx?$/, "")}`;
        // Used by a route directly, or through another vendored file of the same registry that a route imports.
        return importers(module).some((f) => f.startsWith("webview/") || f.startsWith("components/app/"));
      });
      expect(used.map((r) => r.file).length).toBeGreaterThan(0);
    });
  }

  it("Morphicons is a real dependency used by a component a route renders", () => {
    expect(read(join(root, "package.json"))).toMatch(/"morphicons":/);
    const users = importers("morphicons/react");
    expect(users.length).toBeGreaterThan(0);
    const names = users.map((u) => u.replace(/\.tsx?$/, "").split("/").pop() ?? "");
    const rendered = webviewFiles.filter((f) => rel(f).startsWith("webview/")).some((f) => names.some((n) => read(f).includes(`/${n}"`)));
    expect(rendered).toBe(true);
  });
});
