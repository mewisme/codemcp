// Help guides: the TypeScript renderer against the shared golden cases, the embedded bundle against the manifest that the
// gateway also checks, and `resource_read` over `codemcp://help/...` (static guides, the rendered status page, URI hygiene).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { helpDigest, helpGuide, helpGuides, statusVars, type HostStatus } from "../src/workspace/help.js";
import { PromptRenderError, renderTemplate, type RenderVars } from "../src/workspace/prompt-render.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { fakeEditor } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const manifest = JSON.parse(readFileSync(resolve(repo, "prompts/manifest.json"), "utf8")) as { digest: string; guides: { id: string; revision: string; title: string; summary: string; template: boolean }[] };

interface Case { name: string; template: string; vars: Record<string, unknown>; output?: string; error?: string }

describe("renderer", () => {
  const cases = JSON.parse(readFileSync(resolve(repo, "crates/prompts/tests/render-cases.json"), "utf8")) as Case[];
  it.each(cases)("$name", (c) => {
    const vars = c.vars as RenderVars;
    if (c.error !== undefined) {
      expect(() => renderTemplate(c.template, vars)).toThrowError(PromptRenderError);
      try {
        renderTemplate(c.template, vars);
      } catch (e) {
        expect((e as PromptRenderError).kind).toBe(c.error);
      }
    } else expect(renderTemplate(c.template, vars)).toBe(c.output);
  });

  it("rejects oversized templates, outputs and loops", () => {
    expect(() => renderTemplate("x".repeat(40_000), {})).toThrowError(/TooLarge/);
    expect(() => renderTemplate("{% for i in l %}{{ i }}{% endfor %}", { l: Array.from({ length: 600 }, () => "y") })).toThrowError(/TooLarge/);
    expect(() => renderTemplate("{% for i in l %}{{ i }}{% endfor %}", { l: Array.from({ length: 100 }, () => "y".repeat(1000)) })).toThrowError(/TooLarge/);
  });
});

describe("embedded bundle", () => {
  it("is the compiled-in catalogue: same digest, revisions and metadata as prompts/manifest.json", () => {
    expect(helpDigest()).toBe(manifest.digest);
    expect(helpGuides().map((g) => [g.id, g.revision, g.title, g.summary, g.template])).toEqual(manifest.guides.map((g) => [g.id, g.revision, g.title, g.summary, g.template]));
  });

  it("revisions are the sha256 of the source files", () => {
    for (const g of helpGuides()) {
      const source = readFileSync(resolve(repo, "prompts/guides", `${g.id}.md`), "utf8").replace(/\r\n/g, "\n");
      expect(createHash("sha256").update(source).digest("hex"), g.id).toBe(g.revision);
    }
  });
});

const roots: WorkspaceRoot[] = [];
const editor = fakeEditor(new Map());
const host = (over: Partial<HostStatus> = {}): HostStatus => ({
  trusted: true,
  remoteName: null,
  rows: [
    { id: "host.trust", domain: "capabilities", label: "Workspace trust", source: "editor", state: "available" },
    { id: "host.native", domain: "capabilities", label: "Native module", source: "native-module", state: "available" },
    { id: "host.ast", domain: "capabilities", label: "Syntax-aware search, outline and rewrite", source: "native-module", state: "unavailable", reason: "the native module is older than the extension and lacks it" },
    { id: "host.artifacts", domain: "capabilities", label: "Stored output of long runs", source: "workspace-host", state: "available" },
  ],
  ...over,
});
const ctx = (h: HostStatus | undefined, runtimes?: { runtime: string; state: string; version?: string; reason?: string }[]): ToolCtx => ({
  files: nodeFileAccess(new Map()), editor, roots, signal: new AbortController().signal, memory: () => undefined, agents: () => undefined, context: new ContextCache(), proposals: new ProposalStore(() => 0), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(() => 0), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), home: undefined,
  ...(h === undefined ? {} : { hostStatus: () => h }),
  ...(runtimes === undefined ? {} : { eval: { runtimes: () => Promise.resolve(runtimes) } as unknown as NonNullable<ToolCtx["eval"]> }),
});
const env = (tool: string): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]?.category ?? "read", args: {}, deadlineUnixMs: Date.now() + 60_000, protocolVersion: PROTOCOL_VERSION } as ExecutionEnvelope);
const read = (uri: string, c: ToolCtx = ctx(host()), extra: Record<string, unknown> = {}) => CATALOG["resource_read"]!.run({ uri, ...extra }, c, env("resource_read"));
const text = (r: Awaited<ReturnType<typeof read>>): string => String(r.content[0]!["text"]);

