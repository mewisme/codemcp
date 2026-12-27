// Project context, skills and Git references of a multi-root workspace: each project keeps its own room and name.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import type { EffectiveContext } from "../src/workspace/capabilities/effective.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { buildContext, ContextCache } from "../src/workspace/context.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { resourceRead, type RunTool } from "../src/workspace/resources.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

let base: string;
let roots: WorkspaceRoot[];
let dirs: string[];
const editor = fakeEditor(new Map());
const files = nodeFileAccess(new Map());
const IDS = [`r1:${"a".repeat(32)}`, `r1:${"b".repeat(32)}`];
const env = { roots: { topology: "t1:x", ids: IDS, names: ["app", "api"] } } as unknown as ExecutionEnvelope;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-mrctx-"));
  dirs = ["app", "api"].map((name) => join(base, name));
  for (const [i, dir] of dirs.entries()) {
    mkdirSync(join(dir, ".agents", "skills", "deploy"), { recursive: true });
    writeFileSync(join(dir, ".agents", "skills", "deploy", "SKILL.md"), `---\nname: deploy\ndescription: deploy ${i === 0 ? "app" : "api"}\n---\nbody\n`);
  }
  // The first folder's instructions alone are far larger than the whole source budget.
  writeFileSync(join(dirs[0]!, "AGENTS.md"), "app rule line\n".repeat(4000));
  writeFileSync(join(dirs[1]!, "AGENTS.md"), "API RULE: use cargo.\n");
  roots = dirs.map((dir, index) => ({ name: index === 0 ? "app" : "api", uri: uriOf(dir), scheme: "file", authority: "", index }));
});
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const build = (root?: number, capabilities?: EffectiveContext) =>
  buildContext({ files, editor, roots, cache: new ContextCache(), home: undefined, signal: new AbortController().signal, capabilities }, { include: ["instructions", "skills"], maxBytes: 32_768, root });

describe("multi-root project context", () => {
  it("gives a later folder its share of the budget and names the folder of every section", async () => {
    const r = await build();
    expect(r.text).toContain("### [0: app] AGENTS.md");
    expect(r.text).toContain("### [1: api] AGENTS.md\nAPI RULE: use cargo.");
    expect(r.text).toContain("- [1: api] deploy: deploy api");
    expect(r.sources.find((s) => s.id === "instructions")).toMatchObject({ truncated: true });
    expect(r.totalBytes).toBeLessThanOrEqual(32_768);
  });

  it("restricts to one folder, including the rules read from it", async () => {
    const rules = dirs.map((folder, i) => ({ name: `style${i}`, scope: "project", path: ".agents/rules/style.md", text: `rule of folder ${i}`, folder }));
    const r = await build(1, { rules, skills: null });
    expect(r.text).toContain("API RULE");
    expect(r.text).toContain("rule of folder 1");
    expect(r.text).not.toContain("app rule line");
    expect(r.text).not.toContain("rule of folder 0");
    expect(r.text).not.toContain("deploy app");
  });
});

describe("skills of the same name through the tools", () => {
  const run = (tool: "skill_list" | "skill_read", args: Record<string, unknown>) => CATALOG[tool]!.run(args, { roots, home: undefined } as unknown as ToolCtx, env);

  it("lists each with its folder and reads only the one asked for", async () => {
    const listed = (await run("skill_list", {})).structuredContent as { skills: unknown[] };
    expect(listed.skills).toMatchObject([{ name: "deploy", root: 0, rootId: IDS[0], rootName: "app" }, { name: "deploy", root: 1, rootId: IDS[1], rootName: "api" }]);
    await expect(run("skill_read", { name: "deploy" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("api (root 1)") });
    expect((await run("skill_read", { name: "deploy", root: 1 })).structuredContent).toMatchObject({ root: 1 });
    await expect(run("skill_read", { name: "deploy", root: 2 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("Git references of a named folder", () => {
  it("reads the folder with that rootId, root 0 when unqualified, and refuses an unknown one", async () => {
    const asked: unknown[] = [];
    const run: RunTool = (tool, args) => {
      asked.push([tool, args["root"]]);
      return Promise.resolve({ content: [{ type: "text", text: "x" }], structuredContent: {} });
    };
    const read = (uri: string) => resourceRead({ uri }, { roots } as unknown as ToolCtx, env, run);
    await read("codemcp://git/diff");
    await read(`codemcp://git/roots/${IDS[1]}/diff`);
    await read(`codemcp://git/roots/${IDS[1]}/status`);
    await read(`codemcp://git/roots/${IDS[1]}/commits/abcdef1`);
    expect(asked).toEqual([["git_diff", 0], ["git_diff", 1], ["git_status", 1], ["git_show", 1]]);
    await expect(read(`codemcp://git/roots/r1:${"c".repeat(32)}/diff`)).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });
});
