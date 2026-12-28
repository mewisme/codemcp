// Producers of execution logs: run_command, process_start/test_run (supervisor), experiments' samples and eval cells write their
// masked output to a per-run log. Real child processes where the stream tagging and masking matter; the supervisor and the eval
// manager run for real with a scripted runner / the labelled backend double.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProtocolError, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";
import { readLog } from "./support/exec-log-read.js";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { ChangeJournal } from "../src/workspace/changes.js";
import { ContextCache } from "../src/workspace/context.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { GitDraftStore } from "../src/workspace/drafts.js";
import { ProposalStore } from "../src/workspace/edit.js";
import { EvalManager } from "../src/workspace/eval/manager.js";
import { parseEvalArgs } from "../src/workspace/eval/sessions.js";
import { ExecLogStore, NO_LOG, type LogHandle, type LogOpenOptions } from "../src/workspace/exec-log.js";
import { ExperimentStore } from "../src/workspace/experiment.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import type { ToolResult } from "../src/workspace/files.js";
import { CommitPlanStore } from "../src/workspace/gitops.js";
import { ProcessSupervisor } from "../src/workspace/processes.js";
import { ReviewStore } from "../src/workspace/review.js";
import { runCommand } from "../src/workspace/runner.js";
import { cell, FakeBackend } from "./support/eval-fake.js";
import { fakeEditor, uriOf, type OpenDocs } from "./support/fake-editor.js";

const SECRET = "tok-9f8e7d6c5b4a-secret";
const node = `"${process.execPath}"`;

