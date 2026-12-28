// Real child processes and real report files: supervision, cancellation states, ownership and test results.
import { ChangeJournal } from "../src/workspace/changes.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ReviewStore } from "../src/workspace/review.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { loadNative } from "../src/workspace/native.js";
import { minimizeOf } from "../src/workspace/output-intel.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ArtifactStore } from "../src/workspace/artifacts.js";
import type { Termination } from "../src/workspace/proctree.js";
import type { RunResult } from "../src/workspace/runner.js";
import { ShellSessionStore } from "../src/workspace/shell-sessions.js";
import { parseJUnit, parseTap } from "../src/workspace/testreport.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

// The REAL native module condenses output for the outputMode tests.
const here = dirname(fileURLToPath(import.meta.url));
const nativeApi = loadNative(resolve(here, ".."), join(tmpdir(), "cm-exec-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;

let base: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const editor = fakeEditor(open);
const processes = new ProcessSupervisor();
const debug = new DebugRegistry(editor.debug);
const proposals = new ProposalStore();
const ac = new AbortController();
const ctx = (): ToolCtx => ({ files: nodeFileAccess(open), editor, roots, signal: ac.signal, memory: () => undefined, context: new ContextCache(), home: undefined, proposals, changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes, debug, minimize: minimizeOf(nativeApi) });
const env = (tool: string, args: Record<string, unknown>, caller = "alice", generation = 1): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 120_000 });
const run = (tool: string, args: Record<string, unknown>, caller = "alice", generation = 1) => CATALOG[tool]!.run(args, ctx(), env(tool, args, caller, generation));
const sc = (r: Awaited<ReturnType<typeof run>>) => r.structuredContent;
const node = (code: string): string => `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> => { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 25)); } };

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-exec-"));
  mkdirSync(join(base, "w"), { recursive: true });
  roots = [{ name: "r0", uri: uriOf(join(base, "w")), scheme: "file", authority: "", index: 0 }];
});
afterAll(async () => {
  await processes.clear();
  rmSync(base, { recursive: true, force: true });
});

describe("background processes", () => {
  it("starts at once, pages output by offset and reports the real exit code", async () => {
    const s = sc(await run("process_start", { shell: "native", command: node("console.log('one');setTimeout(()=>{console.log('two');process.exit(5)},300)") }));
    const id = s["processId"] as string;
    expect(s["state"]).toBe("running");
    await until(async () => sc(await run("process_status", { processId: id }))["state"] !== "running");
    expect(sc(await run("process_status", { processId: id }))).toMatchObject({ state: "exited", exitCode: 5, cancel: "none" });
    const page = sc(await run("process_output", { processId: id, offset: 0, maxChars: 4 }));
    expect(page).toMatchObject({ offset: 0, nextOffset: 4, done: false });
    const rest = await run("process_output", { processId: id, offset: 4 });
    expect(String(rest.content[0]?.["text"])).toContain("two");
    expect(sc(rest)["done"]).toBe(true);
    await expect(run("process_output", { processId: id, offset: 99999 })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("never splits a character between two pages", async () => {
    const id = sc(await run("process_start", { shell: "native", command: node("process.stdout.write('a'+String.fromCodePoint(0x1f600).repeat(3)+'b')") }))["processId"] as string;
    await until(async () => sc(await run("process_status", { processId: id }))["state"] !== "running");
    for (const maxChars of [1, 2, 3]) {
      const pages: string[] = [];
      for (let offset = 0, done = false; !done; ) {
        const page = await run("process_output", { processId: id, offset, maxChars });
        pages.push(String(page.content[0]?.["text"]));
        expect(sc(page)["nextOffset"]).toBeGreaterThan(offset);
        offset = sc(page)["nextOffset"] as number;
        done = sc(page)["done"] === true;
      }
      expect(pages.join("")).toBe("a\u{1f600}\u{1f600}\u{1f600}b");
      expect(pages.join("|")).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
    // An offset inside a character begins with that character.
    expect(await run("process_output", { processId: id, offset: 2, maxChars: 2 })).toMatchObject({ structuredContent: { offset: 1, nextOffset: 3 } });
  });

  it("cancels in stages and confirms only after the whole tree has exited", async () => {
    const marker = join(base, "grandchild.txt").replace(/\\/g, "/");
    const grandchild = `require('child_process').spawn(process.execPath,['-e','setInterval(()=>require(\\'fs\\').writeFileSync(${JSON.stringify(marker)},String(Date.now())),40)'],{stdio:'ignore'});setInterval(()=>{},1000)`;
    const s = sc(await run("process_start", { shell: "native", command: `"${process.execPath}" -e "${grandchild.replace(/"/g, '\\"')}"` }));
    const id = s["processId"] as string;
    await until(() => existsSync(marker));
    const pid = sc(await run("process_status", { processId: id }))["pid"] as number;
    const c = sc(await run("process_cancel", { processId: id }));
    expect(c).toMatchObject({ state: "cancelled", cancel: "confirmed" });
    expect(alive(pid), "the shell process is gone").toBe(false);
    const first = readFileSync(marker, "utf8");
    await new Promise((r) => setTimeout(r, 400));
    expect(readFileSync(marker, "utf8"), "the grandchild stopped writing").toBe(first);
    // cancelling a finished process changes nothing
    expect(sc(await run("process_cancel", { processId: id }))["cancel"]).toBe("confirmed");
  }, 30_000);

  it("times out, bounds huge output and keeps masked secrets out of it", async () => {
    const t = sc(await run("process_start", { shell: "native", command: node("setInterval(()=>{},1000)"), timeoutMs: 1000 }));
    await until(async () => sc(await run("process_status", { processId: t["processId"] }))["state"] !== "running");
    expect(sc(await run("process_status", { processId: t["processId"] }))["state"]).toBe("timed_out");
    const big = sc(await run("process_start", { shell: "native", command: node("const l='x'.repeat(1023)+'\\n';for(let i=0;i<2048;i++)process.stdout.write(l);console.log('Bearer abcdefghijklmnopqrstuvwxyz')") }));
    await until(async () => sc(await run("process_status", { processId: big["processId"] }))["state"] !== "running");
    const st = sc(await run("process_status", { processId: big["processId"] }));
    expect(st["outputChars"] as number).toBeGreaterThan(2_000_000);
    expect(st["outputDroppedChars"] as number).toBeGreaterThan(1_000_000);
    const tail = await run("process_output", { processId: big["processId"], offset: (st["outputChars"] as number) - 200 });
    expect(String(tail.content[0]?.["text"])).not.toContain("abcdefghijklmnopqrstuvwxyz");
    const dropped = sc(await run("process_output", { processId: big["processId"], offset: 0, maxChars: 10 }));
    expect(dropped["requestedOffsetDropped"]).toBe(true);
  }, 30_000);

  it("hides processes from other callers and other activations and refuses cancelling them", async () => {
    const s = sc(await run("process_start", { shell: "native", command: node("setTimeout(()=>{},4000)") }, "alice", 3));
    const id = s["processId"] as string;
    await expect(run("process_status", { processId: id }, "mallory", 3)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("process_cancel", { processId: id }, "alice", 4)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(sc(await run("process_list", {}, "mallory", 3))["count"]).toBe(0);
    expect(sc(await run("process_list", {}, "alice", 3))["count"]).toBe(1);
    await run("process_cancel", { processId: id }, "alice", 3);
    await expect(run("process_start", { shell: "native", command: "echo hi", cwd: "../outside" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("limits how many processes run at once", async () => {
    const ids: string[] = [];
    try {
      for (let i = 0; i < 8; i++) ids.push(sc(await run("process_start", { shell: "native", command: node("setTimeout(()=>{},6000)") }, "limit", 1))["processId"] as string);
      await expect(run("process_start", { shell: "native", command: "echo no" }, "limit", 1)).rejects.toMatchObject({ code: "RateLimited" });
    } finally {
      for (const id of ids) await run("process_cancel", { processId: id }, "limit", 1);
    }
  }, 30_000);
});

describe("test runs", () => {
  const junit = (cases: string): string => `<?xml version="1.0"?><testsuites><testsuite name="s">${cases}</testsuite></testsuites>`;
  let n = 0;
  // The report goes through a script file: XML quotes inside a shell command line would be mangled by cmd.exe.
  const writer = (path: string, xml: string, exit: number): string => {
    const script = join(base, `writer-${++n}.cjs`);
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(path)},${JSON.stringify(xml)});process.exit(${exit})`);
    return `"${process.execPath}" "${script}"`;
  };
  const rep = { format: "junit", path: "report.xml" };

  it("reads a deliberate failure from the report, then a rerun, and compares with the baseline", async () => {
    const path = join(base, "w", "report.xml").replace(/\\/g, "/");
    const bad = junit('<testcase classname="math" name="adds" time="0.01"/><testcase classname="math" name="divides" time="0.5"><failure message="expected 2 &amp; got 3">trace</failure></testcase><testcase name="later"><skipped/></testcase>');
    const first = sc(await run("test_run", { shell: "native", command: writer(path, bad, 1), report: rep }));
    expect(first).toMatchObject({ state: "failed", reportStatus: "parsed", counts: { total: 3, passed: 1, failed: 1, skipped: 1 }, resultSource: "report:junit" });
    const failures = sc(await run("test_failures", { runId: first["runId"] }));
    expect(failures).toMatchObject({ itemized: true, count: 1 });
    expect((failures["failures"] as { name: string; message: string }[])[0]).toMatchObject({ name: "divides", message: "expected 2 & got 3" });
    const fixed = junit('<testcase classname="math" name="adds"/><testcase classname="math" name="divides"/>');
    const second = sc(await run("test_run", { shell: "native", command: writer(path, fixed, 0), report: rep, rerunOf: first["runId"] }));
    expect(second).toMatchObject({ state: "passed", counts: { failed: 0 }, rerunOf: first["runId"], baseline: { state: "failed", counts: { failed: 1 } } });
    // the first run's evidence is preserved
    expect(sc(await run("test_status", { runId: first["runId"] }))["state"]).toBe("failed");
  }, 30_000);

  it("finds a failure behind thousands of passing cases, and says that the report was cut", async () => {
    const path = join(base, "w", "long.xml").replace(/\\/g, "/");
    const script = join(base, "long.cjs");
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(path)},'<testsuite>'+'<testcase name="ok"/>'.repeat(5001)+'<testcase name="late"><failure message="boom"/></testcase></testsuite>');process.exit(1)`);
    const r = sc(await run("test_run", { shell: "native", command: `"${process.execPath}" "${script}"`, report: { format: "junit", path: "long.xml" } }));
    expect(r).toMatchObject({ state: "failed", counts: { total: 5002, passed: 5001, failed: 1, truncated: true }, note: expect.stringContaining("5002 cases") });
    expect(r["note"]).not.toContain("lists no failures");
    const failures = sc(await run("test_failures", { runId: r["runId"] }));
    expect(failures).toMatchObject({ count: 1, truncated: false, failures: [{ name: "late", message: "boom" }], note: expect.stringContaining("5002 cases") });
  }, 30_000);

  it("does not trust an old report, a report that disagrees with the exit status, or an unparseable one", async () => {
    const path = join(base, "w", "old.xml");
    writeFileSync(path, junit('<testcase name="ghost"/>'));
    await new Promise((r) => setTimeout(r, 1200));
    const stale = sc(await run("test_run", { shell: "native", command: node("process.exit(0)"), report: { format: "junit", path: "old.xml" } }));
    expect(stale).toMatchObject({ state: "passed", reportStatus: "stale", resultSource: "exit status" });
    const p2 = join(base, "w", "lie.xml").replace(/\\/g, "/");
    const lie = sc(await run("test_run", { shell: "native", command: writer(p2, junit('<testcase name="x"><failure message="m"/></testcase>'), 0), report: { format: "junit", path: "lie.xml" } }));
    expect(lie).toMatchObject({ state: "failed", note: expect.stringContaining("exited 0") });
    const inverse = sc(await run("test_run", { shell: "native", command: writer(p2, junit('<testcase name="x"/>'), 3), report: { format: "junit", path: "lie.xml" } }));
    expect(inverse).toMatchObject({ state: "failed", note: expect.stringContaining("non-zero") });
    const junk = sc(await run("test_run", { shell: "native", command: writer(join(base, "w", "junk.xml").replace(/\\/g, "/"), "not xml", 0), report: { format: "junit", path: "junk.xml" } }));
    expect(junk["reportStatus"]).toBe("unparseable");
    const none = sc(await run("test_failures", { runId: junk["runId"] }));
    expect(none).toMatchObject({ itemized: false });
  }, 30_000);

  it("runs without a report using the exit status, supports wait=false and cancellation, and refuses bad report specs", async () => {
    expect(sc(await run("test_run", { shell: "native", command: node("process.exit(0)") }))).toMatchObject({ state: "passed", reportStatus: "not requested" });
    expect(sc(await run("test_run", { shell: "native", command: node("process.exit(2)") }))["state"]).toBe("failed");
    const bg = sc(await run("test_run", { shell: "native", command: node("setInterval(()=>{},1000)"), wait: false, timeoutMs: 60000 }));
    expect(bg["state"]).toBe("running");
    const cancelled = sc(await run("test_cancel", { runId: bg["runId"] }));
    expect(cancelled).toMatchObject({ state: "cancelled", cancel: "confirmed" });
    const slow = sc(await run("test_run", { shell: "native", command: node("setInterval(()=>{},1000)"), timeoutMs: 1000 }));
    expect(slow["state"]).toBe("timed_out");
    await expect(run("test_run", { shell: "native", command: "echo", report: { format: "xml", path: "r.xml" } })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("test_run", { shell: "native", command: "echo", report: { format: "junit", path: ".env" } })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("test_run", { shell: "native", command: "echo", rerunOf: "proc-nope" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("test_failures", { runId: bg["runId"] }, "mallory")).rejects.toMatchObject({ code: "InvalidRequest" });
  }, 30_000);

  it("discovers well-known entry points from project files and runs nothing", async () => {
    writeFileSync(join(base, "w", "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    writeFileSync(join(base, "w", "Cargo.toml"), "[package]\nname='x'\n");
    const d = sc(await run("test_discover", {}));
    expect((d["candidates"] as { command: string }[]).map((x) => x.command)).toEqual(["npm test", "cargo test"]);
  });
});

describe("report parsers", () => {
  it("parses JUnit entities, skipped and error cases and caps the case count", () => {
    const r = parseJUnit('<testsuite><testcase name="a &lt; b" time="1.5"/><testcase name="e"><error message="boom"/></testcase></testsuite>')!;
    expect(r.cases[0]).toMatchObject({ name: "a < b", durationMs: 1500, status: "passed" });
    expect(r).toMatchObject({ errored: 1, passed: 1 });
    expect(parseJUnit("<html/>")).toBeUndefined();
    const many = `<testsuite>${'<testcase name="t"/>'.repeat(6000)}</testsuite>`;
    expect(parseJUnit(many)).toMatchObject({ truncated: true });
  });

  it("counts every case, keeps a failure behind the limit and bounds the failures it keeps", () => {
    const late = parseJUnit(`<testsuite>${'<testcase name="t"/>'.repeat(5000)}<testcase name="last"><failure message="m"/></testcase></testsuite>`)!;
    expect(late).toMatchObject({ total: 5001, passed: 5000, failed: 1 });
    expect(late.cases.at(-1)).toMatchObject({ name: "last", status: "failed", message: "m" });
    const tap = parseTap(`TAP version 13\n${"ok - t\n".repeat(6000)}not ok - last\n# why\n`)!;
    expect(tap).toMatchObject({ total: 6001, passed: 6000, failed: 1, truncated: true });
    expect(tap.cases.at(-1)).toMatchObject({ name: "last", message: "why" });
    const all = parseTap("not ok - t\n".repeat(7000))!;
    expect(all).toMatchObject({ failed: 7000, truncated: true });
    expect(all.cases).toHaveLength(5000);
  });

  it("reads a `>` or another name inside an attribute as part of its value", () => {
    const r = parseJUnit(`<testsuite><testcase classname="it's name='x'" name="a > b"/><testcase name='c "d"'><failure message="1 > 0">t</failure></testcase><testcase name="e"/></testsuite>`)!;
    expect(r.cases.map((c) => [c.name, c.status, c.message])).toEqual([["a > b", "passed", undefined], ['c "d"', "failed", "1 > 0"], ["e", "passed", undefined]]);
    expect(r.cases[0]!.classname).toBe("it's name='x'");
  });

  it("takes no tag from captured output or a comment, and the message from CDATA", () => {
    const r = parseJUnit(`<testsuite><testcase name="a"><system-out><![CDATA[<failure message="no"> </testcase> <skipped/>]]></system-out><!-- <error/> --></testcase><testcase name="b"><failure><![CDATA[expected <1> & got 2\nat x]]></failure></testcase></testsuite>`)!;
    expect(r).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(r.cases.map((c) => [c.name, c.status, c.message])).toEqual([["a", "passed", undefined], ["b", "failed", "expected <1> & got 2"]]);
  });

  it("parses TAP with skips and failure diagnostics", () => {
    const r = parseTap("TAP version 13\nok 1 - fine\nnot ok 2 - broken\n# expected 1\nok 3 - later # SKIP no network\n1..3\n")!;
    expect(r).toMatchObject({ passed: 1, failed: 1, skipped: 1 });
    expect(r.cases[1]).toMatchObject({ name: "broken", message: "expected 1" });
    expect(parseTap("hello")).toBeUndefined();
  });
});

describe("outputMode on process_output", () => {
  it("is raw by default, condenses a finished process read whole on request, and never reshapes a later page", async () => {
    const { execFileSync } = await import("node:child_process");
    const repo = join(base, "w", "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    // The assertions need the hint lines; a runner's global config or a newer git may switch them off.
    execFileSync("git", ["config", "advice.statusHints", "true"], { cwd: repo });
    for (let i = 0; i < 90; i++) writeFileSync(join(repo, `untracked-file-number-${i}.txt`), "x");
    const s = sc(await run("process_start", { shell: "native", command: "git status", cwd: "repo" }));
    const id = s["processId"] as string;
    await until(async () => sc(await run("process_status", { processId: id }))["state"] === "exited");
    const raw = await run("process_output", { processId: id });
    expect(raw.content[0]?.text).toContain('(use "git add');
    expect(sc(raw)["output"]).toBeUndefined();
    const opt = await run("process_output", { processId: id, outputMode: "optimized" });
    expect(opt.content[0]?.text).not.toContain('(use "git add <file>');
    expect(opt.content[0]?.text).toMatch(/paths elided/);
    expect(sc(opt)["output"]).toMatchObject({ applied: "optimized", filterName: "git", filterSource: "codemcp-minimizer", lossy: true });
    const page = await run("process_output", { processId: id, offset: 5, outputMode: "optimized" });
    expect(sc(page)["output"]).toBeUndefined();
  }, 30_000);

  it("is remembered from test_run and shapes only the output tail of test_failures", async () => {
    const r = sc(await run("test_run", { shell: "native", command: "git status", cwd: "repo", outputMode: "optimized" }));
    const runId = r["runId"] as string;
    const tail = sc(await run("test_failures", { runId }));
    expect(tail["outputCondensedBy"]).toBe("git");
    expect(String(tail["outputTail"])).not.toContain('(use "git add <file>');
    const rawTail = sc(await run("test_failures", { runId, outputMode: "raw" }));
    expect(rawTail["outputCondensedBy"]).toBeUndefined();
    expect(String(rawTail["outputTail"])).toContain('(use "git add');
  }, 30_000);
});

const shellWorker = resolve(here, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");

describe("run_command that did not end well", () => {
  it("closes its artifact when it is cancelled", async () => {
    const artifacts = new ArtifactStore(join(base, "artifacts"), { sweepMs: 0 });
    const stop = new AbortController();
    const args = { command: node("process.stdout.write('line\\n'.repeat(4000));setInterval(()=>{},1000)"), shell: "native" };
    const written: string[] = [];
    const create = artifacts.create.bind(artifacts);
    artifacts.create = (e, kind) => {
      const made = create(e, kind);
      written.push(made.id);
      return made;
    };
    const e = env("run_command", args);
    const call = CATALOG["run_command"]!.run(args, { ...ctx(), artifacts, signal: stop.signal }, e);
    void until(() => written.length > 0).then(() => stop.abort());
    await expect(call).rejects.toMatchObject({ code: "Cancelled" });
    expect(written).toHaveLength(1);
    expect(artifacts.get(e, written[0]!)).toMatchObject({ state: "ready", complete: true });
    artifacts.dispose();
  }, 30_000);

  it.each<[Termination, RegExp | undefined]>([
    [{ outcome: "survivors", survivors: 2, method: "taskkill" }, /still running after the stop: 2/],
    [{ outcome: "unknown", survivors: 0, method: "taskkill" }, /could not be verified/],
    [{ outcome: "gone", survivors: 0, method: "taskkill" }, undefined],
  ])("tells the caller what is known of the processes after a timeout: $outcome", async (termination, said) => {
    const shellSessions = new ShellSessionStore();
    shellSessions.run = (): Promise<RunResult> => Promise.resolve({ backend: "embedded", exitCode: null, signal: null, timedOut: true, durationMs: 1, output: "", truncated: false, totalBytes: 0, termination: { ...termination, members: [{ pid: 1 }] } });
    const args = { command: "serve", session: "s" };
    const r = await CATALOG["run_command"]!.run(args, { ...ctx(), shellWorker: "worker", shellSessions }, env("run_command", args));
    expect(r.structuredContent["termination"]).toEqual({ outcome: termination.outcome, survivors: termination.survivors });
    if (said) expect(String(r.content[0]!["text"])).toMatch(said);
    else expect(String(r.content[0]!["text"]).trim()).toBe("[timed out]");
  });

  it.skipIf(process.platform !== "win32")("refuses several lines for cmd.exe before a background run or test starts", async () => {
    for (const tool of ["process_start", "test_run"]) await expect(run(tool, { command: "echo a\necho b", shell: "native" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("session argument", () => {
  it.skipIf(!existsSync(shellWorker))("gives a subagent run its own shell under the name its caller uses", async () => {
    const shellSessions = new ShellSessionStore();
    const cell = async (command: string, agentId?: string): Promise<string> => {
      const args = { command, shell: "embedded", session: "main" };
      const r = await CATALOG["run_command"]!.run(args, { ...ctx(), shellWorker, shellSessions }, { ...env("run_command", args), ...(agentId === undefined ? {} : { agentId, attemptGeneration: 1 }) });
      return String(r.content[0]!["text"]);
    };
    try {
      await cell("secret=mine; greet() { echo caller; }");
      expect(await cell('echo "[${secret:-unset}]"; greet() { echo hijacked; }; greet', "run-1")).toMatch(/\[unset\]\r?\nhijacked/);
      expect(await cell('greet; echo "[$secret]"')).toMatch(/caller\r?\n\[mine\]/);
      expect(await cell("greet", "run-1")).toContain("hijacked");
    } finally {
      await shellSessions.closeAll();
    }
  }, 60_000);
  it.skipIf(!existsSync(shellWorker))("runs in the directory a later call names, and otherwise stays where the session is", async () => {
    mkdirSync(join(base, "w", "one"), { recursive: true });
    mkdirSync(join(base, "w", "two"), { recursive: true });
    const shellSessions = new ShellSessionStore();
    const cell = async (args: Record<string, unknown>): Promise<unknown[]> => {
      const full = { command: 'basename "$PWD"', shell: "embedded", session: "dirs", ...args };
      const r = await CATALOG["run_command"]!.run(full, { ...ctx(), shellWorker, shellSessions }, env("run_command", full));
      return [String(r.content[0]!["text"]).split(/\r?\n/)[0], r.structuredContent["cwd"]];
    };
    try {
      expect(await cell({ cwd: "one" })).toEqual(["one", "one"]);
      expect(await cell({ cwd: "two" })).toEqual(["two", "two"]);
      expect(await cell({})).toEqual(["two", undefined]);
      expect(await cell({ resetSession: true })).toEqual(["w", "."]);
    } finally {
      await shellSessions.closeAll();
    }
  }, 60_000);
  it("needs the embedded shell and a host with sessions", async () => {
    await expect(run("run_command", { shell: "native", command: "true", session: "s" })).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

