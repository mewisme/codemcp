import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { cpus, loadavg, platform, arch, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { defaultLockDeps } from "./assets/lock.js";
import type { ToolCtx } from "./catalog.js";
import { rootFsPath } from "./cwd.js";
import { readDiff } from "./diff-lines.js";
import type { ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { refuseFilterDrivers } from "./git.js";
import type { NativeApi } from "./native.js";
import { requireRootIndex } from "./roots.js";
import { shellBackendOf } from "./exec-tools.js";
import { NO_LOG } from "./exec-log.js";
import { displayCommand, secretValues } from "./redact.js";
import { assertOneLineForCmd, nativeShell, writeLogInput } from "./runner.js";
import type { ProcessRecord } from "./processes.js";

type Args = Record<string, unknown>;
const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });

interface IsolatedCopy {
  path: string;
  baseSha: string;
  baselineTree: string;
  notes: string[];
}

/** The isolated-copy primitives of the native module. Git runs off this thread and is stopped when `signal` aborts. */
export interface IsolationApi {
  create(root: string, scratch: string, id: string, signal: AbortSignal): Promise<IsolatedCopy>;
  reset(path: string, scratch: string, baselineTree: string, signal: AbortSignal): Promise<void>;
  apply(path: string, scratch: string, patch: string, signal: AbortSignal): Promise<string[]>;
  remove(root: string, path: string, scratch: string): Promise<void>;
}

/** Longest one step on the copy may take before its Git process is stopped. */
const COPY_TIMEOUT_MS = 10 * 60_000;

export function isolationOf(api: Pick<NativeApi, "IsolationJob"> | undefined): IsolationApi | undefined {
  if (typeof api?.IsolationJob !== "function") return undefined;
  const { IsolationJob } = api;
  const run = async <T>(signal: AbortSignal | undefined, step: (job: InstanceType<typeof IsolationJob>) => Promise<T>): Promise<T> => {
    if (signal?.aborted) throw cancelled();
    const job = new IsolationJob(COPY_TIMEOUT_MS);
    const stop = (): void => job.cancel();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      return await step(job);
    } catch (e) {
      throw isolationError(e);
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  };
  return {
    create: (root, scratch, id, signal) => run(signal, async (j) => JSON.parse(await j.create(root, scratch, id)) as IsolatedCopy),
    reset: (path, scratch, tree, signal) => run(signal, (j) => j.reset(path, scratch, tree)),
    apply: (path, scratch, patch, signal) => run(signal, async (j) => JSON.parse(await j.apply(path, scratch, patch)) as string[]),
    remove: (root, path, scratch) => run(undefined, (j) => j.remove(root, path, scratch)),
  };
}

const cancelled = (): ProtocolError => new ProtocolError("Cancelled", "preparing the isolated copy was cancelled");

function isolationError(e: unknown): ProtocolError {
  try {
    const { code, message } = JSON.parse((e as Error).message) as { code?: string; message?: string };
    if (code === "Cancelled") return cancelled();
    return new ProtocolError(code === "DeadlineExceeded" ? code : "InvalidRequest", message ?? "the isolated copy could not be prepared");
  } catch {
    return new ProtocolError("Internal", "the isolated copy could not be prepared");
  }
}

export interface Sample {
  run: number;
  warmup: boolean;
  ok: boolean;
  value: number | null;
  durationMs: number;
  exitCode: number | null;
  state: string;
  error?: string | undefined;
}

interface Label {
  name: string;
  state: "running" | "complete" | "failed" | "cancelled";
  samples: Sample[];
  patchDigest: string | null;
  patchFiles: string[];
  reason?: string | undefined;
}

export interface Experiment {
  id: string;
  caller: string;
  generation: number;
  /** URI and directory of the folder the isolated copy was made from. */
  rootUri: string;
  rootPath: string;
  name: string;
  command: string;
  metric: { name: string; direction: "min" | "max" };
  runs: number;
  warmup: number;
  timeoutMs: number;
  permittedPaths: string[];
  copy: IsolatedCopy;
  scratch: string;
  /** The engine every sample runs on, chosen as `run_command` does. */
  shell: { backend: "native" | "embedded"; fallback: boolean };
  fingerprint: Record<string, unknown>;
  labels: Map<string, Label>;
  cancelRequested: boolean;
  /** The step that is changing the copy right now: aborting `stop` ends it, `done` settles once nothing touches the copy. */
  preparing?: { stop: AbortController; done: Promise<unknown> } | undefined;
  createdAt: number;
}

