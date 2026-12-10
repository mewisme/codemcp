// The five public tools. They only translate: arguments are validated here exactly as the gateway validated them, the caller's
// identity comes from the envelope, and everything else is the manager's.
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "../catalog.js";
import { rootFsPath } from "../cwd.js";
import type { ToolResult } from "../files.js";
import type { EvalManager, EvalOutput, JobView } from "./manager.js";
import { parseEvalArgs, parseJobOrSelector, parseSelector } from "./sessions.js";

type Args = Record<string, unknown>;

function manager(c: ToolCtx): EvalManager {
  if (!c.eval) throw new ProtocolError("UnsupportedCapability", "eval is not available in this workspace host");
  return c.eval;
}

const done = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });

/** The text a model reads: the ordered output, then what ended the cell. */
function narrate(o: EvalOutput): string {
  if (o.state === "background") return `[${o.runtime} session ${o.sessionId}: running in the background as job ${o.jobId} after ${o.elapsedMs} ms]\n${o.warnings.map((w) => `[warning: ${w}]`).join("\n")}`;
  const head = `[${o.runtime} session ${o.sessionId}: ${o.state}${o.exitCode !== undefined && o.exitCode !== null ? `, exit ${o.exitCode}` : ""} in ${o.elapsedMs} ms${o.stateLost ? ", session state lost" : ""}]`;
  const parts: string[] = [];
  if (o.stdout !== "") parts.push(o.stdout.endsWith("\n") ? o.stdout.slice(0, -1) : o.stdout);
  if (o.stderr !== "") parts.push(`[stderr]\n${o.stderr.endsWith("\n") ? o.stderr.slice(0, -1) : o.stderr}`);
  for (const d of o.displays) {
    if (d.omitted !== undefined) parts.push(`[${d.type} display left out: ${d.omitted}]`);
    else if (d.type === "image") parts.push(`[image display ${d.mime ?? ""}]`);
    else if (d.type === "artifact") parts.push(`[artifact ${d.artifactId ?? ""}]`);
    else parts.push(`[${d.type} display${d.truncated ? ", cut" : ""}]\n${typeof d.data === "string" ? d.data : JSON.stringify(d.data)}`);
  }
  for (const n of o.notes ?? []) parts.push(`[${n.op}] ${n.message}`);
  if (o.error) parts.push(`${o.error.name}: ${o.error.message}${o.error.traceback ? `\n${o.error.traceback}` : ""}`);
  if (o.artifactId) parts.push(`[output is longer than shown; read the complete output with artifact_read ${o.artifactId}]`);
  for (const w of o.warnings) parts.push(`[warning: ${w}]`);
  return `${parts.length > 0 ? `${parts.join("\n")}\n` : ""}${head}`;
}

/** `eval`: runs one cell in a session's kernel. */
export async function evalRun(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const m = manager(c);
  const args = parseEvalArgs(a);
  const cwd = rootFsPath(c.roots, args.root);
  const out = await m.run({ env, args, cwd, signal: c.signal, isCurrent: () => c.leaseIs?.(env) ?? true, artifacts: c.artifacts });
  return { content: [{ type: "text", text: narrate(out) }], structuredContent: out as unknown as Record<string, unknown> };
}

/** `eval_sessions`: the caller's own kernels. */
export async function evalSessions(_a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const list = manager(c).sessions(env);
  return done({ count: list.length, sessions: list }, list.length === 0 ? "No eval sessions." : list.map((s) => `${s.runtime}/${s.sessionId} (root ${s.root}): ${s.state}${s.queued > 0 ? `, ${s.queued} queued` : ""}`).join("\n"));
}

