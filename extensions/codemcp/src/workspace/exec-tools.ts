import { ProtocolError, charBoundary, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { resolveCwd, rootFsPath } from "./cwd.js";
import { sourceRevisionOf } from "./gitops.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { requireRootIndex, rootIndexOf } from "./roots.js";
import { displayCommand, secretValues } from "./redact.js";
import { assertOneLineForCmd, nativeShell, writeLogInput } from "./runner.js";
import { NO_LOG } from "./exec-log.js";
import { describeProcess, type ProcessRecord } from "./processes.js";
import { optimizeOutput, type OutputMode } from "./output-intel.js";
import { MAX_CASES, MAX_REPORT_BYTES, parseReport, type ParsedReport, type TestCase } from "./testreport.js";

type Args = Record<string, unknown>;
const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });
const num = (a: Args, k: string, d: number): number => (typeof a[k] === "number" ? (a[k] as number) : d);
const str = (a: Args, k: string): string | undefined => (typeof a[k] === "string" ? (a[k] as string) : undefined);

/**
 * The engine for the command text, chosen here before anything runs. `embedded` and `native` are explicit. Absent or `auto`
 * prefers the bundled bash engine; only a host without the shell worker falls back to the platform shells (`fallback`: PowerShell 7,
 * Windows PowerShell, cmd.exe on Windows).
 */
export function shellBackendOf(a: Args, workerAvailable: boolean): { backend: "native" | "embedded"; fallback: boolean } {
  const s = a["shell"];
  if (s === "embedded") return { backend: "embedded", fallback: false };
  if (s === "native") return { backend: "native", fallback: false };
  return workerAvailable ? { backend: "embedded", fallback: false } : { backend: "native", fallback: true };
}

/** How much of the last output a call that is still running shows. */
export const TAIL_CHARS = 4000;

/** The end of `output`, never cut inside a character. */
export function lastOutput(output: string): string {
  return output.length <= TAIL_CHARS ? output : output.slice(charBoundary(output, output.length - TAIL_CHARS));
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_WAIT_MS = 10 * 60_000;

/** Process pages stay raw unless the caller asks; `auto` and `optimized` are opt-in here. */
function outputModeOf(a: Args, fallback: OutputMode): OutputMode {
  const m = a["outputMode"];
  return m === "auto" || m === "raw" || m === "optimized" ? m : fallback;
}

function budgetOf(a: Args): { maxOutputTokens?: number } {
  return typeof a["maxOutputTokens"] === "number" ? { maxOutputTokens: a["maxOutputTokens"] } : {};
}

function supervisor(c: ToolCtx): NonNullable<ToolCtx["processes"]> {
  return c.processes;
}

async function start(a: Args, c: ToolCtx, env: ExecutionEnvelope, kind: "process" | "test", meta: Record<string, unknown>): Promise<ProcessRecord> {
  const idx = num(a, "root", 0);
  const dir = await resolveCwd(c.files, c.roots, idx, str(a, "cwd"));
  const command = str(a, "command") ?? "";
  const remaining = Math.max(1000, env.deadlineUnixMs - Date.now() - 2000);
  const timeoutMs = Math.min(num(a, "timeoutMs", DEFAULT_TIMEOUT_MS), 60 * 60_000);
  void remaining; // a background run outlives the call that started it; only a waiting call is bounded by the deadline
  const { backend, fallback } = shellBackendOf(a, c.shellWorker !== undefined);
  if (backend === "embedded" && !c.shellWorker) throw new ProtocolError("UnsupportedCapability", "the embedded shell is not available in this host; use shell: native");
  if (backend === "native") assertOneLineForCmd(command, nativeShell(fallback)); // refused here: a background run could only end as unknown
  const sink = c.editor.openTerminal(`CodeMCP ${kind}: ${displayCommand(command, 36)}`, { operationId: env.operationId, callerId: env.callerId, generation: env.activationGeneration });
  const log = c.execLog?.open({ source: kind, title: displayCommand(command, 160), operationId: env.operationId, generation: env.activationGeneration, workspace: env.workspaceIdentity }) ?? NO_LOG;
  writeLogInput(log, command, secretValues(process.env));
  try {
    return supervisor(c).start(env, { kind, command, cwd: dir.cwd, timeoutMs, terminal: sink, log, spill: c.artifacts?.writer(env, kind), backend, fallback, workerBinary: c.shellWorker, meta: { ...meta, rootUri: c.roots[idx]!.uri, cwdRel: dir.rel, backend } });
  } catch (e) {
    log.end(e instanceof ProtocolError ? e.code : "failed"); // nothing started, so nothing else will end this log
    sink.dispose(); // nothing started, so nothing will ever finish this terminal
    throw e;
  }
}

/** `process_start`: runs a command in the background and returns its id. */
export async function processStart(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = await start(a, c, env, "process", {});
  return result({ ...describeProcess(r), cwd: r.meta["cwdRel"], root: rootIndexOf(c.roots, r.meta["rootUri"] as string) }, `Started ${r.id}. Poll process_status; read output with process_output; stop it with process_cancel.`);
}

export async function processStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = supervisor(c).get(env, str(a, "processId") ?? "");
  return result(describeProcess(r), `${r.id}: ${r.state}${r.cancel === "none" ? "" : ` (cancel ${r.cancel})`}`);
}