const MAX_EXPERIMENTS = 6;
const MAX_LABELS = 10;
const MAX_SAMPLES = 120;
const TTL_MS = 24 * 3600_000;
const MAX_PATCH = 200_000;

export class ExperimentStore {
  private readonly items = new Map<string, Experiment>();
  /** Discarded experiments whose copy could not be removed yet (a program still used it); tried again later. */
  private readonly stuck = new Set<Experiment>();
  constructor(private readonly now: () => number = Date.now, private readonly isolation: () => IsolationApi | undefined = () => undefined) {}

  create(env: ExecutionEnvelope, e: Omit<Experiment, "caller" | "generation" | "labels" | "cancelRequested" | "preparing" | "createdAt">): Experiment {
    this.prune();
    if (this.items.size >= MAX_EXPERIMENTS) throw new ProtocolError("RateLimited", `at most ${MAX_EXPERIMENTS} experiments exist at once, shared by all callers; discard one of yours with experiment_cancel (discard: true) or try again later`);
    const full: Experiment = { ...e, caller: env.callerId, generation: env.activationGeneration, labels: new Map(), cancelRequested: false, createdAt: this.now() };
    this.items.set(full.id, full);
    for (const old of this.stuck) void this.remove(old);
    return full;
  }

  get(env: ExecutionEnvelope, id: string): Experiment {
    this.prune();
    const e = this.items.get(id);
    if (!e || e.caller !== env.callerId || e.generation !== env.activationGeneration) throw new ProtocolError("InvalidRequest", "no such experiment (it may have expired, or belong to another caller or workspace activation)");
    return e;
  }

  /** Every caller's experiments, for the user-facing overview; never used by tool calls. */
  list(): Experiment[] {
    this.prune();
    return [...this.items.values()];
  }

  /** Forgets the experiment at once and removes its copy: whether the copy is gone. One that is still in use is tried again later. */
  async remove(e: Experiment): Promise<boolean> {
    this.items.delete(e.id);
    e.cancelRequested = true;
    e.preparing?.stop.abort();
    await e.preparing?.done;
    try {
      await this.isolation()?.remove(e.rootPath, e.copy.path, e.scratch);
      this.stuck.delete(e);
      return true;
    } catch {
      this.stuck.add(e);
      return false;
    }
  }

  /**
   * Removes the copies under `scratch` of windows that ended without doing it (a crash, a kill). A copy is a whole checkout
   * with the uncommitted and untracked files. Its name says which process made it; those of a running one are left alone,
   * and so are recent ones of older versions, whose names do not say it.
   */
  async sweep(scratch: string): Promise<void> {
    const dir = join(scratch, "worktrees");
    const { isAlive } = defaultLockDeps();
    for (const name of await readdir(dir).catch((): string[] => [])) {
      const owner = COPY_NAME.exec(name);
      if (owner === null) continue;
      const path = join(dir, name);
      const used = owner[1] !== undefined ? isAlive(Number(owner[1])) : await stat(path).then((s) => this.now() - s.mtimeMs < 2 * TTL_MS, () => true);
      if (used) continue;
      try {
        // `<repository>/.git/worktrees/<name>`: Git forgets the copy only when told in its repository
        const link = /^gitdir: (.+)$/m.exec(await readFile(join(path, ".git"), "utf8"))?.[1];
        if (link !== undefined) await this.isolation()?.remove(dirname(dirname(resolve(path, link))), path, scratch);
      } catch { /* the repository is gone or was moved: the files are removed below */ }
      // A busy machine holds files of an ended process for seconds (Windows).
      await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
    }
  }

  /** The workspace changed: stop runners at once and, when `released` settles (their processes are gone), remove every copy. */
  async clear(released: Promise<unknown> = Promise.resolve()): Promise<void> {
    const all = [...this.items.values(), ...this.stuck];
    this.items.clear();
    for (const e of all) {
      e.cancelRequested = true;
      e.preparing?.stop.abort();
    }
    await released.catch(() => undefined);
    for (const e of all) await this.remove(e);
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const e of [...this.items.values()]) if (e.createdAt < cutoff && ![...e.labels.values()].some((l) => l.state === "running")) void this.remove(e);
  }
}

