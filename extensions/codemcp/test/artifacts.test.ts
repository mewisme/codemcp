// Output artifacts on the real runner and the real file system. Only the editor is a labelled double.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { ArtifactStore, INLINE_BYTES } from "../src/workspace/artifacts.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

vi.setConfig({ testTimeout: 60_000 });

const base = mkdtempSync(join(tmpdir(), "cm-art-"));
const work = join(base, "work");
const roots: WorkspaceRoot[] = [{ name: "r0", uri: uriOf(work), scheme: "file", authority: "", index: 0 }];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
let generation = 1;
let store: ArtifactStore;
const processes = new ProcessSupervisor();
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* handles may linger on Windows */ } });
beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(join(base, "store"), { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  store = new ArtifactStore(join(base, "store"));
  generation = 1;
});

const env = (tool: string, caller: string, args: Record<string, unknown>): ExecutionEnvelope => ({ requestId: "r", operationId: `o-${Math.random().toString(36).slice(2)}`, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 120_000 });
const ctx = (): ToolCtx => ({ artifacts: store, files: nodeFileAccess(open), editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), agents: () => undefined, home: undefined, proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug: new DebugRegistry(editor.debug) });
const run = (tool: string, caller: string, args: Record<string, unknown>) => CATALOG[tool]!.run(args, ctx(), env(tool, caller, args));
const node = (script: string): string => `node -e ${JSON.stringify(script)}`;

interface Page { artifactId: string; bytes: number; complete: boolean; capped: boolean; nextOffset: number; eof: boolean; offset: number; state: string; expiresInMs: number; masked: boolean }
const pages = async (caller: string, id: string, limit: number): Promise<{ text: string; n: number }> => {
  let offset = 0;
  let text = "";
  let n = 0;
  for (;;) {
    const r = await run("artifact_read", caller, { artifactId: id, offset, limit });
    const sc = r.structuredContent as unknown as Page;
    text += (r.content[0] as { text: string }).text;
    n++;
    if (sc.eof) return { text, n };
    expect(sc.nextOffset).toBeGreaterThan(offset);
    offset = sc.nextOffset;
  }
};

describe("run_command output", () => {
  it("keeps small output inline and stores nothing", async () => {
    const r = await run("run_command", "alice", { shell: "native", command: node("console.log('hello')") });
    expect(r.structuredContent!["artifact"]).toBeUndefined();
    expect(store.stats().artifacts).toBe(0);
  });

  it("returns a bounded result plus an artifact whose pages rebuild the complete masked output, multi-byte characters included", async () => {
    // The child gets only an allow-listed environment, so the secret is a literal of the script; the host still knows it from its own env and masks it.
    const script = "const line=String.fromCodePoint(233,128512)+' line '; for(let i=0;i<30000;i++) console.log(i+' '+line); console.log('TOKEN=s3cr3t-value-0123456789')";
    process.env["CODEMCP_TEST_API_KEY"] = "s3cr3t-value-0123456789";
    try {
      const r = await run("run_command", "alice", { shell: "native", command: node(script), timeoutMs: 60_000 });
      const sc = r.structuredContent as { truncated: boolean; totalBytes: number; exitCode: number; artifact: { id: string; complete: boolean; state: string; bytes: number } };
      expect(sc.exitCode).toBe(0);
      expect(sc.truncated).toBe(true);
      expect(sc.artifact).toMatchObject({ complete: true, state: "ready" });
      expect((r.content[0] as { text: string }).text).toContain(`artifact_read ${sc.artifact.id}`);
      const { text, n } = await pages("alice", sc.artifact.id, 8192);
      expect(n).toBeGreaterThan(10);
      expect(Buffer.byteLength(text)).toBe(sc.artifact.bytes);
      expect(text.startsWith("0 é😀 line \n1 é😀")).toBe(true);
      expect(text).toContain("29999 é😀 line");
      expect(text).not.toContain("s3cr3t-value-0123456789");
      expect(text).toContain("TOKEN=***");
      expect(text).not.toContain("\ufffd");
    } finally {
      delete process.env["CODEMCP_TEST_API_KEY"];
    }
  });

  it("masks a secret that straddles the capture chunks, in every page", async () => {
    const secret = "straddle-secret-abcdef0123456789";
    process.env["CODEMCP_TEST_API_KEY"] = secret;
    try {
      const script = `const s=${JSON.stringify(secret)}; console.log('x'.repeat(300000)); const h=Math.floor(s.length/2); process.stdout.write('A'+s.slice(0,h)); setTimeout(()=>console.log(s.slice(h)),150)`;
      const r = await run("run_command", "alice", { shell: "native", command: node(script), timeoutMs: 60_000 });
      const id = (r.structuredContent as { artifact: { id: string } }).artifact.id;
      const { text } = await pages("alice", id, 1000);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(secret.slice(0, 12));
    } finally {
      delete process.env["CODEMCP_TEST_API_KEY"];
    }
  });

  it("reports the real exit state whether or not the artifact could be stored", async () => {
    const failing = new ArtifactStore(join(base, "file-not-dir"));
    writeFileSync(join(base, "file-not-dir"), "x"); // a file where the directory must be: storage is unavailable
    store = failing;
    const script = "for(let i=0;i<20000;i++) console.log('line '+i+' '+'y'.repeat(30)); process.exitCode=3"; // not process.exit: on POSIX it drops output still queued in the pipe
    const r = await run("run_command", "alice", { shell: "native", command: node(script), timeoutMs: 60_000 });
    const sc = r.structuredContent as { exitCode: number; truncated: boolean; artifact: { state: string } };
    expect(sc.exitCode).toBe(3);
    expect(sc.truncated).toBe(true);
    expect(sc.artifact.state).toBe("failed");
    expect((r.content[0] as { text: string }).text).toContain("could not be stored");
  });
});

