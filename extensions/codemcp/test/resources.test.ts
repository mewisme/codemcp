// Resource references resolved through the real catalog tools, stores and native memory. Nothing about a reference
// grants access: every case checks who is asking, which activation and whether the object still lives.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync } from "node:child_process";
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
import { resourceHandlers } from "../src/workspace/resources.js";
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
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory, context: new ContextCache(), proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: plans, reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug), home: undefined, edit: editOf(native) });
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
      expect((r.structuredContent as { complete: boolean }).complete).toBe(next === null || (r.structuredContent as { nextOffset: number | null }).nextOffset === null);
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
    // a changed revision is an error with no page bytes at all, never a stale page
    const stale = read("codemcp://skills/release/big.md", { expectedChecksum: sc.checksum, offset: 5 });
    await expect(stale).rejects.toMatchObject({ code: "Conflict", message: expect.not.stringContaining("changed\n") });
  });

  it("reads memories of this workspace and nothing that does not exist", async () => {
    const saved = CATALOG["memory_save"]!.run({ text: "the staging db is on port 5433", kind: "fact", scope: "workspace" }, ctx(), env("memory_save"));
    const id = (await saved).structuredContent["id"] as string;
    expect(text(await read(`codemcp://memory/${id}`))).toContain("staging db is on port 5433");
    // the store belongs to the workspace, whoever wrote the entry, and the list says so
    expect(text(await read(`codemcp://memory/${id}`, {}, "mallory"))).toContain("staging db is on port 5433");
    expect(resourceHandlers().find((r) => r.id === "memory.item")?.privacy).toBe("workspace");
    await expect(read("codemcp://memory/mem-nope")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://memory/${id}/extra`)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("serves stored edit proposals and commit plans only to their owner, in their activation, until they expire", async () => {
    const uri = `${uriOf(work)}/a.txt`;
    const created = await proposalFromEdits(ctx(), env("lsp_rename", "alice", 1), "test", [{ uri, edits: [{ start: 0, end: 5, newText: "HOWDY" }], baseText: "hello world\n" }]);
    const pid = created.structuredContent["proposalId"] as string;
    const t = text(await read(`codemcp://proposals/${pid}`));
    expect(t).toContain("-hello world");
    expect(t).toContain("+HOWDY world");
    expect((await read(`codemcp://proposals/${pid}`)).structuredContent["expiresInMs"]).toBeGreaterThan(0);
    await expect(read(`codemcp://proposals/${pid}`, {}, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://proposals/${pid}`, {}, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });

    const plan = plans.create(env("git_commit_plan"), { rootUri: "file:///ws", checkout: "/ws/.git", base: { head: "abc", branch: "main", indexDigest: "d", inProgress: null }, groups: [{ message: "feat(a): change", files: [{ path: "a.txt" }], dependsOn: [], evidence: [] }], order: [1], includeStaged: false, contents: {}, targets: [], parts: [], sourceTree: null });
    expect(JSON.parse(text(await read(`codemcp://git/plans/${plan.id}`)))).toMatchObject({ planId: plan.id, planDigest: plan.digest, order: [1] });
    await expect(read(`codemcp://git/plans/${plan.id}`, {}, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    // The old alias is gone: `codemcp://plans/...` now belongs to work plans, which this context has no store for.
    await expect(read(`codemcp://plans/${plan.id}`)).rejects.toMatchObject({ code: "UnsupportedCapability" });

    clock += 20 * 60_000;
    await expect(read(`codemcp://proposals/${pid}`)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("expired") });
    await expect(read(`codemcp://git/plans/${plan.id}`)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("keeps the edit proposals of a caller and of its subagent runs apart: neither reads or applies the other's", async () => {
    const file = join(work, "run.txt");
    const uri = `${uriOf(work)}/run.txt`;
    writeFileSync(file, "hello\n");
    const as = (tool: string, agentId?: string): ExecutionEnvelope => ({ ...env(tool), ...(agentId === undefined ? {} : { agentId, attemptGeneration: 1 }) });
    const propose = async (agentId?: string): Promise<string> => (await proposalFromEdits(ctx(), as("lsp_rename", agentId), "test", [{ uri, edits: [{ start: 0, end: 5, newText: "HOWDY" }], baseText: "hello\n" }])).structuredContent["proposalId"] as string;
    const show = (id: string, agentId?: string) => CATALOG["resource_read"]!.run({ uri: `codemcp://proposals/${id}` }, ctx(), as("resource_read", agentId));
    const apply = (id: string, agentId?: string) => CATALOG["edit_apply"]!.run({ proposalId: id }, ctx(), as("edit_apply", agentId));
    const refusal = (p: Promise<unknown>): Promise<unknown> => p.then(() => "allowed", (e: { code: string; message: string }) => [e.code, e.message]);
    for (const [owner, other] of [[undefined, "run-1"], ["run-1", undefined], ["run-1", "run-2"]]) {
      const id = await propose(owner);
      expect(await refusal(show(id, other))).toEqual(await refusal(show("prop-none", other)));
      expect(await refusal(apply(id, other))).toEqual(await refusal(apply("prop-none", other)));
      expect(await refusal(apply(id, other))).toEqual(["InvalidRequest", expect.stringContaining("no such edit proposal")]);
      expect(text(await show(id, owner)), "still there for its owner").toContain("+HOWDY");
    }
  });

  it("keeps process output private to the process's owner", async () => {
    const started = await CATALOG["process_start"]!.run({ shell: "native", command: `"${process.execPath}" -e "console.log('visible only to alice')"` }, ctx(), env("process_start"));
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
    await expect(read("codemcp://git/other")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("describes a stored proposal for the approval prompt, with a stale badge once the file moved", async () => {
    const uri = `${uriOf(work)}/a.txt`;
    writeFileSync(join(work, "a.txt"), "hello world\n");
    const created = await proposalFromEdits(ctx(), env("lsp_rename", "alice", 1), "test", [{ uri, edits: [{ start: 0, end: 5, newText: "HOWDY" }], baseText: "hello world\n" }]);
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

describe("typed, bounded and exact", () => {
  it("labels each family with its real media type", async () => {
    expect((await read("codemcp://skills/release")).structuredContent["mimeType"]).toBe("text/markdown");
    expect((await read("codemcp://skills/release/big.md")).structuredContent["mimeType"]).toBe("text/markdown");
    expect((await read("codemcp://workspace/active")).structuredContent["mimeType"]).toBe("application/json");
    expect((await read("codemcp://workspace/roots")).structuredContent["mimeType"]).toBe("application/json");
    expect((await read("codemcp://help/index")).structuredContent["mimeType"]).toBe("text/markdown");
  });

  it("pages by UTF-8 byte offset across non-BMP characters and CRLF without a footer in the bytes", async () => {
    const body = "a\r\n𝄞é€\r\n".repeat(900);
    writeFileSync(join(work, ".github", "skills", "release", "crlf.md"), body);
    let got = Buffer.alloc(0);
    let next: number | null = 0;
    let sum = "";
    while (next !== null) {
      const r = await read("codemcp://skills/release/crlf.md", { offset: next, maxBytes: 1000, ...(sum ? { expectedChecksum: sum } : {}) });
      const sc = r.structuredContent as { checksum: string; nextOffset: number | null; offset: number; totalBytes: number };
      sum = sc.checksum;
      expect(sc.offset).toBe(next);
      const footer = sc.nextOffset === null ? "" : `\n\n[more: offset=${sc.nextOffset} of ${sc.totalBytes} bytes]`;
      const raw = text(r);
      expect(raw.endsWith(footer)).toBe(true);
      got = Buffer.concat([got, Buffer.from(footer === "" ? raw : raw.slice(0, -footer.length))]);
      next = sc.nextOffset;
    }
    expect(got.toString("utf8")).toBe(body);
    // an offset inside a character moves to the next boundary and says so
    const inside = await read("codemcp://skills/release/crlf.md", { offset: 4, maxBytes: 1000 });
    expect(inside.structuredContent["offset"]).toBe(7);
  });

  it("pages a process output larger than one process_output page completely and says when its start was dropped", async () => {
    const script = "process.stdout.write('x'.repeat(150000)+'END')";
    const started = await CATALOG["process_start"]!.run({ shell: "native", command: `"${process.execPath}" -e "${script}"` }, ctx(), env("process_start"));
    const id = started.structuredContent["processId"] as string;
    let sc: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      const r = await read(`codemcp://processes/${id}/output`, { maxBytes: 262144 });
      sc = r.structuredContent;
      if (sc["sourceComplete"] === true && text(r).endsWith("END")) break;
      await new Promise((r2) => setTimeout(r2, 50));
    }
    expect(sc["totalBytes"]).toBe(150003);
    expect(sc["complete"]).toBe(true);
    expect(sc["sourceComplete"]).toBe(true);
    expect(sc).not.toHaveProperty("droppedChars");
  }, 20_000);

  it("reads Git state through the Git tools and refuses a malformed commit name before any tool runs", async () => {
    await expect(read("codemcp://git/commits/not-hex")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read("codemcp://git/commits/abc")).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("describes the index and lists only what the host can back", () => {
    const r = CATALOG["resource_list"]!;
    return r.run({}, ctx(), env("resource_list")).then((out) => {
      const ids = (out.structuredContent["resources"] as { id: string }[]).map((x) => x.id);
      expect(ids).toContain("git.diff");
      expect(ids).not.toContain("capabilities.list"); // this context has no host status
      expect(ids).not.toContain("artifacts.item"); // no private storage here
      expect(ids).not.toContain("workspace.info");
    });
  });

  it("serves the index at the root and refuses the root with anything attached", async () => {
    const r = await read("codemcp://");
    expect(text(r)).toContain("codemcp://git/diff");
    expect(text(r)).toContain("codemcp://tools/<name>");
    expect(r.structuredContent["mimeType"]).toBe("text/markdown");
    for (const uri of ["codemcp:///", "codemcp://?x", "codemcp://#x", "codemcp:// ", "codemcp://%2e"]) await expect(read(uri)).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("a source its tool cut", () => {
  let repo: string;
  let repoCtx: ToolCtx;
  let sha: string;
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@example.com" } });
  const readRepo = (uri: string) => CATALOG["resource_read"]!.run({ uri, maxBytes: 262_144 }, repoCtx, env("resource_read"));
  beforeAll(() => {
    repo = join(base, "repo");
    mkdirSync(repo);
    git("init", "-q", "-b", "main", "--template=");
    writeFileSync(join(repo, "f.txt"), "one\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", "feat: add f\n\nWhy it was added.");
    sha = git("rev-parse", "HEAD").trim();
    repoCtx = { ...ctx(), roots: [{ name: "repo", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }] };
  });

  it("says so for a skill file over the limit and never ends inside a character", async () => {
    writeFileSync(join(work, ".github", "skills", "release", "huge.md"), "€".repeat(100_000));
    let offset: number | null = 0;
    let got = "";
    let sc: Record<string, unknown> = {};
    while (offset !== null) {
      const r = await read("codemcp://skills/release/huge.md", { offset, maxBytes: 262_144 });
      sc = r.structuredContent;
      offset = sc["nextOffset"] as number | null;
      got += text(r).replace(/\n\n\[more: [^\]]+\]$/, "");
    }
    expect(sc).toMatchObject({ complete: true, sourceTruncated: true });
    expect(got).toBe("€".repeat(Math.floor((256 * 1024) / 3)));
    expect((await read("codemcp://skills/release")).structuredContent).not.toHaveProperty("sourceTruncated");
  });

  it("asks Git for its largest page and says when a working tree diff is larger still", async () => {
    writeFileSync(join(repo, "f.txt"), `${"x".repeat(99)}\n`.repeat(5000));
    const whole = (await readRepo("codemcp://git/diff")).structuredContent;
    expect(whole["totalBytes"]).toBeGreaterThan(500_000); // over the tool's default page
    expect(whole).not.toHaveProperty("sourceTruncated");
    writeFileSync(join(repo, "f.txt"), `${"x".repeat(99)}\n`.repeat(12_000));
    expect((await readRepo("codemcp://git/diff")).structuredContent).toMatchObject({ sourceTruncated: true });
  });

  it("reads a commit with its header and message before the patch", async () => {
    const t = text(await readRepo(`codemcp://git/commits/${sha}`));
    expect(t.startsWith(`commit ${sha}\nAuthor: Ann <ann@example.com>\nDate:   `)).toBe(true);
    expect(t).toContain("\n\n    feat: add f\n\n    Why it was added.\n\n");
    expect(t.indexOf("+one")).toBeGreaterThan(t.indexOf("Why it was added."));
  });

  it("lists up to 100 recorded changes and says when there are more", async () => {
    const changes = new ChangeJournal();
    const c = { ...repoCtx, changes };
    const list = async () => {
      const r = await CATALOG["resource_read"]!.run({ uri: "codemcp://changes", maxBytes: 262_144 }, c, env("resource_read"));
      const listed: Record<string, unknown> = JSON.parse(text(r));
      return { count: listed["count"], cut: r.structuredContent["sourceTruncated"] };
    };
    const add = (i: number): unknown => changes.record({ ...env("write_file"), operationId: `op${i}` }, [{ rootUri: uriOf(repo), path: `n${i}.txt`, kind: "create", before: null, after: "x\n", verified: true, dirty: false, saved: true }]);
    for (let i = 0; i < 100; i++) add(i);
    expect(await list()).toEqual({ count: 100, cut: undefined });
    add(100);
    expect(await list()).toEqual({ count: 100, cut: true });
  });
});

describe("a reference is only a name", () => {
  it.each([
    "codemcp://git/%2e%2e/%2e%2e/etc/passwd",
    "codemcp://git/%252e%252e/x",
    "codemcp://skills/release/%2Fetc",
    "codemcp://skills/release/a\u0000b",
    "codemcp://skills/release/a\nb",
    "codemcp://skills/release/\u202eevil",
    "codemcp://skills/relea\u0455e",
    "codemcp://git/diff?url=http://127.0.0.1/",
    "codemcp://git/http://example.com/x",
    "codemcp://processes/p1/output?offset=1",
    "codemcp://processes/p1/output#x",
    "CODEMCP://git/diff",
    "codemcp://Git/diff",
    "codemcp://git/status/",
    "codemcp://tools/write_file",
    "codemcp://processes/p1/kill",
    "codemcp://processes/p1/stdin",
    "codemcp://agents",
    "codemcp://agents/a1/result",
  ])("refuses %s without reaching any tool", async (uri) => {
    await expect(read(uri)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("answers an unknown and another caller's handle identically", async () => {
    const started = await CATALOG["process_start"]!.run({ shell: "native", command: `"${process.execPath}" -e "0"` }, ctx(), env("process_start"));
    const id = started.structuredContent["processId"] as string;
    const foreign = await read(`codemcp://processes/${id}`, {}, "mallory").catch((e: Error) => e);
    const unknown = await read("codemcp://processes/p-does-not-exist", {}, "mallory").catch((e: Error) => e);
    expect(foreign).toBeInstanceOf(Error);
    expect((foreign as Error).message).toBe((unknown as Error).message);
    for (const uri of [`codemcp://processes/${id}`, `codemcp://processes/${id}/output`]) await expect(read(uri, {}, "alice", 2)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(JSON.parse(text(await read(`codemcp://processes/${id}`)))).toMatchObject({ processId: id });
    expect(JSON.parse(text(await read("codemcp://processes")))["processes"].map((p: { processId: string }) => p.processId)).toContain(id);
    expect(JSON.parse(text(await read("codemcp://processes", {}, "mallory")))["processes"]).toEqual([]);
  });

  it("never runs a tool that is not on the closed read list, whatever the runner would do", async () => {
    const seen: string[] = [];
    const run = (tool: string): Promise<{ content: Record<string, unknown>[]; structuredContent: Record<string, unknown> }> => {
      seen.push(tool);
      return Promise.resolve({ content: [{ type: "text", text: "x" }], structuredContent: { processes: [] } });
    };
    const { resourceRead, READ_DELEGATES } = await import("../src/workspace/resources.js");
    for (const uri of ["codemcp://git/diff", "codemcp://git/status", "codemcp://processes", "codemcp://changes", "codemcp://skills/release", "codemcp://workspace/active"]) await resourceRead({ uri }, ctx(), env("resource_read"), run).catch(() => undefined);
    expect(seen.length).toBeGreaterThan(5);
    for (const t of seen) expect(READ_DELEGATES as readonly string[]).toContain(t);
    for (const t of READ_DELEGATES) expect(CATALOG[t]!.category, t).toBe("read");
  });

  it("lists eval kernels only when the host has eval, through execute_sessions only, and never another kernel", async () => {
    const run = (tool: string): Promise<{ content: Record<string, unknown>[]; structuredContent: Record<string, unknown> }> => {
      expect(tool).toBe("execute_sessions");
      return Promise.resolve({ content: [{ type: "text", text: "x" }], structuredContent: { count: 1, sessions: [{ kernelId: "k-1", runtime: "python", state: "idle" }] } });
    };
    const { resourceRead } = await import("../src/workspace/resources.js");
    const withEval = { ...ctx(), eval: {} as never };
    await expect(resourceRead({ uri: "codemcp://execute/kernels" }, ctx(), env("resource_read"), run)).rejects.toMatchObject({ code: "UnsupportedCapability" });
    expect(JSON.parse(String((await resourceRead({ uri: "codemcp://execute/kernels" }, withEval, env("resource_read"), run)).content[0]!["text"]))).toMatchObject({ count: 1 });
    expect(JSON.parse(String((await resourceRead({ uri: "codemcp://execute/kernels/k-1" }, withEval, env("resource_read"), run)).content[0]!["text"]))).toMatchObject({ kernelId: "k-1" });
    await expect(resourceRead({ uri: "codemcp://execute/kernels/k-2" }, withEval, env("resource_read"), run)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(resourceRead({ uri: "codemcp://execute/kernels/k-1/reset" }, withEval, env("resource_read"), run)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("rejects ambiguous or duplicate registrations", async () => {
    const { compileTemplate, overlaps } = await import("../src/workspace/resource-uri.js");
    expect(overlaps(compileTemplate("codemcp://skills/{name}/{+path}"), compileTemplate("codemcp://skills/{name}"))).toBe(false);
    expect(overlaps(compileTemplate("codemcp://git/{x}"), compileTemplate("codemcp://git/diff"))).toBe(true);
    expect(overlaps(compileTemplate("codemcp://help/{+t}"), compileTemplate("codemcp://help/a/b"))).toBe(true);
    expect(() => compileTemplate("codemcp://git/{+x}/y")).toThrow();
  });
});