/** `exp-<pid of the extension host>-<random>`; the pid is absent in names of older versions. */
const COPY_NAME = /^exp-(?:(\d+)-)?[0-9a-f]{10}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const METRIC = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{0,29}$/;
const bad = (m: string): ProtocolError => new ProtocolError("InvalidRequest", m);
const int = (a: Args, k: string, d: number, lo: number, hi: number): number => {
  const v = a[k] === undefined ? d : a[k];
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw bad(`${k} must be an integer between ${lo} and ${hi}`);
  return v;
};

const fingerprint = (): Record<string, unknown> => ({ platform: platform(), arch: arch(), cpus: cpus().length, cpuModel: cpus()[0]?.model ?? "unknown", memoryMiB: Math.round(totalmem() / 1048576), node: process.version, loadAverage: loadavg().map((x) => Math.round(x * 100) / 100) });

/** `experiment_prepare`: an isolated copy of the workspace plus the measurement definition. Runs nothing. */
export async function experimentPrepare(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const iso = c.isolation;
  if (!iso || !c.scratch) throw new ProtocolError("UnsupportedCapability", "experiments need the native module and private storage, which are unavailable");
  const name = typeof a["name"] === "string" ? a["name"] : "";
  const command = typeof a["command"] === "string" ? a["command"] : "";
  const m = typeof a["metric"] === "object" && a["metric"] !== null ? (a["metric"] as Args) : {};
  if (!NAME.test(name)) throw bad("name is 1-60 letters, digits, spaces, dots, dashes or underscores");
  if (command.trim() === "" || command.length > 1500) throw bad("command is required (at most 1500 characters)");
  if (typeof m["name"] !== "string" || !METRIC.test(m["name"])) throw bad("metric.name is a plain identifier of at most 40 characters");
  if (m["direction"] !== "min" && m["direction"] !== "max") throw bad("metric.direction must be min or max");
  const permitted = Array.isArray(a["permittedPaths"]) ? (a["permittedPaths"] as unknown[]) : [];
  if (permitted.length > 20 || permitted.some((p) => typeof p !== "string")) throw bad("permittedPaths is a list of at most 20 relative paths");
  const permittedPaths = (permitted as string[]).map((p) => splitRelative(p).join("/"));
  if (permittedPaths.some((p) => isSensitivePath(splitRelative(p)))) throw bad("permittedPaths cannot name credential files");
  const root = int(a, "root", 0, 0, 63);
  const rootPath = rootFsPath(c.roots, root);
  const scratch = join(c.scratch, "experiments");
  const id = `exp-${process.pid}-${createHash("sha1").update(`${env.operationId}${Date.now()}${Math.random()}`).digest("hex").slice(0, 10)}`;
  const shell = shellBackendOf({}, c.shellWorker !== undefined);
  const native = shell.backend === "native" ? nativeShell(shell.fallback) : undefined;
  if (native !== undefined) assertOneLineForCmd(command, native);
  await refuseFilterDrivers(rootPath, c.signal);
  const copy = await iso.create(rootPath, scratch, id, c.signal);
  let e: Experiment;
  try {
    if (c.signal.aborted) throw cancelled(); // the workspace may be gone: nothing would remove this copy later
    e = c.experiments.create(env, { id, rootUri: c.roots[root]!.uri, rootPath, name, command, metric: { name: m["name"], direction: m["direction"] }, runs: int(a, "runs", 5, 3, 20), warmup: int(a, "warmup", 0, 0, 3), timeoutMs: int(a, "timeoutMs", 120_000, 1000, 600_000), permittedPaths, copy, scratch, shell, fingerprint: { ...fingerprint(), shell: native?.name ?? "embedded bash engine" } });
  } catch (err) {
    await iso.remove(rootPath, copy.path, scratch).catch(() => undefined);
    throw err;
  }
  return result({ experimentId: e.id, name, metric: e.metric, runs: e.runs, warmup: e.warmup, timeoutMs: e.timeoutMs, permittedPaths, baseSha: copy.baseSha, notes: copy.notes, environment: e.fingerprint, how: `The command runs in an isolated copy that started from HEAD plus your uncommitted changes. It must print a line METRIC ${e.metric.name}=<number>. Use experiment_run with a label (no patch for the baseline).` }, `Experiment ${e.id} prepared from ${copy.baseSha.slice(0, 10)}${copy.notes.length > 0 ? ` (${copy.notes.join(" ")})` : ""}.`);
}

const underPermitted = (e: Experiment, path: string): boolean => e.permittedPaths.length === 0 || e.permittedPaths.some((p) => path === p || path.startsWith(`${p}/`));