export async function processList(_a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const items = supervisor(c).list(env).map(describeProcess);
  return result({ count: items.length, processes: items }, items.length === 0 ? "No processes." : items.map((i) => `${String(i["processId"])}: ${String(i["state"])}`).join("\n"));
}

/** `process_output`: a page of the (masked, bounded) output, by absolute character offset. */
export async function processOutput(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = supervisor(c).get(env, str(a, "processId") ?? "");
  const offset = num(a, "offset", r.droppedChars);
  const max = Math.min(num(a, "maxChars", 20_000), 100_000);
  if (offset < 0 || offset > r.totalChars) throw new ProtocolError("InvalidRequest", `offset must be between 0 and ${r.totalChars}`);
  const start = charBoundary(r.output, Math.max(offset - r.droppedChars, 0));
  const end = charBoundary(r.output, start + max);
  // A page smaller than the next character still takes it whole, or the reader would never get past it.
  const text = r.output.slice(start, end > start || max < 1 ? end : start + 2);
  const from = start + r.droppedChars;
  const next = from + text.length;
  const mode = outputModeOf(a, "raw");
  // Only a finished process read whole (from the first kept character to the end) is condensed; pages stay raw and offset-based.
  const whole = r.state !== "running" && from === r.droppedChars && next >= r.totalChars && r.droppedChars === 0;
  const shaped = mode !== "raw" && whole ? optimizeOutput({ command: r.command, exitCode: r.exitCode, text, sourceComplete: true, outputMode: mode, rawReadable: true, minimize: c.minimize, ...budgetOf(a) }) : undefined;
  const condensed = shaped?.applied === "optimized" ? shaped : undefined;
  return result({ processId: r.id, offset: from, nextOffset: next, requestedOffsetDropped: offset < r.droppedChars, done: r.state !== "running" && next >= r.totalChars, state: r.state, totalChars: r.totalChars, droppedChars: r.droppedChars, ...(shaped ? { output: { requested: shaped.requested, applied: shaped.applied, filterSource: shaped.filterSource, ...(shaped.filterName ? { filterName: shaped.filterName } : {}), ...(shaped.reason ? { reason: shaped.reason } : {}), lossy: shaped.lossy, complete: shaped.complete, originalBytes: shaped.originalBytes, responseBytes: shaped.responseBytes } } : {}) }, condensed ? `${condensed.text}\n[output condensed by ${condensed.filterName ?? "a filter"}: ${condensed.originalBytes} -> ${condensed.responseBytes} bytes; read it raw with outputMode raw]` : text);
}

/** `process_cancel`: requests termination; `cancel` reports requested, signal_sent, confirmed or unknown. */
export async function processCancel(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = await supervisor(c).cancel(env, str(a, "processId") ?? "");
  return result(describeProcess(r), r.cancel === "confirmed" ? `${r.id} was stopped (confirmed).` : r.cancel === "unknown" ? `${r.id}: termination was requested but could not be confirmed; it may still be running.` : `${r.id}: ${r.state}`);
}

