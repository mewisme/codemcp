// Experiments on a real git repository: the real isolated copy (native), real processes and real statistics.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { compareStats, ExperimentStore, isolationOf, stats, type Experiment } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { loadNative } from "../src/workspace/native.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-exp-stage"), { componentVersion: (req(join(resolve(here, ".."), "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;

let base: string;
let repo: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const iso = isolationOf(native);
const store = new ExperimentStore(Date.now, () => iso);
const processes = new ProcessSupervisor();
const worker = join(here, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const shellWorker = existsSync(worker) ? worker : undefined;
const ctx = (signal = new AbortController().signal): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal, memory: () => undefined, context: new ContextCache(), proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: store, processes, debug: new DebugRegistry(editor.debug), home: undefined, isolation: iso, scratch: join(base, "scratch"), shellWorker });
const env = (tool: string, who = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: `o-${Math.random()}`, callerId: who, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]!.category, args: {}, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown> = {}, who?: string) => CATALOG[tool]!.run(args, ctx(), env(tool, who));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
/** Node as a command of the shell that runs it: bash, or PowerShell on a Windows host without the bundled engine. */
const NODE = `${shellWorker === undefined && process.platform === "win32" ? "& " : ""}"${process.execPath}"`;

/** Prints cost.txt plus a deterministic wobble taken from the run counter, so samples differ a little. */
const HARNESS = `const fs = require("fs");
const n = (fs.existsSync("n.txt") ? Number(fs.readFileSync("n.txt", "utf8")) : 0) + 1;
fs.writeFileSync("n.txt", String(n));
const wobble = [0, 1, -1, 0, 1, -1, 0, 1, -1, 0, 1, -1][n - 1] || 0;
const cost = Number(fs.readFileSync("cost.txt", "utf8")) + wobble * Number(fs.readFileSync("noise.txt", "utf8"));
if (!fs.existsSync("local-only.txt")) throw new Error("the copy lacks the uncommitted file");
console.log("METRIC cost=" + cost);
`;

const wait = async (id: string, label: string, state = "complete"): Promise<Record<string, unknown>> => {
  for (let i = 0; i < 300; i++) {
    const r = sc(await run("experiment_results", { experimentId: id }));
    const l = (r["labels"] as { label: string; state: string }[]).find((x) => x.label === label);
    if (l && l.state !== "running") {
      expect(l.state).toBe(state);
      return r;
    }
    await new Promise((x) => setTimeout(x, 100));
  }
  throw new Error("label did not finish");
};

const patchCost = (to: number): string => `diff --git a/cost.txt b/cost.txt\n--- a/cost.txt\n+++ b/cost.txt\n@@ -1 +1 @@\n-100\n+${to}\n`;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-exp-"));
  repo = join(base, "repo");
  roots = [{ name: "r", uri: uriOf(repo), scheme: "file", authority: "", index: 0 }];
});
afterAll(async () => {
  await store.clear(processes.clear());
  try { rmSync(base, { recursive: true, force: true }); } catch { /* files may still be in use */ }
});

beforeEach(async () => {
  await store.clear();
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo);
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "bench.js"), HARNESS);
  writeFileSync(join(repo, "cost.txt"), "100\n");
  writeFileSync(join(repo, "noise.txt"), "2\n");
  writeFileSync(join(repo, ".gitignore"), "n.txt\n");
  g("add", ".");
  g("commit", "-q", "-m", "seed");
  writeFileSync(join(repo, "local-only.txt"), "uncommitted\n");
});

const prepare = async (extra: Record<string, unknown> = {}): Promise<string> => {
  const r = await run("experiment_prepare", { name: "cost", command: `${NODE} bench.js`, metric: { name: "cost", direction: "min" }, runs: 5, timeoutMs: 20_000, ...extra });
  return sc(r)["experimentId"] as string;
};

describe("statistics", () => {
  it("summarises samples", () => {
    expect(stats([4, 1, 3, 2])).toMatchObject({ n: 4, median: 2.5, mean: 2.5, min: 1, max: 4 });
    expect(stats([5])).toMatchObject({ n: 1, stdev: 0, median: 5 });
  });

  it("claims a win only when the change clears the noise of both sides", () => {
    const quiet = stats([100, 101, 99, 100, 100]);
    expect(compareStats(quiet, stats([60, 61, 59, 60, 60]), "min")).toMatchObject({ verdict: "improved" });
    expect(compareStats(quiet, stats([140, 141, 139, 140, 140]), "min")).toMatchObject({ verdict: "regressed" });
    expect(compareStats(quiet, stats([140, 141, 139, 140, 140]), "max")).toMatchObject({ verdict: "improved" });
    const noisy = stats([100, 130, 80, 120, 90]);
    const slight = compareStats(noisy, stats([95, 125, 78, 118, 88]), "min");
    expect(slight.verdict).toBe("inconclusive");
    expect(slight.reasons.join(" ")).toMatch(/within twice|overlap|variance/);
    expect(compareStats(quiet, stats([100, 101, 99, 100, 100]), "min").verdict).toBe("inconclusive");
    expect(compareStats(stats([100, 101]), stats([60, 61]), "min").reasons.join(" ")).toContain("fewer than 3");
  });
});