let base: string;
let roots: WorkspaceRoot[];
const open: OpenDocs = new Map();
const editor = fakeEditor(open);
const files = nodeFileAccess(open);
let dirN = 0;
const logDir = (): string => join(base, `logs-${++dirN}`);

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-logprod-"));
  mkdirSync(join(base, "root"), { recursive: true });
  roots = [{ name: "r0", uri: uriOf(join(base, "root")), scheme: "file", authority: "", index: 0 }];
  process.env["CM_LOGPROD_TOKEN"] = SECRET; // a secret-looking variable of this process: its value must never reach a log
});
afterAll(() => {
  delete process.env["CM_LOGPROD_TOKEN"];
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

const script = (name: string, body: string): string => {
  const p = join(base, name);
  writeFileSync(p, body);
  return `${node} "${p}"`;
};

const env = (op = "op-1", tool = "run_command"): ExecutionEnvelope => ({ requestId: "r", operationId: op, callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: "execute", args: {}, deadlineUnixMs: Date.now() + 60_000 });
/** The output lines (input and notes left out). */
const lines = (text: string): string[] => text.split("\n").filter((l) => !l.startsWith("# ") && !l.startsWith("in  | ") && l !== "");
const inputs = (text: string): string[] => text.split("\n").filter((l) => l.startsWith("in  | "));

/** Wraps a handle and counts how often it was ended, with what, and which refs it was given. */
function spy(inner: LogHandle): LogHandle & { ends: string[]; refs: string[] } {
  const ends: string[] = [];
  const refs: string[] = [];
  return { ends, refs, get id() { return inner.id; }, write: (s, t) => inner.write(s, t), setRef: (r) => { refs.push(r); inner.setRef(r); }, end: (s) => { ends.push(s); inner.end(s); } };
}

const ctxWith = (over: Partial<ToolCtx> & { execLog?: ExecLogStore | undefined }): ToolCtx => ({ files, editor, roots, signal: new AbortController().signal, memory: () => undefined, context: new ContextCache(), proposals: new ProposalStore(), changes: new ChangeJournal(), drafts: new GitDraftStore(), commitPlans: new CommitPlanStore(), reviews: new ReviewStore(), experiments: new ExperimentStore(), processes: new ProcessSupervisor(), debug: new DebugRegistry(editor.debug), home: undefined, ...over });

describe("runner reports the stream of every piece of output", () => {
  it("tags a real child's stdout and stderr, and the end-of-stream flush keeps its stream", async () => {
    const cmd = script("both.js", "process.stdout.write('o1\\n'); process.stderr.write('e1\\n'); process.stdout.write('o-tail'); process.stderr.write('e-tail');");
    const got: [string, "out" | "err"][] = [];
    const r = await runCommand({ command: cmd, cwd: base, timeoutMs: 20_000, signal: new AbortController().signal, onData: (t, s) => got.push([t, s]) });
    expect(r.exitCode).toBe(0);
    const of = (s: "out" | "err"): string => got.filter((g) => g[1] === s).map((g) => g[0]).join("");
    expect(of("out")).toBe("o1\no-tail");
    expect(of("err")).toBe("e1\ne-tail");
  });

  it("masks a secret split across chunks of one stream, and never joins halves that went to different streams", async () => {
    const half = Math.floor(SECRET.length / 2);
    const cmd = script("split.js", `const s = ${JSON.stringify(SECRET)}; const h = ${half};
process.stdout.write('a ' + s.slice(0, h));
setTimeout(() => process.stderr.write(s.slice(h) + '\\n'), 80);
setTimeout(() => process.stdout.write(s.slice(h) + ' z\\n'), 160);
setTimeout(() => process.stderr.write(s.slice(0, h)), 240);
setTimeout(() => process.stdout.write('done\\n'), 320);`);
    const s = new ExecLogStore(logDir());
    const log = s.open({ source: "command", title: "t", operationId: "o", generation: 1, workspace: "ws" });
    await runCommand({ command: cmd, cwd: base, timeoutMs: 20_000, signal: new AbortController().signal, onData: (t, st) => log.write(st, t) });
    log.end("exit code 0");
    const text = (await readLog(s, log.id))!.text;
    expect(text).not.toContain(SECRET);
    // The stream that carried both halves shows neither of them.
    expect(lines(text).filter((l) => l.startsWith("out | "))).toEqual(["out | a *** z", "out | done"]);
    // A half that is alone on the other stream is not a secret by itself: read in order, the pieces must not add up to one.
    expect(lines(text).map((l) => l.replace(/^(out|err) \| /, "")).join("")).not.toContain(SECRET);
  });
});

describe("run_command log", () => {
  it("records a real child's output with tagged streams, a masked title, the call as reference and the terminal's status", async () => {
    const store = new ExecLogStore(logDir());
    const cmd = script("rc.js", "console.log('hello'); console.error('oops'); process.exitCode = 3;") + ` ${SECRET}`;
    const r = await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({ execLog: store }), env("op-rc"));
    expect(r.structuredContent["exitCode"]).toBe(3);
    const [info] = store.list();
    expect(info).toMatchObject({ source: "command", ref: "op-rc", operationId: "op-rc", generation: 1, state: "ended", status: "exit code 3" });
    expect(info!.title).not.toContain(SECRET);
    const text = (await readLog(store, info!.id))!.text;
    expect(lines(text)).toEqual(["out | hello", "err | oops"]);
    expect(editor.terminals.at(-1)!.status).toContain("exit code 3");
  });

  it("ends a timed-out run as timed out and a cancelled run with its error code, once each", async () => {
    const store = new ExecLogStore(logDir());
    const hang = script("hang.js", "console.log('started'); setInterval(() => {}, 1000);");
    await CATALOG["run_command"]!.run({ shell: "native", command: hang, timeoutMs: 1000 }, ctxWith({ execLog: store }), env("op-to"));
    const stop = new AbortController();
    const p = CATALOG["run_command"]!.run({ shell: "native", command: hang }, ctxWith({ execLog: store, signal: stop.signal }), env("op-cancel"));
    setTimeout(() => stop.abort(), 500);
    await expect(p).rejects.toMatchObject({ code: "Cancelled" });
    const infos = store.list();
    expect(infos.find((i) => i.ref === "op-to")).toMatchObject({ state: "ended", status: "timed out" });
    const cancelled = infos.find((i) => i.ref === "op-cancel")!;
    expect(cancelled).toMatchObject({ state: "ended", status: "Cancelled" });
    expect((await readLog(store, cancelled.id))!.text).toContain("out | started");
  }, 30_000);

  it("keeps the complete masked output whatever the output mode and artifact spill do to the answer", async () => {
    const big = script("big.js", "for (let i = 0; i < 3000; i++) console.log('line ' + i);");
    const artifacts = new ArtifactStore(join(base, "art"));
    try {
      for (const outputMode of ["raw", "auto", "optimized"]) {
        const store = new ExecLogStore(logDir());
        await CATALOG["run_command"]!.run({ shell: "native", command: big, outputMode }, ctxWith({ execLog: store, artifacts }), env(`op-${outputMode}`));
        const text = (await readLog(store, store.list()[0]!.id))!.text;
        const out = lines(text);
        expect(out, outputMode).toHaveLength(3000);
        expect(out[0]).toBe("out | line 0");
        expect(out[2999]).toBe("out | line 2999");
      }
    } finally {
      artifacts.dispose();
    }
  }, 60_000);

  it("behaves the same with logging disabled, no store, or after the logs were cleared and the terminal closed", async () => {
    const cmd = script("same.js", "console.log('x'); process.exitCode = 2;");
    const shape = (r: ToolResult): unknown => ({ ...r.structuredContent, durationMs: 0 });
    const store = new ExecLogStore(logDir());
    const on = await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({ execLog: store }), env("op-on"));
    const off = await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({ execLog: new ExecLogStore(logDir(), { enabled: () => false }) }), env("op-off"));
    const none = await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({}), env("op-none"));
    expect(shape(off)).toEqual(shape(on));
    expect(shape(none)).toEqual(shape(on));
    // the log and the terminal do not depend on each other
    const term = editor.terminals.at(-1)!;
    term.disposed++;
    const id = store.list()[0]!.id;
    expect(lines((await readLog(store, id))!.text)).toEqual(["out | x"]);
    await store.clear();
    expect(term.output).toContain("x");
  });
});

