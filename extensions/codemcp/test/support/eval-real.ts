// The Eval manager with the REAL backends (a real CPython running the real runner.py, a real Bun running the real worker) and the real
// capability bridge, behind a labelled double of the one thing outside the host: the gateway connection. The double answers
// `eval.toolCall`, `eval.toolList` and `eval.toolCancel` the way the gateway's own tests show it does (ApprovalDenied, Cancelled,
// WorkspaceChanged, ...); what is under test here is the manager, the kernels' preludes and the broker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { ArtifactStore, type ArtifactOptions } from "../../src/workspace/artifacts.js";
import { createToolBridge, type BRIDGE_LIMITS, type GatewayLink, type ToolBridge } from "../../src/workspace/eval/bridge.js";
import { createBunBackend } from "../../src/workspace/eval/bun/index.js";
import { EvalManager, type EvalLimits, type EvalOutput } from "../../src/workspace/eval/manager.js";
import { createPythonBackend } from "../../src/workspace/eval/python/index.js";
import { parseEvalArgs } from "../../src/workspace/eval/sessions.js";
import type { EvalBackend, EvalRuntime } from "../../src/workspace/eval/types.js";
import { BUN_PATH, WORKER_PATH } from "./bun-eval.js";
import { RUNNER } from "./eval-python.js";

export { BUN_PATH };

export interface Seen {
  method: string;
  payload: Record<string, unknown>;
}

/** The gateway as the host sees it. `handler` decides each request; the default answers every one with an error. */
export interface GatewayDouble {
  link: GatewayLink;
  seen: Seen[];
  calls(): Seen[];
  handler: (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export function gatewayDouble(): GatewayDouble {
  const gw: GatewayDouble = {
    seen: [],
    calls: () => gw.seen.filter((s) => s.method === "eval.toolCall"),
    handler: () => Promise.reject(new Error("no handler")),
    link: {
      request: (method, payload) => {
        gw.seen.push({ method, payload });
        return gw.handler(method, payload);
      },
    },
  };
  return gw;
}

/** A text answer in the shape a gateway tool call has. */
export const answer = (text: string, structured?: Record<string, unknown>): Record<string, unknown> => ({ content: [{ type: "text", text }], structuredContent: structured ?? null });

let n = 0;
export const envelope = (over: Partial<ExecutionEnvelope> = {}): ExecutionEnvelope => ({ requestId: "r", operationId: `op-real-${++n}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "execute", category: "execute", args: {}, deadlineUnixMs: Date.now() + 120_000, ...over });

export interface RunOpts {
  env?: ExecutionEnvelope;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  sessionId?: string;
  timeoutMs?: number;
  reset?: boolean;
  persistent?: boolean;
  title?: string;
  background?: boolean;
  foregroundMs?: number;
}

export interface RealRig {
  m: EvalManager;
  gw: GatewayDouble;
  bridge: ToolBridge;
  artifacts: ArtifactStore;
  root: string;
  work: string;
  run(language: "py" | "js" | "ts", code: string, o?: RunOpts): Promise<EvalOutput>;
  cleanup(): Promise<void>;
}

export function realRig(o: { bridge?: Partial<typeof BRIDGE_LIMITS>; limits?: Partial<EvalLimits>; runtimes?: EvalRuntime[]; artifacts?: ArtifactOptions; /** No private storage: output that does not fit inline cannot be kept. */ noArtifactStorage?: boolean } = {}): RealRig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-real-")));
  const work = join(root, "work");
  mkdirSync(work);
  const gw = gatewayDouble();
  const bridge = createToolBridge({ link: () => gw.link, limits: o.bridge });
  const artifacts = new ArtifactStore(o.noArtifactStorage ? undefined : join(root, "artifacts"), o.artifacts);
  const want = o.runtimes ?? ["python", "bun"];
  const backends: Partial<Record<EvalRuntime, EvalBackend>> = {};
  if (want.includes("python")) backends.python = createPythonBackend({ runnerPath: RUNNER, workspaceRoots: () => [work], interruptGraceMs: 1000 });
  const bunPath = BUN_PATH;
  if (want.includes("bun") && bunPath) backends.bun = createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: bunPath, version: "test" }), workerPath: WORKER_PATH, graceMs: 800 });
  const m = new EvalManager({ backends, storageDir: join(root, "eval"), baseEnv: process.env, toolBridge: bridge, limits: { graceMs: 1500, ...o.limits } });
  return {
    m,
    gw,
    bridge,
    artifacts,
    root,
    work,
    run(language, code, r = {}) {
      const args = parseEvalArgs({ language, code, ...(r.sessionId !== undefined ? { sessionId: r.sessionId } : {}), ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}), ...(r.reset ? { reset: true } : {}), ...(r.persistent === false ? { persistent: false } : {}), ...(r.title !== undefined ? { title: r.title } : {}), ...(r.background ? { background: true } : {}), ...(r.foregroundMs !== undefined ? { foregroundMs: r.foregroundMs } : {}) });
      return m.run({ env: r.env ?? envelope(), args, cwd: work, rootUri: work, signal: r.signal ?? new AbortController().signal, isCurrent: r.isCurrent ?? (() => true), artifacts });
    },
    async cleanup() {
      await m.dispose();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export async function waitGone(pid: number, ms = 8000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (!alive(pid)) return true;
  return !alive(pid);
}

export async function until(p: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !p(); await new Promise((r) => setTimeout(r, 20)));
  if (!p()) throw new Error("timed out waiting for a condition");
}