/** Whether a patch may not touch `path`: outside the permitted ones, a credential file or Git's own directory. */
const forbidden = (e: Experiment, path: string): boolean => {
  const segs = path.split("/");
  return !underPermitted(e, path) || isSensitivePath(segs) || segs[0] === ".git";
};

function parseMetric(output: string, name: string): number | null {
  let value: number | null = null;
  const re = new RegExp(`^METRIC ${name.replace(/[.]/g, "\\.")}=(-?[0-9]+(?:\\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)\\s*$`, "gm");
  for (const m of output.matchAll(re)) {
    const v = Number(m[1]);
    if (Number.isFinite(v)) value = v;
  }
  return value;
}

/** Runs the samples of one label in the background. */
async function runSamples(e: Experiment, label: Label, c: ToolCtx, env: ExecutionEnvelope): Promise<void> {
  const total = e.warmup + e.runs;
  try {
    for (let i = 0; i < total; i++) {
      if (e.cancelRequested) {
        label.state = "cancelled";
        return;
      }
      const log = c.execLog?.open({ source: "process", title: `experiment ${label.name}: ${displayCommand(e.command, 120)}`, operationId: env.operationId, generation: env.activationGeneration, workspace: env.workspaceIdentity }) ?? NO_LOG;
      writeLogInput(log, e.command, secretValues(process.env));
      let rec: ProcessRecord;
      try {
        rec = c.processes.start(env, { kind: "process", command: e.command, cwd: e.copy.path, timeoutMs: e.timeoutMs, terminal: undefined, log, ...e.shell, workerBinary: c.shellWorker, meta: { experiment: e.id, label: label.name } });
      } catch (err) {
        log.end(err instanceof ProtocolError ? err.code : "failed"); // nothing started, so the supervisor will never end this log
        throw err;
      }
      const done = await c.processes.finished(env, rec.id, e.timeoutMs + 15_000);
      const value = done.state === "exited" && done.exitCode === 0 ? parseMetric(done.output, e.metric.name) : null;
      const ok = value !== null;
      const error = ok ? undefined : done.state === "timed_out" ? "timed out" : done.state === "cancelled" ? "cancelled" : done.exitCode !== 0 ? `exit code ${String(done.exitCode)}` : `no METRIC ${e.metric.name}=<number> line in the output`;
      label.samples.push({ run: i + 1 - e.warmup, warmup: i < e.warmup, ok, value, durationMs: (done.endedAt ?? Date.now()) - done.startedAt, exitCode: done.exitCode, state: done.state, error });
      if (!ok) {
        label.state = e.cancelRequested || done.state === "cancelled" ? "cancelled" : "failed";
        label.reason = error;
        return;
      }
    }
    label.state = "complete";
  } catch (err) {
    label.state = "failed";
    label.reason = err instanceof Error ? err.message.slice(0, 160) : "the run could not be started";
  }
}