describe("experiments", () => {
  it("measures a baseline and a candidate in an isolated copy and leaves the user's repository alone", async () => {
    const id = await prepare({ permittedPaths: ["cost.txt"] });
    const statusBefore = g("status", "--porcelain");
    await run("experiment_run", { experimentId: id, label: "baseline" });
    const b = await wait(id, "baseline");
    await run("experiment_run", { experimentId: id, label: "faster", patch: patchCost(60) });
    const r = await wait(id, "faster");
    const labels = r["labels"] as { label: string; summary: { median: number; n: number }; patchFiles: string[]; patchDigest: string }[];
    expect(labels.find((l) => l.label === "faster")).toMatchObject({ patchFiles: ["cost.txt"], summary: { n: 5, median: 60 } });
    expect((b["environment"] as { cpus: number }).cpus).toBeGreaterThan(0);
    // the copy started from the live working tree: the uncommitted file was visible to the harness
    const first = ((b["labels"] as { samples: unknown[] }[])[0]!.samples[0]) as { ok: boolean };
    expect(first.ok).toBe(true);

    const cmp = sc(await run("experiment_compare", { experimentId: id, baseline: "baseline", candidate: "faster" }));
    expect(cmp).toMatchObject({ verdict: "improved" });
    expect(cmp["deltaPct"] as number).toBeCloseTo(-40, 0);
    expect(String(cmp["caution"])).toContain("not a significance test");
    expect(cmp["candidate"]).toMatchObject({ patchFiles: ["cost.txt"] });

    // nothing happened in the user's checkout
    expect(g("status", "--porcelain")).toBe(statusBefore);
    expect(readFileSync(join(repo, "cost.txt"), "utf8")).toBe("100\n");
    expect(existsSync(join(repo, "n.txt"))).toBe(false);
    expect(g("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
  }, 90_000);

  it("reports an inconclusive result for a change inside the noise", async () => {
    const id = await prepare();
    await run("experiment_run", { experimentId: id, label: "baseline" });
    await wait(id, "baseline");
    await run("experiment_run", { experimentId: id, label: "same", patch: patchCost(100).replace("-100\n+100", "-100\n+101") });
    await wait(id, "same");
    const cmp = sc(await run("experiment_compare", { experimentId: id, baseline: "baseline", candidate: "same" }));
    expect(cmp["verdict"]).toBe("inconclusive");
    expect((cmp["reasons"] as string[]).length).toBeGreaterThan(0);
  }, 90_000);

  it("refuses bad patches before anything runs, restores the copy and reuses no label", async () => {
    const id = await prepare({ permittedPaths: ["cost.txt"] });
    await expect(run("experiment_run", { experimentId: id, label: "x", patch: "diff --git a/noise.txt b/noise.txt\n--- a/noise.txt\n+++ b/noise.txt\n@@ -1 +1 @@\n-2\n+9\n" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("outside the permitted") });
    await expect(run("experiment_run", { experimentId: id, label: "x", patch: "diff --git a/cost.txt b/cost.txt\n--- a/cost.txt\n+++ b/cost.txt\n@@ -1 +1 @@\n-999\n+1\n" })).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("does not apply") });
    await expect(run("experiment_run", { experimentId: id, label: "Bad Label" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("experiment_run", { experimentId: id, label: "baseline" });
    await wait(id, "baseline");
    await expect(run("experiment_run", { experimentId: id, label: "baseline" })).rejects.toMatchObject({ code: "Conflict" });
    const sensitive = await prepare({});
    await expect(run("experiment_run", { experimentId: sensitive, label: "s", patch: "diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+X=1\n" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("experiment_prepare", { name: "x", command: "echo", metric: { name: "m", direction: "min" }, permittedPaths: [".env"] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("experiment_prepare", { name: "x", command: "echo", metric: { name: "m", direction: "sideways" } })).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 90_000);

  it("fails a label whose harness does not report the metric or exits non-zero, and refuses to compare it", async () => {
    const id = await prepare({ command: `${NODE} -e "console.log('no metric here')"`, runs: 3 });
    await run("experiment_run", { experimentId: id, label: "nometric" });
    const r = await wait(id, "nometric", "failed");
    expect((r["labels"] as { reason: string; samples: unknown[] }[])[0]).toMatchObject({ reason: expect.stringContaining("no METRIC cost"), samples: [expect.objectContaining({ ok: false })] });
    const id2 = await prepare({ command: `${NODE} -e "console.log('METRIC cost=1'); process.exit(3)"`, runs: 3 });
    await run("experiment_run", { experimentId: id2, label: "crash" });
    expect(((await wait(id2, "crash", "failed"))["labels"] as { reason: string }[])[0]!.reason).toMatch(shellWorker === undefined && process.platform === "win32" ? /exit code 1/ : /exit code 3/);
    await expect(run("experiment_compare", { experimentId: id2, baseline: "crash", candidate: "crash" })).rejects.toMatchObject({ code: "Conflict" });
    await expect(run("experiment_compare", { experimentId: id2, baseline: "missing", candidate: "crash" })).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 90_000);

  it("times out a hung run, cancels a running label, discards the copy and hides it from other callers", async () => {
    const hang = await prepare({ command: `${NODE} -e "setTimeout(()=>{}, 60000)"`, timeoutMs: 1000, runs: 3 });
    await run("experiment_run", { experimentId: hang, label: "slow" });
    expect(((await wait(hang, "slow", "failed"))["labels"] as { reason: string }[])[0]!.reason).toBe("timed out");

    const id = await prepare({ command: `${NODE} -e "setTimeout(()=>{}, 60000)"`, timeoutMs: 60_000, runs: 3 });
    const copy = store.get(env("experiment_results"), id).copy.path;
    expect(existsSync(copy)).toBe(true);
    await run("experiment_run", { experimentId: id, label: "long" });
    await new Promise((x) => setTimeout(x, 500));
    await expect(run("experiment_results", { experimentId: id }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("experiment_run", { experimentId: id, label: "other" })).rejects.toMatchObject({ code: "Conflict" });
    const c = sc(await run("experiment_cancel", { experimentId: id, discard: true }));
    expect(c["discarded"]).toBe(true);
    expect(existsSync(copy)).toBe(false);
    expect(g("worktree", "list")).not.toContain(id);
    await expect(run("experiment_results", { experimentId: id })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(processes.list(env("experiment_results")).filter((p) => p.state === "running")).toHaveLength(0);
  }, 90_000);

  it("removes ignored build output between labels", async () => {
    const id = await prepare({ command: `${NODE} -e "const fs=require('fs');console.log('METRIC cost='+(fs.existsSync('n.txt')?1:0));"`, runs: 3 });
    const copy = store.get(env("experiment_results"), id).copy.path;
    writeFileSync(join(copy, "n.txt"), "left by the first label");
    await run("experiment_run", { experimentId: id, label: "second" });
    expect((await wait(id, "second"))["labels"]).toMatchObject([{ summary: { max: 0 } }]);
    expect(existsSync(join(copy, "n.txt"))).toBe(false);
  }, 90_000);

  it("applies a patch to files with spaces and other alphabets in their names, and sees both names of a rename", async () => {
    const names = ["my cost.txt", "chi phí.txt"];
    for (const n of names) writeFileSync(join(repo, n), "1\n");
    g("add", ".");
    g("commit", "-q", "-m", "names");
    for (const n of names) writeFileSync(join(repo, n), "2\n");
    const patch = g("diff");
    g("checkout", "-q", "--", ".");
    const id = await prepare({ permittedPaths: names, runs: 3 });
    const r = sc(await run("experiment_run", { experimentId: id, label: "names", patch }));
    expect((r["patchFiles"] as string[]).sort()).toEqual([...names].sort());
    await wait(id, "names");
    const move = "diff --git a/cost.txt b/my cost.txt\nsimilarity index 100%\nrename from cost.txt\nrename to my cost.txt\n";
    await expect(run("experiment_run", { experimentId: id, label: "move", patch: move })).rejects.toMatchObject({ message: expect.stringContaining("outside the permitted ones: cost.txt") });
  }, 90_000);

  it("prepares the copy off this thread, one call at a time, and stops when the call is cancelled", async () => {
    const id = await prepare({ runs: 3 });
    const both = await Promise.allSettled([run("experiment_run", { experimentId: id, label: "one" }), run("experiment_run", { experimentId: id, label: "two" })]);
    expect(both.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
    expect((both[1] as PromiseRejectedResult).reason).toMatchObject({ code: "Conflict" });
    await wait(id, "one");
    // a refused preparation leaves the name free
    await expect(run("experiment_run", { experimentId: id, label: "again", patch: patchCost(1).replace("-100", "-5") })).rejects.toMatchObject({ code: "InvalidRequest" });
    await run("experiment_run", { experimentId: id, label: "again" });
    await wait(id, "again");

    // The tools refuse a repository with a filter program, but it is what makes Git slow on demand.
    writeFileSync(join(repo, ".gitattributes"), "cost.txt filter=slow\n");
    g("add", ".");
    g("commit", "-q", "-m", "attributes");
    g("config", "filter.slow.clean", "cat");
    g("config", "filter.slow.smudge", "sleep 1; cat");
    const scratch = join(base, "scratch", "experiments");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const copy = await iso!.create(repo, scratch, "slow", new AbortController().signal).finally(() => clearInterval(timer));
    expect(ticks).toBeGreaterThan(15);
    await iso!.remove(repo, copy.path, scratch);

    g("config", "filter.slow.smudge", "sleep 20; cat");
    const before = g("worktree", "list");
    const stop = new AbortController();
    const started = Date.now();
    const call = iso!.create(repo, scratch, "stopped", stop.signal);
    setTimeout(() => stop.abort(), 1500);
    await expect(call).rejects.toMatchObject({ code: "Cancelled" });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(g("worktree", "list")).toBe(before);
  }, 120_000);

  it("refuses a repository with a filter program, also one set after the copy was made, and never runs it", async () => {
    const id = await prepare({ runs: 3 });
    const ran = join(base, "filter-ran");
    writeFileSync(join(repo, ".gitattributes"), "cost.txt filter=evil\n");
    g("config", "filter.evil.smudge", `echo x > '${ran.replace(/\\/g, "/")}'; cat`);
    for (const call of [() => prepare(), () => run("experiment_run", { experimentId: id, label: "base" }), () => run("experiment_run", { experimentId: id, label: "cand", patch: patchCost(1) })]) {
      await expect(call()).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("filter drivers") });
    }
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  it("runs on the engine run_command uses and names it", async () => {
    const started: Record<string, unknown>[] = [];
    const fake = { start: (_e: unknown, o: Record<string, unknown>) => { started.push(o); throw new Error("not run"); } } as unknown as ProcessSupervisor;
    for (const [bin, want] of [["worker", { backend: "embedded", fallback: false, workerBinary: "worker" }], [undefined, { backend: "native", fallback: true }]] as const) {
      const c = { ...ctx(), shellWorker: bin, processes: fake };
      const id = sc(await CATALOG["experiment_prepare"]!.run({ name: "cost", command: "FOO=1 x", metric: { name: "cost", direction: "min" } }, c, env("experiment_prepare")))["experimentId"];
      const r = await CATALOG["experiment_run"]!.run({ experimentId: id, label: "base" }, c, env("experiment_run"));
      expect(r.structuredContent["state"]).toBe("running");
      expect(started.pop()).toMatchObject(want);
      const shell = (sc(await run("experiment_results", { experimentId: id }))["environment"] as { shell: string }).shell;
      if (bin !== undefined) expect(shell).toBe("embedded bash engine");
      else expect(shell).not.toContain("embedded");
    }
  }, 60_000);

  it("removes the copy when the workspace changes while a command still runs in it", async () => {
    const id = await prepare({ command: `${NODE} -e "setTimeout(()=>{}, 60000)"`, timeoutMs: 60_000, runs: 3 });
    const copy = store.get(env("experiment_results"), id).copy.path;
    await run("experiment_run", { experimentId: id, label: "long" });
    await new Promise((x) => setTimeout(x, 1000));
    await store.clear(processes.clear());
    expect(existsSync(copy)).toBe(false);
    expect(g("worktree", "list")).not.toContain(id);
  }, 60_000);

  it("removes at start what ended windows left behind, and nothing of a running one", async () => {
    const scratch = join(base, "scratch", "experiments");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const make = (id: string) => iso!.create(repo, scratch, id, new AbortController().signal);
    const [gone, orphan, live, recent] = [await make(`exp-${dead}-0123456789`), await make(`exp-${dead}-9876543210`), await make(`exp-${process.pid}-0123456789`), await make("exp-0123456789")];
    rmSync(join(orphan.path, ".git")); // not even its repository is known any more
    await store.sweep(scratch);
    expect([gone, orphan, live, recent].map((c) => existsSync(c.path))).toEqual([false, false, true, true]);
    expect(g("worktree", "list")).not.toContain(`exp-${dead}-0123456789`);
    for (const c of [live, recent]) await iso!.remove(repo, c.path, scratch);
  }, 60_000);

  it("tries again to remove a copy that was still in use", async () => {
    let busy = true;
    const removed: string[] = [];
    const flaky = new ExperimentStore(Date.now, () => ({ remove: (_r: string, p: string) => (busy ? Promise.reject(new Error("in use")) : Promise.resolve(void removed.push(p))) }) as unknown as typeof iso);
    const add = (id: string): Experiment => flaky.create(env("experiment_prepare"), { id, rootPath: repo, copy: { path: id }, scratch: "s" } as unknown as Parameters<ExperimentStore["create"]>[1]);
    expect(await flaky.remove(add("one"))).toBe(false);
    expect(flaky.list()).toEqual([]);
    busy = false;
    add("two");
    await flaky.clear();
    expect([...new Set(removed)].sort()).toEqual(["one", "two"]);
  });
});
