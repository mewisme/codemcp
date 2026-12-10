// Resource references resolved through the real catalog tools, stores and native memory. Nothing about a reference
// grants access: every case checks who is asking, which activation and whether the object still lives.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type MemoryHandle, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore, editOf, proposalDetail, proposalFromEdits } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);

let base: string;
let work: string;
let roots: WorkspaceRoot[];
let clock = 1_000_000;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const proposals = new ProposalStore(() => clock);
const plans = new CommitPlanStore(() => clock);
const processes = new ProcessSupervisor();
const handles = new Map<string, MemoryHandle>();
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-res-native-stage"), { componentVersion: (req(join(resolve(here, ".."), "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
const memory = (identity: string): MemoryHandle | undefined => {
  let h = handles.get(identity);
  if (!h) {
    mkdirSync(join(base, "memory"), { recursive: true });
    h = new native!.MemoryStore(join(base, "memory", `${identity.replace(/:/g, "_")}.sqlite`), identity);
    handles.set(identity, h);
  }
  return h;
};
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory, agents: () => undefined, context: new ContextCache(), proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: plans, reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug), home: undefined, edit: editOf(native) });
const env = (tool: string, caller = "alice", generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: generation, tool, category: CATALOG[tool]?.category ?? "read", args: {}, deadlineUnixMs: Date.now() + 60_000 });
const read = (uri: string, extra: Record<string, unknown> = {}, caller = "alice", generation = 1) => CATALOG["resource_read"]!.run({ uri, ...extra }, ctx(), env("resource_read", caller, generation));
const text = (r: Awaited<ReturnType<typeof read>>): string => String(r.content[0]!["text"]);

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-res-"));
  work = join(base, "work");
  mkdirSync(join(work, ".github", "skills", "release"), { recursive: true });
  writeFileSync(join(work, "a.txt"), "hello world\n");
  writeFileSync(join(work, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(work, ".github", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: Cut a release.\n---\n# Release\n1. tag\n");
  writeFileSync(join(work, ".github", "skills", "release", "big.md"), "é€𝄞 line\n".repeat(4000));
  roots = [{ name: "work", uri: uriOf(work), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => {
  for (const h of handles.values()) h.close();
  try { rmSync(base, { recursive: true, force: true }); } catch { /* the native module may still hold files */ }
});

describe("reference grammar", () => {
  it.each([
    ["http://example.com/x", "look like codemcp"],
    ["file:///etc/passwd", "look like codemcp"],
    ["codemcp://skills/../AGENTS.md", "not a plain name"],
    ["codemcp://skills/release/%2e%2e/x", "cannot contain"],
    ["codemcp://skills/release?x=1", "cannot contain"],
    ["codemcp://skills/release#frag", "cannot contain"],
    ["codemcp://skills/re\\lease", "cannot contain"],
    ["codemcp://skills//release", "not a plain name"],
    ["codemcp://skills/release/", "not a plain name"],
    ["codemcp://user@host/x", "look like codemcp"],
    ["codemcp://nothing/x", "unknown resource kind"],
    [`codemcp://skills/${"a".repeat(300)}`, "at most 256"],
  ])("refuses %s", async (uri, why) => {
    await expect(read(uri)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining(why) });
  });

  it("lists the kinds without revealing what exists", () => {
    const r = CATALOG["resource_list"]!;
    return expect(r.run({}, ctx(), env("resource_list"))).resolves.toMatchObject({ structuredContent: { kinds: expect.arrayContaining([{ kind: "skills", shape: expect.any(String) }]) } });
  });
});

describe("resolution", () => {
  it("reads skills (and their resources) through the skill tool's own checks", async () => {
    expect(text(await read("codemcp://skills/release"))).toBe("# Release\n1. tag\n");
    expect(text(await read("codemcp://skills/release/big.md", { maxBytes: 1000 })).startsWith("é€𝄞 line")).toBe(true);
    await expect(read("codemcp://skills/missing")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read("codemcp://skills/release/nothere.md")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("pages large text on character boundaries with a stable checksum and flags a changed one", async () => {
    const first = await read("codemcp://skills/release/big.md", { maxBytes: 1001 });
    const sc = first.structuredContent as { checksum: string; totalBytes: number; nextOffset: number | null };
    let got = text(first).replace(/\n\n\[more: offset=\d+ of \d+ bytes\]$/, "");
    let next = sc.nextOffset;
    let pages = 1;
    while (next !== null) {
      const r = await read("codemcp://skills/release/big.md", { offset: next, maxBytes: 1001, expectedChecksum: sc.checksum });
      expect((r.structuredContent as { checksum: string }).checksum).toBe(sc.checksum);
      expect((r.structuredContent as { stale: boolean }).stale).toBe(false);
      got += text(r).replace(/\n\n\[more: offset=\d+ of \d+ bytes\]$/, "");
      next = (r.structuredContent as { nextOffset: number | null }).nextOffset;
      pages++;
    }
    expect(got).toBe("é€𝄞 line\n".repeat(4000));
    expect(got).not.toContain("\uFFFD");
    expect(pages).toBeGreaterThan(10);
    expect(Buffer.byteLength(got)).toBe(sc.totalBytes);
    await expect(read("codemcp://skills/release/big.md", { offset: sc.totalBytes + 1 })).rejects.toMatchObject({ code: "InvalidRequest" });
    writeFileSync(join(work, ".github", "skills", "release", "big.md"), "changed\n");
    expect((await read("codemcp://skills/release/big.md", { expectedChecksum: sc.checksum })).structuredContent["stale"]).toBe(true);
  });

  it("reads memories of this workspace and nothing that does not exist", async () => {
    const saved = CATALOG["memory_save"]!.run({ text: "the staging db is on port 5433", kind: "fact", scope: "workspace" }, ctx(), env("memory_save"));
    const id = (await saved).structuredContent["id"] as string;
    expect(text(await read(`codemcp://memory/${id}`))).toContain("staging db is on port 5433");
    await expect(read("codemcp://memory/mem-nope")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://memory/${id}/extra`)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("serves stored edit proposals and commit plans only to their owner, in their activation, until they expire", async () => {
    const uri = `${uriOf(work)}/a.txt`;
    const created = await proposalFromEdits(ctx(), env("lsp_rename", "alice", 1), "test", [{ uri, edits: [{ start: 0, end: 5, newText: "HOWDY" }] }]);
    const pid = created.structuredContent["proposalId"] as string;
    const t = text(await read(`codemcp://proposals/${pid}`));
    expect(t).toContain("-hello world");
    expect(t).toContain("+HOWDY world");
    expect((await read(`codemcp://proposals/${pid}`)).structuredContent["expiresInMs"]).toBeGreaterThan(0);
    await expect(read(`codemcp://proposals/${pid}`, {}, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://proposals/${pid}`, {}, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });

    const plan = plans.create(env("git_commit_plan"), { root: 0, base: { head: "abc", branch: "main", indexDigest: "d", inProgress: null }, groups: [{ message: "feat(a): change", files: [{ path: "a.txt" }], dependsOn: [], evidence: [] }], order: [1], includeStaged: false, contents: {}, sourceTree: null });
    expect(JSON.parse(text(await read(`codemcp://plans/${plan.id}`)))).toMatchObject({ planId: plan.id, planDigest: plan.digest, order: [1] });
    await expect(read(`codemcp://plans/${plan.id}`, {}, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });

    clock += 20 * 60_000;
    await expect(read(`codemcp://proposals/${pid}`)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("expired") });
    await expect(read(`codemcp://plans/${plan.id}`)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("keeps process output private to the process's owner", async () => {
    const started = await CATALOG["process_start"]!.run({ command: `"${process.execPath}" -e "console.log('visible only to alice')"` }, ctx(), env("process_start"));
    const id = started.structuredContent["processId"] as string;
    let t = "";
    for (let i = 0; i < 100 && !t.includes("visible only"); i++) {
      t = text(await read(`codemcp://processes/${id}/output`));
      if (!t.includes("visible only")) await new Promise((r) => setTimeout(r, 50));
    }
    expect(t).toContain("visible only to alice");
    await expect(read(`codemcp://processes/${id}/output`, {}, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://processes/${id}/stdin`)).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 20_000);

  it("describes the active workspace as a manifest and refuses a kind with the wrong shape", async () => {
    const r = await read("codemcp://workspace/active");
    expect(JSON.parse(text(r))).toMatchObject({ revision: expect.stringMatching(/^[0-9a-f]{16}$/) });
    await expect(read("codemcp://workspace/other")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read("codemcp://git/status")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("describes a stored proposal for the approval prompt, with a stale badge once the file moved", async () => {
    const uri = `${uriOf(work)}/a.txt`;
    writeFileSync(join(work, "a.txt"), "hello world\n");
    const created = await proposalFromEdits(ctx(), env("lsp_rename", "alice", 1), "test", [{ uri, edits: [{ start: 0, end: 5, newText: "HOWDY" }] }]);
    const id = created.structuredContent["proposalId"] as string;
    const fresh = await proposalDetail(ctx(), id);
    expect(fresh.stale).toBe(false);
    expect(fresh.text).toContain("+HOWDY world");
    writeFileSync(join(work, "a.txt"), "changed meanwhile\n");
    const moved = await proposalDetail(ctx(), id);
    expect(moved).toMatchObject({ stale: true });
    expect(moved.text).toContain("STALE: a.txt");
    expect((await proposalDetail(ctx(), "prop-gone")).stale).toBe(true);
  });
});