/** `experiment_run`: measures the baseline (no patch) or a candidate (a unified diff applied to a fresh copy). */
export async function experimentRun(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const iso = c.isolation;
  if (!iso) throw new ProtocolError("UnsupportedCapability", "experiments need the native module, which is unavailable");
  const e = c.experiments.get(env, typeof a["experimentId"] === "string" ? a["experimentId"] : "");
  requireRootIndex(c.roots, e.rootUri); // nothing runs for a folder that is no longer open
  const name = typeof a["label"] === "string" ? a["label"] : "";
  if (!LABEL.test(name)) throw bad("label is lowercase letters, digits and dashes (at most 30)");
  if ([...e.labels.values()].some((l) => l.state === "running")) throw new ProtocolError("Conflict", "a label is still running; wait for it or cancel the experiment");
  if (e.labels.has(name)) throw new ProtocolError("Conflict", `label ${name} was already measured; use a new label`);
  if (e.labels.size >= MAX_LABELS) throw new ProtocolError("RateLimited", `an experiment has at most ${MAX_LABELS} labels`);
  if ((e.labels.size + 1) * (e.runs + e.warmup) > MAX_SAMPLES) throw new ProtocolError("RateLimited", `an experiment runs at most ${MAX_SAMPLES} samples in total`);
  if (e.cancelRequested) throw new ProtocolError("Conflict", "the experiment was cancelled");
  const patch = typeof a["patch"] === "string" ? a["patch"] : undefined;
  if (patch !== undefined && (patch.length === 0 || patch.length > MAX_PATCH)) throw bad(`patch is a unified diff of at most ${MAX_PATCH} characters`);
  const refuse = (paths: string[]): void => {
    if (paths.length > 0) throw bad(`the patch touches paths outside the permitted ones: ${paths.slice(0, 5).join(", ")}`);
  };
  if (patch !== undefined) {
    const touched = readDiff(patch).flatMap((f) => (f.oldPath === null ? [f.path] : [f.oldPath, f.path]));
    if (touched.length === 0) throw bad("the patch changes no file");
    refuse(touched.filter((p) => forbidden(e, p)));
  }
  // The label is taken before the first wait, so no other call can start on the same copy meanwhile.
  const label: Label = { name, state: "running", samples: [], patchDigest: patch === undefined ? null : createHash("sha256").update(patch).digest("hex").slice(0, 16), patchFiles: [] };
  e.labels.set(name, label);
  const stop = new AbortController();
  const abort = (): void => stop.abort();
  c.signal.addEventListener("abort", abort, { once: true });
  if (c.signal.aborted) abort();
  const prepared = (async () => {
    // Again each time: the copy shares the settings of the repository, and what ran in it can have changed them.
    await refuseFilterDrivers(e.copy.path, stop.signal);
    // The copy is always restored to the baseline first, so a label never inherits another label's changes or build output.
    await iso.reset(e.copy.path, e.scratch, e.copy.baselineTree, stop.signal);
    if (patch === undefined) return;
    label.patchFiles = await iso.apply(e.copy.path, e.scratch, patch, stop.signal);
    refuse(label.patchFiles.filter((p) => forbidden(e, p)));
  })();
  e.preparing = { stop, done: prepared.catch(() => undefined) };
  try {
    await prepared;
  } catch (err) {
    e.labels.delete(name); // nothing ran, so the name stays free; the next run resets the copy again
    throw err;
  } finally {
    e.preparing = undefined;
    c.signal.removeEventListener("abort", abort);
  }
  void runSamples(e, label, c, env);
  return result({ experimentId: e.id, label: name, state: "running", samples: e.runs, warmup: e.warmup, patchDigest: label.patchDigest, patchFiles: label.patchFiles }, `Measuring ${name} of ${e.id}: ${e.warmup + e.runs} run(s) in the background. Poll experiment_results.`);
}

interface Stats {
  n: number;
  median: number;
  mean: number;
  stdev: number;
  min: number;
  max: number;
  cv: number;
}

export function stats(values: number[]): Stats {
  const v = [...values].sort((x, y) => x - y);
  const n = v.length;
  const mean = v.reduce((s, x) => s + x, 0) / n;
  const stdev = n > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : 0;
  const median = n % 2 === 1 ? v[(n - 1) / 2]! : (v[n / 2 - 1]! + v[n / 2]!) / 2;
  return { n, median, mean, stdev, min: v[0]!, max: v[n - 1]!, cv: mean !== 0 ? stdev / Math.abs(mean) : 0 };
}

const measured = (l: Label): number[] => l.samples.filter((s) => s.ok && !s.warmup && s.value !== null).map((s) => s.value as number);

/** The comparison policy: an improvement is only claimed when the change clears the noise of both sides. */
export function compareStats(b: Stats, cand: Stats, direction: "min" | "max"): { verdict: "improved" | "regressed" | "inconclusive"; deltaPct: number; reasons: string[] } {
  const delta = cand.median - b.median;
  const deltaPct = b.median !== 0 ? (delta / Math.abs(b.median)) * 100 : 0;
  const better = direction === "min" ? delta < 0 : delta > 0;
  const noise = Math.max(b.stdev, cand.stdev);
  const reasons: string[] = [];
  if (b.n < 3 || cand.n < 3) reasons.push("fewer than 3 measured samples on a side");
  if (b.cv > 0.2 || cand.cv > 0.2) reasons.push(`high variance (coefficient of variation ${(Math.max(b.cv, cand.cv) * 100).toFixed(0)}%)`);
  if (Math.abs(delta) <= 2 * noise) reasons.push("the median change is within twice the standard deviation of the samples");
  const lo = Math.min(b.max, cand.max);
  const hi = Math.max(b.min, cand.min);
  if (lo >= hi) reasons.push("the sample ranges overlap");
  if (reasons.length > 0 || delta === 0) return { verdict: "inconclusive", deltaPct, reasons };
  return { verdict: better ? "improved" : "regressed", deltaPct, reasons };
}

