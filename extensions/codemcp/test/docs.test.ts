// The documentation against the repository: links and anchors resolve, files named in backticks exist, every page is in its index,
// the English and Vietnamese pages have the same structure, and lists copied from the code name what the code has.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PERSONAL_DIRS, PROJECT_DIRS } from "../src/workspace/skills.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (path: string): string => readFileSync(join(repo, path), "utf8").replace(/\r\n/g, "\n");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter((f) => f !== "" && existsSync(join(repo, f)));
const pages = files.filter((f) => f.endsWith(".md") && (f.startsWith("docs/") || ["README.md", "CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md", "AGENTS.md", "extensions/codemcp/README.md"].includes(f)));
const vi = (page: string): string => (page === "docs/README.md" ? "docs/vi/index.md" : page.startsWith("docs/") ? page.replace(/^docs\//, "docs/vi/") : `docs/vi/${page}`);

/** The page without its fenced code blocks, line numbers kept. */
const prose = (text: string): string => text.replace(/^[ \t]*```.*?^[ \t]*```/gms, (m) => m.replace(/[^\n]/g, ""));
const headings = (text: string): string[] => [...prose(text).matchAll(/^#{1,6} (.*)$/gm)].map((m) => m[1] as string);

function anchors(page: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>([...read(page).matchAll(/(?:id|name)="([^"]+)"/g)].map((m) => m[1] as string));
  for (const h of headings(read(page))) {
    const slug = h.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return out;
}

const braces = (s: string): string[] => {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(s);
  return m === null ? [s] : (m[1] as string).split(",").flatMap((o) => braces(s.slice(0, m.index) + o + s.slice(m.index + m[0].length)));
};

describe("documentation", () => {
  it("links only to files and headings that exist", () => {
    const cache = new Map<string, Set<string>>();
    const bad: string[] = [];
    for (const page of pages) {
      const text = prose(read(page));
      const links = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1] as string);
      for (const link of links.filter((l) => !/^[a-z]+:/.test(l))) {
        const [path = "", anchor] = link.split("#", 2);
        const target = path === "" ? page : posix.normalize(posix.join(posix.dirname(page), decodeURI(path)));
        if (!existsSync(join(repo, target))) bad.push(`${page}: ${link}`);
        else if (anchor !== undefined && target.endsWith(".md")) {
          if (!cache.has(target)) cache.set(target, anchors(target));
          if (!(cache.get(target) as Set<string>).has(decodeURI(anchor))) bad.push(`${page}: ${link}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("names only files of the repository in backticks", () => {
    // MCP methods, build output, an example file of the reader's own, and files of the upstream shell project.
    const allowed = /^(prompts\/(list|get|review\.md)|dist-vsix(\/.*)?)$/;
    const upstream = /^(crates\/(shell|builtins|vfs|xfs|iso|diff|vendor\/\*)|approval\.rs)$/;
    const known = new Set<string>();
    for (const f of files) for (let p = f; p !== "."; p = posix.dirname(p)) known.add(`/${p}`);
    const all = [...known];
    const tops = new Set(files.map((f) => f.split("/")[0]));
    const exists = (path: string): boolean => {
      if (!path.includes("*")) return known.has(`/${path}`) || all.some((x) => x.endsWith(`/${path}`));
      const re = new RegExp(`/${path.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*")}$`);
      return all.some((x) => re.test(x));
    };
    const bad: string[] = [];
    for (const page of pages) {
      for (const m of prose(read(page)).matchAll(/`([\w.{},*/-]+)`/g)) {
        for (const raw of braces(m[1] as string)) {
          const path = raw.replace(/\/$/, "");
          const inRepo = path.includes("/") && (tops.has(path.split("/")[0] as string) || path.startsWith("tests/"));
          if (/^[./]/.test(path) || (!inRepo && !/\w\.(rs|tsx?|mjs)$/.test(path)) || allowed.test(path)) continue;
          if (page.endsWith("development/shell-engine.md") && upstream.test(path)) continue;
          if (!exists(path)) bad.push(`${page}: ${path}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("lists every page in its index", () => {
    for (const [index, dir] of [["docs/README.md", "docs/"], ["docs/vi/index.md", "docs/vi/"]] as const) {
      const linked = new Set([...read(index).matchAll(/\]\(([^)#\s]+)/g)].map((m) => posix.normalize(posix.join(dir, m[1] as string))));
      const own = pages.filter((p) => p.startsWith(dir) && p !== index && (dir !== "docs/" || !p.startsWith("docs/vi/")));
      expect(own.filter((p) => !linked.has(p)), index).toEqual([]);
    }
  });

  it("gives an English page and its translation the same sections, tables and code blocks", () => {
    // Notes for contributors that exist in English only.
    const englishOnly = ["docs/development/vietnamese-glossary.md", "docs/development/webview-components.md", "CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md", "AGENTS.md"];
    const shape = (page: string): Record<string, number> => ({
      headings: headings(read(page)).length,
      tables: [...prose(read(page)).matchAll(/^\|[ :|]*-[ :|-]*\|[ \t]*$/gm)].length,
      blocks: [...read(page).matchAll(/^[ \t]*```/gm)].length / 2,
    });
    const en = pages.filter((p) => !p.startsWith("docs/vi/") && !englishOnly.includes(p));
    for (const page of en) expect({ page, ...shape(vi(page)) }, page).toEqual({ page, ...shape(page) });
  });

  it("keeps the inventory of upstream sources identical in both languages", () => {
    const block = (page: string): string | undefined => /```yaml\n(.*?)```/s.exec(read(page))?.[1];
    expect(block("docs/development/upstream-sources.md")).toBeDefined();
    expect(block("docs/vi/development/upstream-sources.md")).toBe(block("docs/development/upstream-sources.md"));
  });

  it("documents every setting, error code and skill directory in both languages", () => {
    const manifest = JSON.parse(read("extensions/codemcp/package.json")) as { contributes: { configuration: { properties: Record<string, unknown> }[] } };
    const settings = manifest.contributes.configuration.flatMap((c) => Object.keys(c.properties));
    const codes = [...(/pub enum ErrorCode \{(.*?)^\}/ms.exec(read("crates/protocol/src/lib.rs"))?.[1] ?? "").matchAll(/^ {4}([A-Z]\w+),$/gm)].map((m) => m[1] as string);
    expect(settings.length).toBeGreaterThan(30);
    expect(codes.length).toBeGreaterThan(10);
    const wanted: [string, string[]][] = [
      ["docs/reference/configuration.md", settings],
      ["docs/concepts/architecture.md", codes],
      ["docs/guides/memory-and-skills.md", [...PROJECT_DIRS, ...PERSONAL_DIRS.map((d) => `~/${d}`), "~/.cm/skills"]],
    ];
    for (const [page, names] of wanted) for (const p of [page, vi(page)]) expect(names.filter((n) => !read(p).includes(`\`${n}\``)), p).toEqual([]);
    expect([...PROJECT_DIRS, ...PERSONAL_DIRS.map((d) => `~/${d}`), "~/.cm/skills"].filter((d) => !read("prompts/guides/context/skills.md").includes(`\`${d}\``))).toEqual([]);
  });

  it("uses only tools of the catalogue in the examples of definition files", () => {
    const tools = new Set(files.filter((f) => f.startsWith("prompts/tools/")).map((f) => posix.basename(f, ".md")));
    for (const page of ["docs/reference/capability-config.md", "docs/vi/reference/capability-config.md"]) {
      const named: string[] = [];
      for (const kind of ["tool", "workflow", "profile"]) {
        const body = new RegExp(`<!-- example: ${kind} -->\\n\`\`\`json\\n(.*?)\`\`\``, "s").exec(read(page))?.[1];
        const example = JSON.parse(body ?? "{}") as { tool?: string; steps?: { tool: string }[]; include?: string[] };
        const found = [example.tool ?? [], (example.steps ?? []).map((s) => s.tool), example.include ?? []].flat();
        expect(found.length, `${page}: ${kind}`).toBeGreaterThan(0);
        named.push(...found);
      }
      expect(named.filter((n) => !n.includes("__") && !tools.has(n)), page).toEqual([]);
    }
  });

  it("states the limits of the catalogue in the guides", () => {
    const patch = /pub const PATCH: usize = (\d+);/.exec(read("crates/gateway/src/governance.rs"))?.[1];
    expect(patch).toBeDefined();
    expect(read("prompts/guides/experiments/overview.md")).toContain(`at most ${patch} characters`);
    const ended = /const MAX_ENDED: usize = (\d+);/.exec(read("crates/gateway/src/subagent/service.rs"))?.[1];
    expect(read("prompts/guides/subagent/overview.md")).toContain(`at most ${ended} ended ones`);
  });
});