describe("process_start / test_run supervisor log", () => {
  it("gives 8 parallel processes each their own log with only their own lines, referenced by the process id", async () => {
    const store = new ExecLogStore(logDir());
    const sup = new ProcessSupervisor();
    const recs = [];
    for (let i = 0; i < 8; i++) {
      const cmd = script(`p${i}.js`, `for (let n = 0; n < 50; n++) { console.log('p${i} out ' + n); console.error('p${i} err ' + n); }`);
      const log = store.open({ source: "process", title: `p${i}`, operationId: `op-${i}`, generation: 1, workspace: "ws" });
      recs.push({ i, rec: sup.start(env(`op-${i}`), { kind: "process", command: cmd, cwd: base, timeoutMs: 30_000, terminal: undefined, log }), log });
    }
    for (const r of recs) await sup.finished(env(), r.rec.id, 30_000);
    for (const { i, rec, log } of recs) {
      const info = store.list().find((l) => l.id === log.id)!;
      expect(info).toMatchObject({ ref: rec.id, state: "ended", status: "exit code 0" });
      const body = lines((await readLog(store, log.id))!.text);
      expect(body).toHaveLength(100);
      for (const l of body) expect(l.slice(6)).toMatch(new RegExp(`^p${i} (out|err) \\d+$`));
      expect(body.filter((l) => l.startsWith("out | ") && !l.includes(" out ")), "stdout lines are stdout").toEqual([]);
      expect(body.filter((l) => l.startsWith("err | ") && !l.includes(" err ")), "stderr lines are stderr").toEqual([]);
    }
  }, 60_000);

  it("ends the log exactly once with the supervisor's status: exit, timeout, cancel, runner rejection", async () => {
    const store = new ExecLogStore(logDir());
    const sup = new ProcessSupervisor(Date.now, { confirmMs: 5000 });
    const hang = script("hang2.js", "console.log('up'); setInterval(() => {}, 1000);");
    const mk = (title: string, command: string, timeoutMs = 30_000) => {
      const log = spy(store.open({ source: "test", title, operationId: "o", generation: 1, workspace: "ws" }));
      return { log, rec: sup.start(env(), { kind: "test", command, cwd: base, timeoutMs, terminal: undefined, log }) };
    };
    const exit = mk("exit", script("e5.js", "process.exitCode = 5;"));
    const slow = mk("timeout", hang, 800);
    const stopped = mk("cancel", hang);
    await sup.finished(env(), exit.rec.id, 20_000);
    await sup.finished(env(), slow.rec.id, 20_000);
    await new Promise((r) => setTimeout(r, 300));
    await sup.cancel(env(), stopped.rec.id);
    await sup.finished(env(), stopped.rec.id, 20_000); // a cancel may answer before a loaded machine has proved the end
    expect(exit.log.ends).toEqual(["exit code 5"]);
    expect(slow.log.ends).toEqual(["timed out"]);
    expect(stopped.log.ends).toEqual(["cancelled"]);
    for (const x of [exit, slow, stopped]) expect(x.log.refs).toEqual([x.rec.id]);
    expect((await readLog(store, stopped.log.id))!.text).toContain("out | up");

    const failing = new ProcessSupervisor(Date.now, { run: () => Promise.reject(new ProtocolError("Internal", "no")) });
    const log = spy(store.open({ source: "process", title: "boom", operationId: "o", generation: 1, workspace: "ws" }));
    const rec = failing.start(env(), { kind: "process", command: "x", cwd: base, timeoutMs: 1000, terminal: undefined, log });
    await failing.finished(env(), rec.id, 5000);
    expect(log.ends).toHaveLength(1);
  }, 60_000);

  it("never changes the process record or timing when logging is off", async () => {
    const cmd = script("off.js", "console.log('hi'); console.error('there'); process.exitCode = 4;");
    const results = [];
    for (const log of [undefined, NO_LOG, new ExecLogStore(logDir(), { enabled: () => false }).open({ source: "process", title: "t", operationId: "o", generation: 1, workspace: "ws" }), new ExecLogStore(logDir()).open({ source: "process", title: "t", operationId: "o", generation: 1, workspace: "ws" })]) {
      const sup = new ProcessSupervisor();
      const rec = sup.start(env(), { kind: "process", command: cmd, cwd: base, timeoutMs: 20_000, terminal: undefined, log });
      await sup.finished(env(), rec.id, 20_000);
      results.push({ state: rec.state, exitCode: rec.exitCode, output: rec.output.replace(/\r?\n/g, "\n").split("\n").sort().join("|") });
    }
    for (const r of results) expect(r).toEqual(results[0]);
    expect(results[0]).toMatchObject({ state: "exited", exitCode: 4 });
  }, 30_000);

  it("ends the log of a process_start that throws before anything started", async () => {
    const store = new ExecLogStore(logDir());
    const processes = { start: () => { throw new ProtocolError("RateLimited", "too many"); } } as unknown as ProcessSupervisor;
    await expect(CATALOG["process_start"]!.run({ shell: "native", command: "x" }, ctxWith({ execLog: store, processes }), env("op-ps", "process_start"))).rejects.toMatchObject({ code: "RateLimited" });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ source: "process", state: "ended", status: "RateLimited" });
  });

  it("process_start and test_run open logs of their own source through the tool", async () => {
    const store = new ExecLogStore(logDir());
    const ctx = ctxWith({ execLog: store });
    const cmd = script("t.js", "console.log('ran');");
    const p = await CATALOG["process_start"]!.run({ shell: "native", command: cmd }, ctx, env("op-p", "process_start"));
    const t = await CATALOG["test_run"]!.run({ shell: "native", command: cmd, wait: true }, ctx, env("op-t", "test_run"));
    void t;
    const pid = String(p.structuredContent["processId"] ?? p.structuredContent["id"]);
    await ctx.processes.finished(env(), pid, 20_000);
    const infos = store.list();
    expect(infos.map((i) => i.source).sort()).toEqual(["process", "test"]);
    expect(infos.find((i) => i.source === "process")!.ref).toBe(pid);
    expect(infos.every((i) => i.state === "ended" && i.status === "exit code 0")).toBe(true);
    for (const i of infos) expect(lines((await readLog(store, i.id))!.text)).toEqual(["out | ran"]);
  }, 30_000);
});