/** Compact view for overviews: label states and medians only. */
export function experimentOverview(e: Experiment): Record<string, unknown> {
  return { id: e.id, name: e.name, metric: e.metric, baseSha: e.copy.baseSha.slice(0, 10), isolated: true, environment: { platform: e.fingerprint["platform"], cpus: e.fingerprint["cpus"], node: e.fingerprint["node"] }, labels: [...e.labels.values()].map((l) => { const m = measured(l); const st = m.length > 0 ? stats(m) : undefined; return { label: l.name, state: l.state, reason: l.reason, measured: m.length, expected: e.runs, median: st?.median ?? null, cv: st?.cv ?? null, patchFiles: l.patchFiles.length }; }) };
}

function labelView(e: Experiment, l: Label): Record<string, unknown> {
  const m = measured(l);
  return { label: l.name, state: l.state, reason: l.reason, patchDigest: l.patchDigest, patchFiles: l.patchFiles, samples: l.samples, summary: m.length > 0 ? stats(m) : null, expected: e.runs };
}

/** `experiment_results`: everything recorded so far. */
export async function experimentResults(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const e = c.experiments.get(env, typeof a["experimentId"] === "string" ? a["experimentId"] : "");
  const labels = [...e.labels.values()].map((l) => labelView(e, l));
  return result({ experimentId: e.id, name: e.name, metric: e.metric, baseSha: e.copy.baseSha, notes: e.copy.notes, environment: e.fingerprint, cancelRequested: e.cancelRequested, labels }, `${e.name}: ${labels.map((l) => `${String(l["label"])} ${String(l["state"])}`).join(", ") || "no labels yet"}.`);
}

/** `experiment_compare`: two finished labels with their statistics and a cautious verdict. */
export async function experimentCompare(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const e = c.experiments.get(env, typeof a["experimentId"] === "string" ? a["experimentId"] : "");
  const pick = (k: string): Label => {
    const l = e.labels.get(typeof a[k] === "string" ? a[k] : "");
    if (!l) throw bad(`${k} is not a label of this experiment`);
    if (l.state !== "complete") throw new ProtocolError("Conflict", `label ${l.name} is ${l.state}${l.reason ? ` (${l.reason})` : ""}: only complete labels can be compared`);
    return l;
  };
  const b = pick("baseline");
  const cand = pick("candidate");
  const sb = stats(measured(b));
  const sc = stats(measured(cand));
  const cmp = compareStats(sb, sc, e.metric.direction);
  const caution = `n=${sb.n} and n=${sc.n} measured samples on one machine. This is a screening rule (change beyond twice the noise with disjoint sample ranges), not a significance test; confirm a claimed win by re-running on the same hardware and under similar load.`;
  return result({ experimentId: e.id, metric: e.metric, baseline: { label: b.name, ...sb }, candidate: { label: cand.name, ...sc, patchDigest: cand.patchDigest, patchFiles: cand.patchFiles }, ...cmp, environment: e.fingerprint, caution }, `${cand.name} vs ${b.name}: ${cmp.verdict} (${cmp.deltaPct.toFixed(1)}% median change of ${e.metric.name}, ${e.metric.direction === "min" ? "lower" : "higher"} is better). ${cmp.reasons.join("; ")}`);
}

/** `experiment_cancel`: stops the running label; with `discard`, also removes the experiment and its copy. */
export async function experimentCancel(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const e = c.experiments.get(env, typeof a["experimentId"] === "string" ? a["experimentId"] : "");
  e.cancelRequested = true;
  e.preparing?.stop.abort();
  for (const p of c.processes.list(env)) {
    if (p.state === "running" && p.meta["experiment"] === e.id) await c.processes.cancel(env, p.id);
  }
  const running = [...e.labels.values()].some((l) => l.state === "running");
  if (a["discard"] === true) {
    if (running) {
      // give the runner a moment to notice; its process is already stopped
      await new Promise<void>((r) => setTimeout(r, 200));
    }
    const removed = await c.experiments.remove(e);
    return result({ experimentId: e.id, discarded: true, copyRemoved: removed }, `Experiment ${e.id} was cancelled and discarded.${removed ? "" : " Its isolated copy is still in use by a program; CodeMCP removes it later."}`);
  }
  return result({ experimentId: e.id, cancelRequested: true, discarded: false }, `Experiment ${e.id}: cancellation requested; recorded results are kept.`);
}