describe("resource_read of help guides", () => {
  it("serves every verbatim guide byte for byte with a checksum and markdown type", async () => {
    for (const g of helpGuides().filter((x) => !x.template)) {
      const r = await read(g.uri, ctx(host()), { maxBytes: 262_144 });
      expect(text(r), g.id).toBe(g.body);
      const s = r.structuredContent;
      expect(s["mimeType"]).toBe("text/markdown");
      expect(s["source"]).toBe("help");
      expect(s["checksum"]).toBe(`sha256:${createHash("sha256").update(g.body).digest("hex")}`);
      expect(s["nextOffset"]).toBeNull();
    }
  });

  it("pages a long guide in UTF-8 safe slices that concatenate to the whole body", async () => {
    const g = helpGuides().filter((x) => !x.template).sort((a, b) => b.body.length - a.body.length)[0]!;
    let out = "";
    let offset = 0;
    for (let i = 0; i < 200; i++) {
      const r = await read(g.uri, ctx(host()), { offset, maxBytes: 1500 });
      out += text(r).replace(/\n\n\[more: offset=\d+ of \d+ bytes\]$/, "");
      const next = r.structuredContent["nextOffset"];
      if (next === null) break;
      offset = next as number;
    }
    expect(out).toBe(g.body);
  });

  it("refuses unknown, traversing, encoded and oversized references", async () => {
    for (const uri of ["codemcp://help/nope", "codemcp://help/git/nope", "codemcp://help/../skills/x", "codemcp://help/git%2Fdraft", "codemcp://help/git/draft?x=1", "codemcp://help/", "codemcp://help/" + "a".repeat(300), "codemcp://help/git\\draft", "codemcp://help//draft"]) {
      await expect(read(uri), uri).rejects.toMatchObject({ code: "InvalidRequest" });
    }
  });

  it("renders the status page from the host's own facts only", async () => {
    const r = await read("codemcp://help/status", ctx(host(), [{ runtime: "python", state: "ready", version: "3.12.1" }, { runtime: "bun", state: "unavailable", reason: "not downloaded yet" }]));
    const t = text(r);
    expect(t).toContain("Workspace trust: trusted");
    expect(t).toContain("Python runtime for `execute` (`py`): ready (3.12.1)");
    expect(t).toContain("Bun runtime for `execute` (`js`, `ts`): unavailable (not downloaded yet). `execute` with `js` or `ts` fails with `UnsupportedCapability`");
    expect(t).toContain("Syntax-aware search, outline and rewrite: unavailable (the native module is older than the extension and lacks it)");
    expect(t).toContain("## Not fully available");
    expect(t).not.toMatch(/\{\{|\{%/);
    const untrusted = text(await read("codemcp://help/status", ctx(host({ trusted: false, remoteName: "wsl" }), [])));
    expect(untrusted).toContain("NOT trusted");
    expect(untrusted).toContain("remote workspace (wsl)");
    expect(untrusted).toContain("Python runtime for `execute` (`py`): unknown");
  });

  it("the status page is a fact report, not a grant: it never lists permissions", () => {
    const g = helpGuide("status")!;
    expect(g.template).toBe(true);
    expect(g.body).toContain("grants nothing");
    const v = statusVars(host(), []);
    expect(Object.keys(v).sort()).toEqual(["artifacts", "bun", "bunReady", "features", "location", "nativeLoaded", "problems", "python", "pythonReady", "trusted"]);
  });

  it("the status page cannot be rendered by a host that has no status", async () => {
    await expect(read("codemcp://help/status", ctx(undefined))).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });

  it("resource_list advertises the help shape and every guide", () => {
    const r = CATALOG["resource_list"]!.run({}, ctx(host()), env("resource_list")) as unknown as { structuredContent: { kinds: { kind: string }[]; guides: { id: string }[] } };
    return Promise.resolve(r).then((x) => {
      expect(x.structuredContent.kinds.map((k) => k.kind)).toContain("help");
      expect(x.structuredContent.guides.map((g) => g.id)).toEqual(helpGuides().map((g) => g.id));
    });
  });
});