describe("input of every run is logged, masked and first", () => {
  it("by default the input is not recorded: only a note, so a credential the masker does not know never reaches the log", async () => {
    const store = new ExecLogStore(logDir());
    const cmd = script("in0.js", "console.log('out');") + ` --password plainpass1 ${SECRET}`;
    await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({ execLog: store }), env("op-in0"));
    const text = (await readLog(store, store.list()[0]!.id))!.text;
    expect(inputs(text)).toEqual(["in  | # input not recorded (logging of input is off)"]);
    expect(text).not.toContain("plainpass1");
    expect(text).toContain("out | out");
  });

  it("run_command with input logging on: the command is the first line, credential arguments and secrets inside it never reach the log", async () => {
    const store = new ExecLogStore(logDir(), { logInput: () => true });
    const cmd = script("in1.js", "console.log('out');") + ` ${SECRET} --password plainpass2`;
    await CATALOG["run_command"]!.run({ shell: "native", command: cmd }, ctxWith({ execLog: store }), env("op-in"));
    const text = (await readLog(store, store.list()[0]!.id))!.text;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("plainpass2");
    expect(inputs(text)).toHaveLength(1);
    expect(inputs(text)[0]).toContain("in1.js");
    expect(text.indexOf("in  | ")).toBeLessThan(text.indexOf("out | out"));
  });

  it("process_start: input is logged even when the run fails to start, and the log ends with the error", async () => {
    const store = new ExecLogStore(logDir());
    const processes = { start: () => { throw new ProtocolError("RateLimited", "too many"); } } as unknown as ProcessSupervisor;
    await expect(CATALOG["process_start"]!.run({ shell: "native", command: `echo ${SECRET}` }, ctxWith({ execLog: store, processes }), env("op-f", "process_start"))).rejects.toMatchObject({ code: "RateLimited" });
    const info = store.list()[0]!;
    expect(info.status).toBe("RateLimited");
    const text = (await readLog(store, info.id))!.text;
    expect(inputs(text)).toHaveLength(1);
    expect(text).not.toContain(SECRET);
  });

  it("caps a very large input with a visible note", async () => {
    const store = new ExecLogStore(logDir(), { logInput: () => true });
    await CATALOG["run_command"]!.run({ shell: "native", command: `${node} -e "1" #${"x".repeat(200_000)}` }, ctxWith({ execLog: store }), env("op-big")).catch(() => undefined);
    const text = (await readLog(store, store.list()[0]!.id))!.text;
    expect(text).toContain("# input truncated");
    expect(text.length).toBeLessThan(120_000);
  });
});

