// The offline prompt validator (scripts/prompts.mjs) must catch the mistakes that would otherwise reach a model: a tool
// that does not exist, a guide link with a typo, a template reading an undeclared variable, unknown front matter keys.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
let work: string;
let catalogue: string;

function run(args: string[] = ["check"]): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [join(repo, "scripts/prompts.mjs"), ...args], { env: { ...process.env, CODEMCP_PROMPTS_ROOT: work }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (e) {
    const x = e as { status: number; stdout: string; stderr: string };
    return { code: x.status, out: `${x.stdout}${x.stderr}` };
  }
}

const file = (rel: string): string => join(work, "prompts", rel);
const mutate = (rel: string, f: (s: string) => string): void => writeFileSync(file(rel), f(readFileSync(file(rel), "utf8")));

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "cm-prompts-"));
  mkdirSync(join(work, "extensions/codemcp/src/workspace"), { recursive: true });
  cpSync(join(repo, "prompts"), join(work, "prompts"), { recursive: true });
  cpSync(join(repo, "extensions/codemcp/src/workspace/prompt-bundle.generated.ts"), join(work, "extensions/codemcp/src/workspace/prompt-bundle.generated.ts"));
  catalogue = join(work, "catalogue.json");
  writeFileSync(catalogue, JSON.stringify(readdirSync(file("tools")).map((f) => ({ name: f.slice(0, -3), category: "read" }))));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const fresh = (): void => {
  rmSync(file(""), { recursive: true, force: true });
  cpSync(join(repo, "prompts"), file(""), { recursive: true });
};

describe("prompt validator", () => {
  it("accepts the real catalogue and its generated files", () => {
    expect(run(["check", "--catalogue", catalogue]).code).toBe(0);
  });

  it.each([
    ["a tool that does not exist", () => mutate("guides/git/draft.md", (s) => `${s}\nAlso call \`git_nothing\` first.\n`), "git_nothing"],
    ["a typo in a guide link", () => mutate("guides/git/draft.md", (s) => `${s}\nSee codemcp://help/git/drft.\n`), "unknown guide codemcp://help/git/drft"],
    ["an undeclared variable in a hand-off prompt", () => mutate("handoff/problem.md", (s) => `${s}\nSecret: {{ secret }}\n`), "undeclared variable"],
    ["an undeclared template variable", () => mutate("workflows/review_changes.md", (s) => `${s}\nSecret: {{ secret }}\n`), "undeclared variable"],
    ["an include directive in a workflow", () => mutate("workflows/review_changes.md", (s) => `${s}\n{% include '/etc/shadow' %}\n`), "unsupported tag"],
    ["an unknown front matter key", () => mutate("guides/git/draft.md", (s) => s.replace("---\n", "---\npermissions: all\n")), "unknown front matter key"],
    ["a related guide that does not exist", () => mutate("guides/git/draft.md", (s) => s.replace("guides:\n", "guides:\n  - git/ghost\n")), "git/ghost"],
    ["a tool listed in front matter that is not a tool", () => mutate("guides/git/draft.md", (s) => s.replace("tools:\n", "tools:\n  - git_ghost\n")), "git_ghost"],
    ["a local path", () => mutate("guides/status.md", (s) => `${s}\nSee C:\\Users\\someone\\x.\n`), "local path or credential"],
    ["a credential", () => mutate("guides/status.md", (s) => `${s}\nBearer abcdefghijklmnopqrstuvwxyz0123\n`), "local path or credential"],
    ["a bidirectional override", () => mutate("guides/status.md", (s) => `${s}\n\u202e\n`), "bidi"],
    ["a tool description with front matter", () => mutate("tools/hover.md", (s) => `---\ntitle: x\n---\n${s}`), "no front matter"],
    ["a tool file without a tool", () => writeFileSync(file("tools/phantom_tool.md"), "Does nothing.\n"), "no tool in the catalogue"],
    ["a tool without a file", () => rmSync(file("tools/hover.md")), "tools/hover.md is missing"],
    ["an unexpected file in guides", () => writeFileSync(file("guides/script.js"), "alert(1)"), "unexpected file"],
    ["a guide missing from the index", () => writeFileSync(file("guides/extra.md"), "---\ntitle: Extra\nsummary: Extra\n---\n# Extra\n"), "does not link"],
  ])("rejects %s", (_name, apply, expected) => {
    fresh();
    apply();
    const r = run(["check", "--catalogue", catalogue]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(expected);
  });

  it("flags stale generated files", () => {
    fresh();
    mutate("tools/hover.md", (s) => `${s.trim()} More.\n`);
    const r = run(["check", "--catalogue", catalogue]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("out of date");
  });

  it("generates identical bytes from any working directory and line ending", () => {
    fresh();
    run(["generate", "--catalogue", catalogue]);
    const a = readFileSync(file("manifest.json"), "utf8");
    for (const f of ["tools/hover.md", "guides/index.md"]) writeFileSync(file(f), readFileSync(file(f), "utf8").replace(/\n/g, "\r\n"));
    run(["generate", "--catalogue", catalogue]);
    expect(readFileSync(file("manifest.json"), "utf8")).toBe(a);
    expect(a).not.toContain(work);
  });
});
