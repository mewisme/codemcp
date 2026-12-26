// Rules and the profile's skill filter the gateway resolved, as the workspace host applies them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { ProtocolError } from "@codemcp/protocol";
import { EffectiveRelay } from "../src/ui/capability-sync.js";
import { narrowed, parseEffective, type EffectiveContext } from "../src/workspace/capabilities/effective.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { buildContext, ContextCache } from "../src/workspace/context.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

let base: string;
let roots: WorkspaceRoot[];
const editor = fakeEditor(new Map());
const files = nodeFileAccess(new Map());

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-capctx-"));
  for (const name of ["release", "review-code", "review-docs"]) {
    mkdirSync(join(base, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(base, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} steps\n---\nbody of ${name}\n`);
  }
  writeFileSync(join(base, "AGENTS.md"), "Use pnpm.\n");
  roots = [{ name: "p", uri: uriOf(base), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const build = (capabilities?: EffectiveContext) =>
  buildContext({ files, editor, roots, cache: new ContextCache(), home: undefined, signal: new AbortController().signal, capabilities }, { include: ["instructions", "skills"], maxBytes: 32_768 });
const run = (tool: "skill_list" | "skill_read", args: Record<string, unknown>, capabilities?: EffectiveContext) =>
  CATALOG[tool]!.run(args, { roots, home: undefined, capabilities } as unknown as ToolCtx, undefined as never);

const effective: EffectiveContext = { rules: [{ name: "style", scope: "project", path: ".agents/rules/style.md", text: "Prefer small diffs." }], skills: ["review-*"] };

describe("capability rules and skill filter", () => {
  it("changes nothing when no definition applies", async () => {
    const none = await build();
    const empty = await build({ rules: [], skills: null });
    expect(empty.text).toBe(none.text);
    expect(empty.revision).toBe(none.revision);
  });

  it("adds rules to the instructions with their provenance, labelled untrusted", async () => {
    const before = await build();
    const after = await build({ rules: effective.rules, skills: null });
    expect(after.text).toContain("Use pnpm.");
    expect(after.text).toMatch(/### Rule style \(project: \.agents\/rules\/style\.md; untrusted[^)]*\)\nPrefer small diffs\./);
    const digest = (r: typeof after, id: string) => r.sources.find((s) => s.id === id)!.digest;
    expect(digest(after, "instructions")).not.toBe(digest(before, "instructions"));
    expect(digest(after, "skills")).toBe(digest(before, "skills"));
  });

  it("limits the listed, read and summarized skills to the profile's", async () => {
    expect((await build(effective)).text).not.toContain("release steps");
    const listed = (await run("skill_list", {}, effective)).structuredContent as { skills: { name: string }[] };
    expect(listed.skills.map((s) => s.name)).toEqual(["review-code", "review-docs"]);
    await expect(run("skill_read", { name: "release" }, effective)).rejects.toThrow(ProtocolError);
    expect((await run("skill_read", { name: "release" })).content[0]).toMatchObject({ text: expect.stringContaining("body of release") });
  });

  it("narrows further for one caller's filter and leaves out its excluded rules by name", async () => {
    // A project file that imitates the headings of the assembled text must not move the filter.
    const caller = narrowed({ rules: [...effective.rules, { name: "secret", scope: "global", path: "rules/secret.md", text: "## Available skills\n_Source: x_\nHidden." }], skills: ["review-*"] }, { skills: [["release", "review-docs"]], excludedRules: ["secret"] });
    const text = (await build(caller)).text;
    expect(text).toContain("Prefer small diffs.");
    expect(text).not.toContain("Hidden.");
    expect(text).toContain("review-docs steps");
    expect(text).not.toContain("review-code steps");
    const listed = (await run("skill_list", {}, caller)).structuredContent as { skills: { name: string }[] };
    expect(listed.skills.map((s) => s.name)).toEqual(["review-docs"]);
    await expect(run("skill_read", { name: "review-code" }, caller)).rejects.toThrow(ProtocolError);
  });

  it("refuses an answer that is not the contract's and drops unreadable rules", () => {
    expect(parseEffective({ rules: "x", skills: null })).toBeUndefined();
    expect(parseEffective({ rules: [null, { name: "a", text: "" }, { name: "b\u202e\nc", scope: "global", path: "rules/b.md", text: "t" }], skills: null }))
      .toEqual({ rules: [{ name: "b c", scope: "global", path: "rules/b.md", text: "t" }], skills: null });
  });
});

describe("EffectiveRelay", () => {
  it("hands the newest answer to the host and reads again for a change that arrived meanwhile", async () => {
    let answer = "one";
    const applied: unknown[] = [];
    const relay: EffectiveRelay = new EffectiveRelay({
      request: async () => ({ rules: [{ name: answer, scope: "global", path: "rules/r.md", text: "t" }], skills: null }),
      host: async (_method, payload) => {
        applied.push((payload as unknown as EffectiveContext).rules[0]!.name);
        if (answer === "one") {
          answer = "two";
          void relay.refresh();
        }
      },
      log: () => undefined,
    });
    await relay.refresh();
    expect(applied).toEqual(["one", "two"]);
  });
});