// ---- tests ---------------------------------------------------------------------------------------------------------

interface ReportSpec {
  format: "junit" | "tap";
  path: string;
  /** Modification time of the report before the run, or null when it did not exist. */
  mtimeBefore: number | null;
}

type ReportStatus = "not requested" | "missing" | "stale" | "unparseable" | "parsed";

interface Finalized {
  report: ParsedReport | undefined;
  status: ReportStatus;
}

async function readText(c: ToolCtx, rel: string, root: number): Promise<{ text: string; mtimeMs: number } | undefined> {
  try {
    const t = await resolveTarget(c.files, c.roots, rel, root, false);
    if (!t.exists) return undefined;
    const st = await c.files.stat(t.uri);
    if (st.kind !== "file" || st.size > MAX_REPORT_BYTES) return undefined;
    return { text: new TextDecoder().decode(await c.files.readDisk(t.uri)), mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
}

/** The report counts only when the command wrote it during this run: an old file left on disk proves nothing. */
async function finalize(c: ToolCtx, r: ProcessRecord): Promise<Finalized> {
  const cached = r.meta["finalized"] as Finalized | undefined;
  if (cached) return cached;
  const spec = r.meta["report"] as ReportSpec | undefined;
  let out: Finalized;
  if (!spec) out = { report: undefined, status: "not requested" };
  else {
    // The report is read from the folder the run started in, wherever it is listed now.
    const f = await readText(c, spec.path, requireRootIndex(c.roots, r.meta["rootUri"] as string));
    if (!f) out = { report: undefined, status: "missing" };
    else if (f.mtimeMs < r.startedAt - 1000 || (spec.mtimeBefore !== null && f.mtimeMs <= spec.mtimeBefore)) out = { report: undefined, status: "stale" };
    else {
      const parsed = parseReport(spec.format, f.text);
      out = parsed ? { report: parsed, status: "parsed" } : { report: undefined, status: "unparseable" };
    }
  }
  r.meta["finalized"] = out;
  return out;
}

type RunState = "running" | "passed" | "failed" | "timed_out" | "cancelled" | "errored";

function runState(r: ProcessRecord, f: Finalized | undefined): { state: RunState; note?: string } {
  if (r.state === "running") return { state: "running" };
  if (r.state === "cancelled") return { state: "cancelled" };
  if (r.state === "timed_out") return { state: "timed_out" };
  if (r.state === "unknown") return { state: "errored" };
  const failed = f?.report ? f.report.failed + f.report.errored > 0 : false;
  if (r.exitCode === 0 && failed) return { state: "failed", note: "the command exited 0 but its report lists failures" };
  if (r.exitCode !== 0 && f?.report && !failed) return { state: "failed", note: "the command exited non-zero although its report lists no failures" };
  return { state: r.exitCode === 0 ? "passed" : "failed" };
}

/** Says that a large report was cut, and that its counts were not. */
function cutNote(p: ParsedReport | undefined): string | undefined {
  return p?.truncated ? `the report has ${p.total} cases: all are counted, but at most ${MAX_CASES} failed and ${MAX_CASES} other cases are kept` : undefined;
}

function counts(p: ParsedReport | undefined): Record<string, unknown> | undefined {
  return p ? { total: p.total, passed: p.passed, failed: p.failed, errored: p.errored, skipped: p.skipped, truncated: p.truncated, format: p.format } : undefined;
}

async function describeRun(c: ToolCtx, env: ExecutionEnvelope, r: ProcessRecord): Promise<ToolResult> {
  const f = r.state === "running" ? undefined : await finalize(c, r);
  const { state, note: verdict } = runState(r, f);
  const note = [verdict, cutNote(f?.report)].filter((x) => x !== undefined).join("; ");
  const parent = typeof r.meta["rerunOf"] === "string" ? safeGet(c, env, r.meta["rerunOf"]) : undefined;
  const parentFinal = parent && parent.state !== "running" ? await finalize(c, parent) : undefined;
  const structured = {
    runId: r.id,
    state,
    ...(note ? { note } : {}),
    command: describeProcess(r)["command"],
    exitCode: r.exitCode,
    signal: r.signal,
    cancel: r.cancel,
    durationMs: (r.endedAt ?? Date.now()) - r.startedAt,
    reportStatus: f?.status ?? "pending",
    counts: counts(f?.report),
    ...(parent ? { rerunOf: parent.id, baseline: { state: runState(parent, parentFinal).state, counts: counts(parentFinal?.report) } } : {}),
    resultSource: f?.report ? `report:${f.report.format}` : "exit status",
  };
  const head = `${r.id}: ${state}${f?.report ? ` — ${f.report.passed} passed, ${f.report.failed + f.report.errored} failed, ${f.report.skipped} skipped` : ""}`;
  return result(structured, note ? `${head}\n${note}` : head);
}

function safeGet(c: ToolCtx, env: ExecutionEnvelope, id: string): ProcessRecord | undefined {
  try {
    return supervisor(c).get(env, id);
  } catch {
    return undefined;
  }
}

/** `test_run`: runs a test command in the background (or waits) and reads results from a report it wrote. */
export async function testRun(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const idx = num(a, "root", 0);
  const meta: Record<string, unknown> = {};
  const rep: unknown = a["report"];
  if (rep !== undefined) {
    if (typeof rep !== "object" || rep === null || !("format" in rep) || !("path" in rep) || (rep.format !== "junit" && rep.format !== "tap") || typeof rep.path !== "string") throw new ProtocolError("InvalidRequest", "report needs a format (junit or tap) and a path");
    if (isSensitivePath(splitRelative(rep.path))) throw new ProtocolError("InvalidRequest", "the report path is a credential file");
    const before = await readText(c, rep.path, idx);
    const t = await resolveTarget(c.files, c.roots, rep.path, idx, false);
    meta["report"] = { format: rep.format, path: t.rel, mtimeBefore: before?.mtimeMs ?? null } satisfies ReportSpec;
  }
  if (typeof a["rerunOf"] === "string") {
    supervisor(c).get(env, a["rerunOf"]); // must be this caller's run in this activation
    meta["rerunOf"] = a["rerunOf"];
  }
  // Bind the run to the working tree it starts on, so commit evidence can tell a passing run of THIS content from a stale one.
  const sourceTree = await sourceRevisionOf(c, rootFsPath(c.roots, idx));
  if (sourceTree !== undefined) meta["sourceTree"] = sourceTree;
  if (a["outputMode"] === "auto" || a["outputMode"] === "raw" || a["outputMode"] === "optimized") meta["outputMode"] = a["outputMode"];
  if (typeof a["maxOutputTokens"] === "number") meta["maxOutputTokens"] = a["maxOutputTokens"];
  const r = await start(a, c, env, "test", meta);
  if (a["wait"] === false) return result({ runId: r.id, state: "running" }, `Started test run ${r.id}. Poll test_status.`);
  c.live?.(() => lastOutput(r.output));
  const budget = Math.min(MAX_WAIT_MS, Math.max(1000, env.deadlineUnixMs - Date.now() - 3000));
  await supervisor(c).finished(env, r.id, budget);
  return describeRun(c, env, r);
}

export async function testStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  return describeRun(c, env, supervisor(c).get(env, str(a, "runId") ?? ""));
}

/** `test_failures`: the failed cases from the report, or the output tail when no report exists. */
export async function testFailures(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = supervisor(c).get(env, str(a, "runId") ?? "");
  if (r.state === "running") throw new ProtocolError("InvalidRequest", "the run is still in progress");
  const f = await finalize(c, r);
  const max = Math.min(num(a, "maxResults", 50), 500);
  if (!f.report) {
    // The tail is the last 4000 characters, so it is never the whole output: only a requested budget or `optimized` may shape it.
    const stored = r.meta["outputMode"];
    const mode = outputModeOf(a, stored === "auto" || stored === "raw" || stored === "optimized" ? stored : "raw");
    const budget = typeof a["maxOutputTokens"] === "number" ? { maxOutputTokens: a["maxOutputTokens"] } : typeof r.meta["maxOutputTokens"] === "number" ? { maxOutputTokens: r.meta["maxOutputTokens"] } : {};
    const whole = r.droppedChars === 0;
    const shaped = mode !== "raw" && whole ? optimizeOutput({ command: r.command, exitCode: r.exitCode, text: r.output, sourceComplete: true, outputMode: mode, rawReadable: true, minimize: c.minimize, ...budget }) : undefined;
    const tail = shaped?.applied === "optimized" ? shaped.text : r.output.slice(-4000);
    return result({ runId: r.id, itemized: false, reportStatus: f.status, failures: [], outputTail: tail, exitCode: r.exitCode, ...(shaped?.applied === "optimized" ? { outputCondensedBy: shaped.filterName } : {}) }, `No report: failures cannot be itemized (${f.status}). ${shaped?.applied === "optimized" ? "Condensed output" : "Last output"}:\n${tail}`);
  }
  const bad: TestCase[] = f.report.cases.filter((x) => x.status === "failed" || x.status === "error");
  const items = bad.slice(0, max);
  const count = f.report.failed + f.report.errored;
  const note = cutNote(f.report);
  const listed = items.length === 0 ? "No failed cases in the report." : items.map((x) => `✗ ${x.classname ? x.classname + " › " : ""}${x.name}${x.message ? `: ${x.message}` : ""}`).join("\n");
  return result({ runId: r.id, itemized: true, reportStatus: f.status, count, truncated: count > items.length, ...(note === undefined ? {} : { note }), failures: items }, note === undefined ? listed : `${listed}\n${note}`);
}

export async function testCancel(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const r = await supervisor(c).cancel(env, str(a, "runId") ?? "");
  return describeRun(c, env, r);
}

// ---- discovery -----------------------------------------------------------------------------------------------------

interface Candidate {
  command: string;
  source: string;
  filterHint?: string;
  reportHint?: string;
}

async function exists(c: ToolCtx, rel: string, root: number): Promise<boolean> {
  try {
    return (await resolveTarget(c.files, c.roots, rel, root, false)).exists;
  } catch {
    return false;
  }
}

/** `test_discover`: well-known test entry points of the project. They are suggestions the caller may run with test_run. */
export async function testDiscover(a: Args, c: ToolCtx): Promise<ToolResult> {
  const idx = num(a, "root", 0);
  const out: Candidate[] = [];
  const pkg = await readText(c, "package.json", idx);
  if (pkg) {
    try {
      const parsed: unknown = JSON.parse(pkg.text);
      const scripts = typeof parsed === "object" && parsed !== null && "scripts" in parsed && typeof parsed.scripts === "object" && parsed.scripts !== null ? parsed.scripts : {};
      if ("test" in scripts && typeof scripts.test === "string") out.push({ command: "npm test", source: "package.json scripts.test", filterHint: "npm test -- <pattern>", reportHint: "depends on the runner (for example vitest --reporter=junit --outputFile=…)" });
    } catch { /* not JSON: ignore */ }
  }
  if (await exists(c, "Cargo.toml", idx)) out.push({ command: "cargo test", source: "Cargo.toml", filterHint: "cargo test <name>", reportHint: "no built-in report; the exit status is the result" });
  if (await exists(c, "go.mod", idx)) out.push({ command: "go test ./...", source: "go.mod", filterHint: "go test ./... -run <regexp>" });
  if ((await exists(c, "pytest.ini", idx)) || (await exists(c, "pyproject.toml", idx)) || (await exists(c, "tox.ini", idx))) out.push({ command: "python -m pytest", source: "pytest configuration", filterHint: "python -m pytest -k <expression>", reportHint: "python -m pytest --junitxml=report.xml" });
  return result({ count: out.length, candidates: out, provenance: "detected from project files; nothing was run" }, out.length === 0 ? "No well-known test entry point found; pass a command to test_run." : out.map((x) => `${x.command}  (${x.source})`).join("\n"));
}