describe("access", () => {
  const make = async (caller = "alice"): Promise<string> => {
    const r = await run("run_command", caller, { shell: "native", command: node(`for(let i=0;i<12000;i++) console.log('row '+i+' '+'z'.repeat(40))`), timeoutMs: 60_000 });
    return (r.structuredContent as { artifact: { id: string } }).artifact.id;
  };

  it("answers identically for a foreign, forged, stale-generation and expired id", async () => {
    const id = await make();
    const msgs: string[] = [];
    const attempt = async (caller: string, aid: string): Promise<void> => {
      try { await run("artifact_read", caller, { artifactId: aid }); msgs.push("read"); } catch (e) { msgs.push(`${(e as { code: string }).code}:${(e as Error).message}`); }
    };
    await attempt("bob", id);
    await attempt("alice", "art-" + "0".repeat(32));
    await attempt("alice", "../../etc/passwd");
    generation = 2;
    await attempt("alice", id);
    expect(new Set(msgs).size).toBe(1);
    expect(msgs[0]).toMatch(/^InvalidRequest:/);
  });

  it("expires by time and removes the file", async () => {
    let now = 1_000_000;
    store = new ArtifactStore(join(base, "store"), { now: () => now, ttlMs: 1000 });
    const id = await make();
    await run("artifact_read", "alice", { artifactId: id });
    now += 5000;
    await expect(run("artifact_read", "alice", { artifactId: id })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(store.stats().artifacts).toBe(0);
  });

  it("validates offsets and bounds page size", async () => {
    const id = await make();
    await expect(run("artifact_read", "alice", { artifactId: id, offset: -1 })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("artifact_read", "alice", { artifactId: id, offset: 1.5 })).rejects.toMatchObject({ code: "InvalidRequest" });
    const r = await run("artifact_read", "alice", { artifactId: id, limit: 10_000_000 });
    expect(Buffer.byteLength((r.content[0] as { text: string }).text)).toBeLessThanOrEqual(64 * 1024);
    const past = await run("artifact_read", "alice", { artifactId: id, offset: 50_000_000 });
    expect(past.structuredContent).toMatchObject({ eof: true, pageBytes: 0 });
  });

  it("starts a page inside a multi-byte character without splitting it", async () => {
    const w = store.writer(env("run_command", "alice", {}), "command");
    w.write("😀".repeat(INLINE_BYTES / 4 + 10));
    await w.end();
    const id = w.describe()!.id;
    const r = await run("artifact_read", "alice", { artifactId: id, offset: 2, limit: 9 });
    const text = (r.content[0] as { text: string }).text;
    expect(text).toBe("😀😀");
    expect(text).not.toContain("\ufffd");
  });
});

describe("limits and lifecycle", () => {
  const big = (kb: number): string => "q".repeat(kb * 1024);

  it("caps one artifact, bounds the total and the count, and never exceeds them", async () => {
    store = new ArtifactStore(join(base, "store"), { inlineBytes: 1024, maxArtifactBytes: 10_000, maxTotalBytes: 35_000, maxArtifacts: 3 });
    const e = env("run_command", "alice", {});
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const w = store.writer(e, "command");
      w.write(big(2));
      w.write(big(30));
      await w.end();
      const d = w.describe()!;
      expect(d.bytes).toBeLessThanOrEqual(10_000);
      expect(d.capped).toBe(true);
      ids.push(d.id);
      const s = store.stats();
      expect(s.artifacts).toBeLessThanOrEqual(3);
      expect(s.reservedBytes).toBeLessThanOrEqual(35_000);
    }
    await expect(run("artifact_read", "alice", { artifactId: ids[0]! })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("artifact_read", "alice", { artifactId: ids[5]! })).resolves.toBeDefined();
  });

  it("gives a failed write's reservation back to the budget and counts only what reached the file", async () => {
    const e = env("run_command", "alice", {});
    const w = store.writer(e, "command");
    w.write(big(300));
    await new Promise((r) => setTimeout(r, 100));
    const flushedBefore = store.stats().reservedBytes;
    expect(flushedBefore).toBe(300 * 1024);
    await (w as unknown as { handle: { close(): Promise<void> } }).handle.close(); // the next write fails
    w.write(big(20));
    await w.end();
    const d = w.describe()!;
    expect(d.state).toBe("failed");
    expect(d.bytes).toBe(300 * 1024);
    expect(store.stats().reservedBytes).toBe(300 * 1024);
    store.clear();
    expect(store.stats().reservedBytes).toBe(0);
  });

  it("drops everything when the activation ends and removes the files on dispose", async () => {
    const e = env("run_command", "alice", {});
    const w = store.writer(e, "command");
    w.write(big(300));
    await w.end();
    const id = w.describe()!.id;
    store.clear();
    await expect(run("artifact_read", "alice", { artifactId: id })).rejects.toMatchObject({ code: "InvalidRequest" });
    const w2 = store.writer(e, "command");
    w2.write(big(300));
    await w2.end();
    store.dispose();
    expect(existsSync(join(base, "store", readdirSync(join(base, "store"))[0] ?? "none"))).toBe(false);
  });

  it("is unavailable, not fake, without private storage", async () => {
    const none = new ArtifactStore(undefined);
    const w = none.writer(env("run_command", "alice", {}), "command");
    w.write(big(300));
    await w.end();
    expect(w.describe()).toMatchObject({ state: "failed" });
    expect(w.unavailable).toBe(true);
  });
});

describe("background processes", () => {
  it("links the artifact from the process record once the output outgrew memory", async () => {
    const r = await run("process_start", "alice", { shell: "native", command: node(`for(let i=0;i<9000;i++) console.log('p '+i+' '+'w'.repeat(60))`) });
    const id = (r.structuredContent as { processId: string }).processId;
    for (let i = 0; i < 200; i++) {
      const s = await run("process_status", "alice", { processId: id });
      if ((s.structuredContent as { state: string }).state !== "running") break;
      await new Promise((res) => setTimeout(res, 50));
    }
    await new Promise((res) => setTimeout(res, 100));
    const s = (await run("process_status", "alice", { processId: id })).structuredContent as { state: string; exitCode: number; artifact?: { id: string; complete: boolean } };
    expect(s).toMatchObject({ state: "exited", exitCode: 0 });
    expect(s.artifact?.complete).toBe(true);
    const { text } = await pages("alice", s.artifact!.id, 20_000);
    expect(text).toContain("p 8999 ");
    expect((await run("process_status", "alice", { processId: id })).structuredContent!["artifact"]).toBeDefined();
  });
});