/** `eval_status`: runtime availability, limits, and optionally one session or one background job of the caller. */
export async function evalStatus(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const m = manager(c);
  const which = parseJobOrSelector(a, "eval_status");
  if (which.jobId !== undefined) {
    const job = await m.jobStatus(env, which.jobId, which.waitMs, c.signal);
    if (!job) return done({ jobId: which.jobId, found: false }, "No such background job (it never existed, belongs to someone else, has expired or the workspace activation ended).");
    return { content: [{ type: "text", text: narrateJob(job) }], structuredContent: { found: true, job } as unknown as Record<string, unknown> };
  }
  const sel = which.selector;
  const runtimes = (await m.runtimes(c.signal)).map((r) => ({ runtime: r.runtime, state: r.state, ...(r.version !== undefined ? { version: r.version } : {}), ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.retryable !== undefined ? { retryable: r.retryable } : {}) }));
  const session = a["language"] !== undefined ? m.session(env, sel) : undefined;
  const mine = m.sessions(env).length;
  const structured = { runtimes, limits: { kernelsPerCaller: m.limits.maxKernelsPerOwner, kernels: m.limits.maxKernelsTotal, concurrentCells: m.limits.maxConcurrentRuns, queuedPerSession: m.limits.maxQueuedPerKernel, idleMinutes: Math.round(m.limits.idleMs / 60_000), backgroundJobsPerCaller: m.limits.maxJobsPerOwner }, yourSessions: mine, ...(a["language"] !== undefined ? { session: session ?? null } : {}) };
  return done(structured, runtimes.map((r) => `${r.runtime}: ${r.state}${r.version ? ` ${r.version}` : ""}${r.reason ? ` (${r.reason})` : ""}`).join("\n"));
}

function narrateJob(j: JobView): string {
  if (j.result) return `${narrate(j.result)}\n[job ${j.jobId}: ${j.state}]`;
  if (j.error) return `[job ${j.jobId}: ${j.state} after ${j.elapsedMs} ms: ${j.error.code}: ${j.error.message}]`;
  return `[job ${j.jobId}: ${j.state} for ${j.elapsedMs} ms; it is not finished, so there is no result yet]`;
}

function stopText(what: string, r: { found: boolean; stopped: boolean; outcome: string }): string {
  if (!r.found) return `No such session; nothing to ${what}.`;
  if (!r.stopped) return `The session has no running cell.`;
  return r.outcome === "ended" ? `The cell stopped on request.` : r.outcome === "killed" ? `The cell did not stop in time; the kernel's process tree was killed (confirmed) and the session's state is gone.` : `The cell was asked to stop and the kernel was killed, but it could not be confirmed that every process ended (${r.outcome}).`;
}

/** `eval_interrupt`: cancels the running cell of one of the caller's sessions. */
export async function evalInterrupt(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const which = parseJobOrSelector(a, "eval_interrupt");
  const m = manager(c);
  if (which.jobId !== undefined) {
    const r = await m.interruptJob(env, which.jobId);
    if (!r.found) return done({ jobId: which.jobId, found: false }, "No such background job; nothing to interrupt.");
    return done({ jobId: which.jobId, ...r }, r.stopped ? stopText("interrupt", r) : `The job is ${r.state}; it had no running cell to stop${r.state === "queued" ? " (it was still waiting and was dropped)" : ""}.`);
  }
  const sel = which.selector;
  const r = await m.interrupt(env, { ...sel, runtime: sel.runtime! });
  return done({ runtime: sel.runtime, sessionId: sel.sessionId, ...r }, stopText("interrupt", r));
}

/** `eval_reset`: fresh globals for one of the caller's sessions. */
export async function evalReset(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const sel = parseSelector(a, true);
  const r = await manager(c).reset(env, { ...sel, runtime: sel.runtime! });
  return done({ runtime: sel.runtime, sessionId: sel.sessionId, reset: true, existed: r.found, ...r }, r.found ? `Session ${sel.sessionId} was reset: its kernel restarts empty.${r.stopped ? ` The running cell was stopped (${r.outcome}).` : ""}` : `Session ${sel.sessionId} has no kernel; it starts empty.`);
}