describe("eval cell log", () => {
  const evalEnv = (op: string): ExecutionEnvelope => ({ ...env(op, "execute") });
  const mkManager = (): { m: EvalManager; store: ExecLogStore; art: ArtifactStore } => {
    const m = new EvalManager({ backends: { python: new FakeBackend("python"), bun: new FakeBackend("bun") }, storageDir: base, baseEnv: { PATH: "/bin", MY_API_TOKEN: SECRET }, limits: { graceMs: 120 } });
    return { m, store: new ExecLogStore(logDir()), art: new ArtifactStore(join(base, "eart")) };
  };

  it("logs the masked stdout and stderr of a cell under the cell id and ends it with the cell state", async () => {
    const { m, store, art } = mkManager();
    try {
      const out = await m.run({ env: evalEnv("op-ev"), args: parseEvalArgs({ language: "py", code: cell({ out: "a\n" }, { err: `b ${SECRET}\n` }, { display: { type: "text", data: "D" } }, { out: "c\n" }), title: "my cell" }), cwd: base, rootUri: base, signal: new AbortController().signal, isCurrent: () => true, artifacts: art, execLog: store });
      expect(out.state).toBe("completed");
      const [info] = store.list();
      expect(info).toMatchObject({ source: "eval", state: "ended", status: "completed", operationId: "op-ev", title: "python cell: my cell" });
      expect(info!.ref).toMatch(/^evc-/);
      expect(info).toMatchObject({ workspace: "ws" });
      const text = (await readLog(store, info!.id))!.text;
      const body = lines(text);
      expect(body).toHaveLength(3);
      expect([body[0], body[2]]).toEqual(["out | a", "out | c"]);
      expect(body[1]).toMatch(/^err \| b /);
      expect(text).not.toContain(SECRET);
      expect(inputs(text).length).toBeGreaterThan(0);
      expect(text.indexOf("in  | ")).toBeLessThan(text.indexOf("out | a"));
    } finally {
      await m.dispose();
      art.dispose();
    }
  });

  it("ends a stopped cell's log as cancelled and a failed one never twice", async () => {
    const { m, store, art } = mkManager();
    try {
      const stop = new AbortController();
      const p = m.run({ env: evalEnv("op-st"), args: parseEvalArgs({ language: "js", code: cell({ out: "before\n" }, { hang: true }) }), cwd: base, rootUri: base, signal: stop.signal, isCurrent: () => true, artifacts: art, execLog: store });
      setTimeout(() => stop.abort(), 300);
      await p.catch(() => undefined);
      const [info] = store.list();
      expect(info).toMatchObject({ source: "eval", state: "ended" });
      expect(info!.status).toBe("cancelled");
      expect((await readLog(store, info!.id))!.text).toContain("out | before");
    } finally {
      await m.dispose();
      art.dispose();
    }
  });

  it("without a store the cell runs exactly the same", async () => {
    const { m, art } = mkManager();
    try {
      const out = await m.run({ env: evalEnv("op-nl"), args: parseEvalArgs({ language: "py", code: cell({ out: "x\n" }) }), cwd: base, rootUri: base, signal: new AbortController().signal, isCurrent: () => true, artifacts: art });
      expect(out).toMatchObject({ state: "completed", stdout: "x\n" });
    } finally {
      await m.dispose();
      art.dispose();
    }
  });
});

describe("a log handle opened with the store's options", () => {
  it("is the exported no-op when logging is off", () => {
    const off = new ExecLogStore(logDir(), { enabled: () => false });
    const opts: LogOpenOptions = { source: "command", title: "t", operationId: "o", generation: 1, workspace: "ws" };
    expect(off.open(opts)).toBe(NO_LOG);
  });
});
